import {
  createHarborError,
  err,
  ok,
  type AgentEvent,
  type AgentQuotaSnapshot,
  type IAgentAdapter,
  type IAgentRegistry,
  type IPtyRuntime,
  type IStructuredAgentSession,
  type ServerEvent
} from '@harbor/contracts'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  createAgentQuotaTracker,
  createAgentSupervisor,
  createEventBus,
  createSessionService,
  createSqliteStorage
} from '@harbor/core'

function makeRegistry(adapters: readonly { adapter: IAgentAdapter; installed: boolean }[]): IAgentRegistry {
  const map = new Map(adapters.map((entry) => [entry.adapter.kind, entry]))
  return {
    getAdapter: (kind) => map.get(kind)?.adapter,
    listKinds: () => [...map.keys()],
    listManifests: () => adapters.map((e) => e.adapter.manifest),
    catalog: async () =>
      adapters.map(({ adapter, installed }) => ({
        ...adapter.manifest,
        installed,
        resolvedBinaryPath: installed ? `/usr/local/bin/${adapter.manifest.defaultCommand}` : null
      })),
    register: (adapter) => {
      map.set(adapter.kind, { adapter, installed: true })
    },
    unregister: (kind) => map.delete(kind),
    detector: { detectFromProcess: () => null },
    hookBridge: { parseHook: () => [] }
  }
}

function makeAdapter(
  kind: string,
  opts: {
    displayName?: string
    supportsQuota?: boolean
    quotaMode?: 'active' | 'passive' | 'both'
    getQuota?: IAgentAdapter['getQuota']
    onSpawn?: (sessionId: string) => IStructuredAgentSession
  } = {}
): IAgentAdapter {
  const manifest = {
    kind,
    displayName: opts.displayName ?? kind,
    description: `${kind} test adapter`,
    defaultCommand: kind,
    supportsStructured: true,
    supportsPty: false,
    ...(opts.supportsQuota !== undefined ? { supportsQuota: opts.supportsQuota } : {}),
    ...(opts.quotaMode !== undefined ? { quotaMode: opts.quotaMode } : {}),
    source: 'builtin' as const
  }
  return {
    kind,
    supportsStructured: true,
    manifest,
    ...(opts.getQuota ? { getQuota: opts.getQuota } : {}),
    spawnStructured: async (spawnOpts) =>
      opts.onSpawn
        ? ok(opts.onSpawn(spawnOpts.sessionId))
        : err(createHarborError('UNAVAILABLE', 'not implemented'))
  }
}

describe('AgentQuotaTracker', () => {
  it('caches active queries within TTL, coalesces concurrent requests, and supports forced refresh', async () => {
    let clock = 10_000
    let callCount = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const activeAdapter = makeAdapter('custom-active', {
      displayName: 'Custom Active',
      supportsQuota: true,
      quotaMode: 'active',
      getQuota: async () => {
        callCount += 1
        if (callCount === 1) await gate
        return ok({
          agentKind: 'custom-active',
          source: 'active',
          supportsActiveRefresh: true,
          status: 'available',
          windows: [
            { id: 'w5h', label: '5h', remainingPercent: 80 - callCount * 10, usedPercent: 20 + callCount * 10, state: 'ok' }
          ],
          updatedAtMs: clock
        })
      }
    })

    const tracker = createAgentQuotaTracker({
      agentRegistry: makeRegistry([{ adapter: activeAdapter, installed: true }]),
      ttlMs: 60_000,
      now: () => clock
    })

    // Concurrent calls share a single in-flight probe
    const p1 = tracker.query()
    const p2 = tracker.query()
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(callCount).toBe(1)
    expect(r1[0]?.displayName).toBe('Custom Active')
    expect(r1[0]?.windows[0]?.remainingPercent).toBe(70)
    expect(r2[0]?.windows[0]?.remainingPercent).toBe(70)

    // Within TTL: served from cache
    clock += 30_000
    const cached = await tracker.query()
    expect(callCount).toBe(1)
    expect(cached[0]?.windows[0]?.remainingPercent).toBe(70)

    // Forced refresh bypasses TTL
    const refreshed = await tracker.query({ refresh: true })
    expect(callCount).toBe(2)
    expect(refreshed[0]?.windows[0]?.remainingPercent).toBe(60)

    // After TTL expiry: refreshes automatically
    clock += 61_000
    const expired = await tracker.query()
    expect(callCount).toBe(3)
    expect(expired[0]?.windows[0]?.remainingPercent).toBe(50)
  })

  it('aborts timed-out active queries and falls back to stale previous snapshot', async () => {
    let clock = 50_000
    let aborted = false
    let attempt = 0

    const adapter = makeAdapter('slow-cli', {
      displayName: 'Slow CLI',
      supportsQuota: true,
      quotaMode: 'active',
      getQuota: async (opts) => {
        attempt += 1
        if (attempt === 1) {
          return ok({
            agentKind: 'slow-cli',
            source: 'active',
            supportsActiveRefresh: true,
            status: 'available',
            windows: [{ id: 'w1', label: '5h', remainingPercent: 45, state: 'ok' }],
            updatedAtMs: clock
          })
        }
        return new Promise((resolve) => {
          opts?.signal?.addEventListener('abort', () => {
            aborted = true
            resolve(err(createHarborError('TIMEOUT', 'aborted')))
          })
        })
      }
    })

    const tracker = createAgentQuotaTracker({
      agentRegistry: makeRegistry([{ adapter, installed: true }]),
      ttlMs: 1000,
      errorCooldownMs: 5000,
      queryTimeoutMs: 220,
      now: () => clock
    })

    const first = await tracker.query()
    expect(first[0]?.status).toBe('available')
    expect(first[0]?.stale).toBe(false)

    clock += 2000
    const second = await tracker.query()
    expect(aborted).toBe(true)
    expect(second[0]?.status).toBe('available')
    expect(second[0]?.stale).toBe(true)
    expect(second[0]?.windows[0]?.remainingPercent).toBe(45)
    expect(second[0]?.reason).toContain('timed out')

    // Within error cooldown, does not re-probe
    const third = await tracker.query()
    expect(attempt).toBe(2)
    expect(third[0]?.stale).toBe(true)
  })

  it('handles passive awaiting_turn, incremental mergeWindows, uninstalled unavailable, and unsupported adapters', async () => {
    const passiveInstalled = makeAdapter('passive-agent', {
      displayName: 'Passive Agent',
      supportsQuota: true,
      quotaMode: 'passive'
    })
    const activeMissing = makeAdapter('missing-agent', {
      displayName: 'Missing Agent',
      supportsQuota: true,
      quotaMode: 'active',
      getQuota: vi.fn()
    })
    const plainAdapter = makeAdapter('plain-agent', {
      displayName: 'Plain Agent'
    })

    const updatedEvents: AgentQuotaSnapshot[] = []
    const tracker = createAgentQuotaTracker({
      agentRegistry: makeRegistry([
        { adapter: passiveInstalled, installed: true },
        { adapter: activeMissing, installed: false },
        { adapter: plainAdapter, installed: true }
      ]),
      onUpdated: (snap) => updatedEvents.push(snap)
    })

    // Default query returns only quota-capable adapters
    const initial = await tracker.query()
    expect(initial.map((q) => [q.agentKind, q.status])).toEqual([
      ['passive-agent', 'awaiting_turn'],
      ['missing-agent', 'unavailable']
    ])
    expect(activeMissing.getQuota).not.toHaveBeenCalled()

    // Explicit query for unsupported adapter returns unsupported
    const plainRes = await tracker.query({ agentKind: 'plain-agent' })
    expect(plainRes[0]?.status).toBe('unsupported')

    // Unknown adapter returns unsupported
    const unknownRes = await tracker.query({ agentKind: 'nonexistent' })
    expect(unknownRes[0]?.status).toBe('unsupported')

    // Passive mergeWindows keeps prior windows and updates matching window IDs
    tracker.recordPassive(
      'passive-agent',
      {
        agentKind: 'passive-agent',
        source: 'passive',
        supportsActiveRefresh: false,
        status: 'available',
        windows: [{ id: 'five_hour', label: '5h', remainingPercent: 88, state: 'ok' }],
        updatedAtMs: 1000
      },
      true
    )
    tracker.recordPassive(
      'passive-agent',
      {
        agentKind: 'passive-agent',
        source: 'passive',
        supportsActiveRefresh: false,
        status: 'available',
        windows: [{ id: 'seven_day', label: '7d', remainingPercent: 40, state: 'ok' }],
        updatedAtMs: 2000
      },
      true
    )
    tracker.recordPassive(
      'passive-agent',
      {
        agentKind: 'passive-agent',
        source: 'passive',
        supportsActiveRefresh: false,
        status: 'available',
        windows: [{ id: 'five_hour', label: '5h', remainingPercent: 10, state: 'warning' }],
        updatedAtMs: 3000
      },
      true
    )

    const afterPassive = await tracker.query({ agentKind: 'passive-agent' })
    expect(afterPassive[0]?.status).toBe('available')
    expect(afterPassive[0]?.displayName).toBe('Passive Agent')
    expect(afterPassive[0]?.windows.map((w) => [w.id, w.remainingPercent, w.state])).toEqual([
      ['five_hour', 10, 'warning'],
      ['seven_day', 40, 'ok']
    ])
    expect(updatedEvents).toHaveLength(3)
  })
})

describe('AgentSupervisor event-bridge transient quota interception', () => {
  it('intercepts quota.updated before SQLite persistence and publishes host-level quota event', async () => {
    const storage = createSqliteStorage(':memory:')
    onTestFinished(() => storage.close())
    storage.upsertWorkspace({
      workspaceId: 'ws-1',
      repoPath: '/tmp/repo',
      path: '/tmp/repo',
      name: 'repo',
      branch: 'main',
      isMainWorktree: true,
      createdAtMs: 1
    })

    const eventBus = createEventBus()
    const published: ServerEvent[] = []
    eventBus.subscribe((ev) => published.push(ev))

    let emitSessionEvent!: (event: AgentEvent) => void
    const passivePlugin = makeAdapter('my-plugin', {
      displayName: 'My Plugin',
      supportsQuota: true,
      quotaMode: 'passive',
      onSpawn: (sessionId) => ({
        sessionId,
        agentKind: 'my-plugin',
        sendTurn: async () => ok(undefined),
        resolveApproval: async () => ok(undefined),
        stop: async () => ok(undefined),
        onEvent: (listener) => {
          emitSessionEvent = listener
          return () => {}
        }
      })
    })

    const ptyStub = {
      onData: () => () => {},
      onExit: () => () => {},
      listSessionIds: () => [],
      dispose: async () => {}
    } as unknown as IPtyRuntime

    const sessionService = createSessionService({ storage, eventBus, ptyRuntime: ptyStub })
    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime: ptyStub,
      agentRegistry: makeRegistry([{ adapter: passivePlugin, installed: true }])
    })
    sessionService.registerRuntime({
      kind: 'structured',
      isLive: supervisor.hasLiveSession,
      supportsResume: supervisor.supportsResume,
      hibernate: supervisor.hibernate,
      stop: supervisor.stop
    })
    onTestFinished(() => supervisor.dispose())

    const created = await supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      kind: 'my-plugin'
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.sessionId

    const countBefore = storage.listAgentEvents(sessionId).length
    emitSessionEvent({
      type: 'quota.updated',
      mergeWindows: true,
      snapshot: {
        agentKind: 'my-plugin',
        source: 'passive',
        supportsActiveRefresh: false,
        status: 'available',
        windows: [{ id: 'w5h', label: '5h', remainingPercent: 65, state: 'ok' }],
        updatedAtMs: 123456
      }
    })

    // Must NOT persist into SQLite agent_events
    expect(storage.listAgentEvents(sessionId).length).toBe(countBefore)

    // Must broadcast host-level quota ServerEvent
    const quotaEvent = published.find((e) => e.kind === 'quota')
    expect(quotaEvent).toBeDefined()
    if (quotaEvent?.kind === 'quota') {
      expect(quotaEvent.payload.snapshot.agentKind).toBe('my-plugin')
      expect(quotaEvent.payload.snapshot.displayName).toBe('My Plugin')
      expect(quotaEvent.payload.snapshot.windows[0]?.remainingPercent).toBe(65)
    }

    // Must be returned by queryQuotas()
    const snapshots = await supervisor.queryQuotas!()
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]?.status).toBe('available')
    expect(snapshots[0]?.windows[0]?.remainingPercent).toBe(65)
  })
})
