import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createHarborError, err, ok } from '@harbor/contracts'
import type {
  AgentEventEnvelope,
  IAgentRegistry,
  IPtyRuntime,
  ServerEvent,
  SessionId
} from '@harbor/contracts'
import { createEventBus } from '../../../../core/event-bus/index.js'
import { createSqliteStorage } from '../../../../core/storage/index.js'
import { createSessionService } from '../../../../core/session/index.js'
import { createAgentSupervisor } from '../../../../core/agent-supervisor/index.js'

function createTestStorage() {
  const storage = createSqliteStorage(':memory:')
  onTestFinished(() => storage.close())
  return storage
}

function createPtyStub(): IPtyRuntime {
  const live = new Set<SessionId>()
  return {
    create: async ({ sessionId, cwd, cols, rows }) => {
      live.add(sessionId)
      return ok({
        sessionId,
        snapshotAnsi: '',
        seq: 1,
        cols,
        rows,
        fgPgid: 100,
        title: 'zsh',
        cwd
      })
    },
    attach: async () => err(createHarborError('NOT_FOUND', 'stub')),
    detach: () => {},
    write: () => ok(undefined),
    fencedWrite: () => ok(undefined),
    resize: () => ok(undefined),
    pause: () => ok(undefined),
    resume: () => ok(undefined),
    kill: async id => {
      live.delete(id)
      return ok(undefined)
    },
    inspectForeground: async () =>
      ok({
        pid: 4242,
        fgPgid: 4242,
        processName: 'claude',
        argv: ['claude', '--resume'],
        cwd: '/tmp/ws'
      }),
    listSessionIds: () => [...live],
    onData: () => () => {},
    onExit: () => () => {},
    dispose: async () => {}
  }
}

function createAgentRegistryStub(): IAgentRegistry {
  return {
    getAdapter: () => undefined,
    listKinds: () => ['claude'],
    listManifests: () => [],
    catalog: async () => [],
    register: () => {},
    unregister: () => false,
    detector: {
      detectFromProcess: (snapshot) =>
        snapshot.processName === 'claude'
          ? { agentKind: 'claude', confidence: 0.95, detectedBy: 'process' }
          : null
    },
    hookBridge: {
      parseHook: (raw) => {
        if (raw.hookName === 'PreToolUse') {
          return [
            {
              type: 'session.status',
              status: 'running',
              reason: 'PreToolUse'
            },
            {
              type: 'approval.requested',
              requestId: 'req_1',
              action: 'shell',
              title: 'Run tests',
              detail: raw.payload
            }
          ]
        }
        return []
      }
    }
  }
}

describe('agent supervisor monotonic seq persistence & event publication', () => {
  it('persists monotonic seq and publishes events for process detection and hook ingestion', async () => {
    const storage = createTestStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry: createAgentRegistryStub()
    })

    const publishedAgentEvents: AgentEventEnvelope[] = []
    eventBus.subscribe((ev: ServerEvent) => {
      if (ev.kind === 'agent') {
        publishedAgentEvents.push(ev.payload)
      }
    })

    const created = await sessionService.createTerminalSession({
      workspaceId: 'ws_1',
      cwd: '/tmp/ws'
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const { sessionId } = created.value.session

    // Track B: process foreground detection -> seq 1
    const probeRes = await supervisor.probePtySession(sessionId)
    expect(probeRes.ok).toBe(true)
    if (probeRes.ok) {
      expect(probeRes.value?.agentKind).toBe('claude')
    }

    // Track B: external hook ingestion -> seq 2, 3
    const hookRes = supervisor.ingestHook({
      sessionId,
      agentKind: 'claude',
      hookName: 'PreToolUse',
      payload: { command: 'pnpm test' }
    })
    expect(hookRes.ok).toBe(true)
    if (hookRes.ok) {
      expect(hookRes.value.map((e) => e.seq)).toEqual([2, 3])
    }

    const persisted = supervisor.listAgentEvents(sessionId)
    expect(persisted.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(persisted.map((e) => e.event.type)).toEqual([
      'agent.detected',
      'session.status',
      'approval.requested'
    ])
    expect(publishedAgentEvents).toEqual(persisted)

    // Session state reflects latest agent status
    const updatedSession = sessionService.getSession(sessionId)
    expect(updatedSession?.agentMode).toBe('pty')
    expect(updatedSession?.agentKind).toBe('claude')
    expect(updatedSession?.status).toBe('waiting_approval')

    expect(supervisor.listAgentEvents(sessionId, 1).map((e) => e.seq)).toEqual([2, 3])

    await supervisor.dispose()
    sessionService.dispose()
  })

  it('supports hibernate, single-flight lazy resume with config replay, auto-title, and NOT_FOUND degradation', async () => {
    const storage = createTestStorage()
    storage.listAgentEvents = () => { throw new Error('Unexpected full replay') }
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    let spawnCount = 0
    let failResumeNotFound = false
    const resumeSpawns: { resumeId?: string; mode?: string }[] = []
    const appliedConfigs: { configId: string; value: string }[] = []

    const mockAdapter = {
      kind: 'antigravity' as const,
      supportsStructured: true,
      manifest: {
        kind: 'antigravity' as const,
        displayName: 'Antigravity',
        description: 'test',
        defaultCommand: 'agy',
        supportsStructured: true,
        supportsPty: true,
        supportsResume: true,
        source: 'builtin' as const
      },
      async spawnStructured(opts: {
        readonly sessionId: SessionId
        readonly resumeExternalSessionId?: string
        readonly resumeMode?: 'resume' | 'load'
      }) {
        spawnCount += 1
        if (opts.resumeExternalSessionId) {
          resumeSpawns.push({
            resumeId: opts.resumeExternalSessionId,
            mode: opts.resumeMode
          })
          // Yield briefly so concurrent sendTurn + setConfigOption exercise single-flight locking
          await new Promise((r) => setTimeout(r, 25))
          if (failResumeNotFound) {
            return err(createHarborError('NOT_FOUND', 'External session deleted'))
          }
        }

        const listeners = new Set<(ev: AgentEventEnvelope['event']) => void>()
        let currentMode = 'default'
        const emit = (ev: AgentEventEnvelope['event']): void => {
          for (const fn of listeners) fn(ev)
        }

        const makeOptions = (modeVal: string) => [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select' as const,
            currentValue: modeVal,
            options: [
              { value: 'default', name: 'Default' },
              { value: 'auto', name: 'Auto' }
            ]
          }
        ]

        return ok({
          sessionId: opts.sessionId,
          agentKind: 'antigravity' as const,
          async sendTurn(content: string) {
            emit({ type: 'turn.started', turnId: `t-${spawnCount}`, userPrompt: content })
            emit({
              type: 'message.delta',
              turnId: `t-${spawnCount}`,
              messageId: `m-${spawnCount}`,
              role: 'assistant',
              delta: `Echo:${content}`
            })
            emit({ type: 'turn.finished', turnId: `t-${spawnCount}`, outcome: 'completed' })
            return ok(undefined)
          },
          async resolveApproval() {
            return ok(undefined)
          },
          async setConfigOption(configId: string, value: string) {
            appliedConfigs.push({ configId, value })
            if (configId === 'mode') currentMode = value
            const next = makeOptions(currentMode)
            emit({ type: 'config.updated', options: next })
            return ok(next)
          },
          async stop() {
            emit({ type: 'agent.exited', agentKind: 'antigravity', exitCode: 0, confirmed: true })
            return ok(undefined)
          },
          onEvent(fn: (ev: AgentEventEnvelope['event']) => void) {
            listeners.add(fn)
            emit({
              type: 'agent.session_bound',
              externalSessionId: opts.resumeExternalSessionId ?? 'ext-agy-777',
              resumable: true
            })
            emit({ type: 'config.updated', options: makeOptions(currentMode) })
            return () => listeners.delete(fn)
          }
        })
      }
    }

    const registry: IAgentRegistry = {
      ...createAgentRegistryStub(),
      getAdapter: (k) => (k === 'antigravity' ? mockAdapter : undefined),
      listKinds: () => ['antigravity']
    }

    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry: registry,
      idleHibernateMs: 0
    })
    sessionService.registerRuntime({
      kind: 'structured', isLive: supervisor.hasLiveSession, supportsResume: supervisor.supportsResume,
      hibernate: supervisor.hibernate, stop: supervisor.stop
    })

    const created = await supervisor.createStructuredAgent({
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      kind: 'antigravity'
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const sid = created.value.sessionId
    expect(sessionService.getSession(sid)?.externalSessionId).toBe('ext-agy-777')
    expect(sessionService.getSession(sid)?.resumable).toBe(true)

    // User switches safety mode to 'auto' and sends first prompt (which also auto-titles the session)
    await supervisor.setConfigOption(sid, 'mode', 'auto')
    await supervisor.sendTurn(sid, 'Refactor auth middleware cleanly')
    expect(sessionService.getSession(sid)?.title).toBe('Refactor auth middleware cleanly')

    // Hibernate session -> frees live process and transitions to dormant
    const hibRes = await supervisor.hibernate(sid)
    expect(hibRes.ok).toBe(true)
    expect(sessionService.getSession(sid)?.status).toBe('dormant')

    // Clear appliedConfigs to verify config replay on resume, then fire concurrent requests!
    appliedConfigs.length = 0
    const [turnRes, cfgRes] = await Promise.all([
      supervisor.sendTurn(sid, 'Follow up after hibernate'),
      supervisor.setConfigOption(sid, 'mode', 'auto')
    ])
    expect(turnRes.ok).toBe(true)
    expect(cfgRes.ok).toBe(true)

    // Single-flight: only ONE resume spawn occurred!
    expect(resumeSpawns).toEqual([{ resumeId: 'ext-agy-777', mode: 'resume' }])
    // Saved 'auto' config was replayed automatically onto the fresh resumed process!
    expect(appliedConfigs[0]).toEqual({ configId: 'mode', value: 'auto' })

    // Now hibernate again and simulate external session deletion -> NOT_FOUND degrades to exited
    await supervisor.hibernate(sid)
    const before = supervisor.readAgentHistory(sid, {})
    failResumeNotFound = true
    const failedTurn = await supervisor.sendTurn(sid, 'After deletion')
    expect(failedTurn).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    expect(sessionService.getSession(sid)?.status).toBe('exited')
    expect(sessionService.getSession(sid)?.resumable).toBe(false)
    expect(sessionService.getSession(sid)?.capabilities).not.toContain('send')
    expect(supervisor.readAgentHistory(sid, { throughSeq: before.throughSeq })).toEqual(before)
    expect((await supervisor.sendTurn(sid, 'Never start a new thread')).ok).toBe(false)
    expect(spawnCount).toBe(3)
    expect(resumeSpawns.at(-1)).toEqual({ resumeId: 'ext-agy-777', mode: 'resume' })

    await supervisor.dispose()
    sessionService.dispose()
  })
})

type AgentListener = (event: AgentEventEnvelope['event']) => void

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

// Keep retired listeners callable to simulate messages already queued in the adapter.
function createRuntimeFixture({ switching = false, defaults = undefined as import('@harbor/contracts').DefaultsStore | undefined, resume = true, idleMs = 0, exitOnSubscribe = false, supportsMode = false, storage = createTestStorage() } = {}) {
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  const callbacks: AgentListener[] = []
  const facts: string[] = []
  const calls: string[] = []
  const spawns: [string, string | undefined][] = []
  const prompts: string[] = []
  const controls = {
    unavailable: false,
    failSend: false,
    stopFailure: 'none' as 'none' | 'throw' | 'error',
    beforeStop: Promise.resolve(),
    beforeSpawn: Promise.resolve(),
    beforeApprove: Promise.resolve(),
    beforeSend: Promise.resolve()
  }
  eventBus.subscribe(e => { if (e.kind === 'session') facts.push(e.payload.type) })
  const agentRegistry: IAgentRegistry = {
    ...createAgentRegistryStub(),
    catalog: async () => ['fixture', 'second', 'third'].map(kind => ({
      kind, displayName: kind, description: '', defaultCommand: kind, source: 'builtin' as const,
      installed: true, supportsStructured: true, supportsPty: false, resolvedBinaryPath: null
    })),
    getAdapter: kind => ({
      kind,
      ...(switching && { safetyCapabilities: { enforce: true, supportedModes: ['default', 'plan'] as const } }),
      listModels: async () => [{ name: 'second', levels: ['high'] }],
      supportsStructured: true,
      manifest: {
        kind: 'fixture', displayName: 'fixture', description: 'offline', defaultCommand: 'fixture',
        supportsStructured: true, supportsPty: false, supportsResume: resume, source: 'builtin'
      },
      async spawnStructured({ sessionId, resumeExternalSessionId }) {
        spawns.push([kind, resumeExternalSessionId])
        calls.push('spawn')
        await controls.beforeSpawn
        if (controls.unavailable) return err(createHarborError('UNAVAILABLE', 'Missing CLI'))
        let emit: AgentListener
        return ok({
          sessionId, agentKind: kind,
          onEvent(listener) {
            callbacks.push(listener)
            emit = listener
            emit({ type: 'agent.session_bound', externalSessionId: switching ? 'native-' + kind : 'external-1', resumable: true })
            if (exitOnSubscribe) emit({ type: 'agent.exited', agentKind: 'fixture', exitCode: 0, confirmed: true })
            return () => { calls.push('unsubscribe') }
          },
          async sendTurn(content) {
            prompts.push(content)
            if (switching && !controls.failSend) {
              emit({ type: 'turn.started', turnId: 'same-id', userPrompt: content })
              emit({ type: 'turn.finished', turnId: 'same-id', outcome: 'completed' })
            }
            calls.push('send')
            await controls.beforeSend
            if (controls.failSend) return err(createHarborError('UNAVAILABLE', 'Offline failure'))
            return ok(undefined)
          },
          async resolveApproval(requestId, decision) {
            calls.push('approve')
            emit({ type: 'approval.resolved', requestId, decision, resolvedBy: 'user' })
            emit({ type: 'session.status', status: 'idle' })
            await controls.beforeApprove
            return ok(undefined)
          },
          ...(supportsMode
            ? {
                async setConfigOption(configId: string, value: string) {
                  if (configId !== 'mode') return err(createHarborError('INVALID_ARGUMENT', 'unsupported'))
                  const opts = [
                    {
                      id: 'mode',
                      name: 'Mode',
                      type: 'select' as const,
                      currentValue: value,
                      options: ['plan', 'default', 'accept-edits', 'auto', 'bypass'].map(v => ({ value: v, name: v }))
                    }
                  ]
                  emit?.({ type: 'config.updated', options: opts })
                  return ok(opts)
                }
              }
            : {}),
          async stop() {
            calls.push('stop')
            await controls.beforeStop
            if (controls.stopFailure === 'throw') throw new Error('stop failed')
            if (controls.stopFailure === 'error') return err(createHarborError('CONFLICT', 'stop failed'))
            emit({ type: 'agent.exited', agentKind: 'fixture', exitCode: 0, confirmed: true })
            return ok(undefined)
          }
        })
      }
    })
  }
  const supervisor = createAgentSupervisor({
    storage, eventBus, sessionService, ptyRuntime, agentRegistry, defaults, idleHibernateMs: idleMs
  })
  const unload = sessionService.registerRuntime({
    kind: 'structured',
    isLive: supervisor.hasLiveSession,
    refreshIdleTimer: supervisor.refreshIdleTimer,
    hasPending: supervisor.hasPendingCreations,
    supportsResume: supervisor.supportsResume,
    supportsInterrupt: supervisor.supportsInterrupt,
    supportsConfigure: supervisor.supportsConfigure,
    hibernate: supervisor.hibernate,
    stop: supervisor.stop
  })
  const params = { workspaceId: 'ws', cwd: '/tmp/ws', kind: 'fixture' }
  const start = async () => {
    const res = await supervisor.createStructuredAgent(params)
    if (!res.ok) throw new Error(res.error.message)
    return res.value.sessionId
  }
  return { spawns, prompts, storage, eventBus, sessionService, supervisor, callbacks, facts, calls, controls, start, unload, params }
}

describe('structured runtime ownership and session coordination', () => {
  it('switches lazily, preserves participation across silent hops and resumes the original native thread', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-switch-'))
    const file = join(dir, 'state.db')
    const original = createSqliteStorage(file)
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const first = createRuntimeFixture({ switching: true, supportsMode: true, storage: original })
    const id = await first.start()
    expect((await first.supervisor.sendTurn(id, 'one')).ok).toBe(true)
    const last = first.storage.latestAgentEvent(id, 'turn.finished')!.seq
    const change = (target: string) => first.supervisor.setConfigOption(id, 'switchAgent', target)
    expect((await change('missing')).ok).toBe(false)
    expect((await change('third')).ok).toBe(true)
    expect((await change('second')).ok).toBe(true)
    expect(first.spawns).toEqual([['fixture', undefined]])
    expect(first.prompts).toEqual(['one'])
    await first.supervisor.dispose()
    first.sessionService.dispose()
    original.close()
    const reopened = createSqliteStorage(file)
    onTestFinished(() => reopened.close())
    const second = createRuntimeFixture({ switching: true, supportsMode: true, storage: reopened })
    const { supervisor, sessionService, prompts, spawns, storage } = second
    sessionService.markStaleSessionsExited()
    expect(sessionService.getSession(id)?.status).toBe('dormant')
    expect(await supervisor.sendTurn(id, 'two')).toMatchObject({ ok: true })
    expect(prompts[0]).toContain('handoff from fixture')
    expect(prompts[0]).toContain('harbor session history --from 1')
    expect((await supervisor.setConfigOption(id, 'switchAgent', 'fixture')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch?.lastActiveSeq).toBe(last)
    expect((await supervisor.sendTurn(id, 'three')).ok).toBe(true)
    expect(spawns).toEqual([['second', undefined], ['fixture', 'native-fixture']])
    expect(prompts[1]).toContain('handoff from second')
    expect(prompts[1]).toContain('--from ' + (last + 1))
    expect((await supervisor.sendTurn(id, 'four')).ok).toBe(true)
    expect(prompts[2]).toBe('four')
    const starts = storage.listAgentEvents(id).map(e => e.event).filter(e => e.type === 'turn.started')
    expect(new Set(starts.slice(0, 3).map(e => e.turnId)).size).toBe(3)
    expect(starts.map(e => e.userPrompt)).toEqual(['one', 'two', 'three', 'four'])
    await supervisor.dispose()
    sessionService.dispose()
  })

  it('keeps bot, delegation, worker and side-chat ownership and scopes options to the participating engine', async () => {
    const { supervisor, sessionService, params, callbacks, start } = createRuntimeFixture({ switching: true, supportsMode: true })
    const parent = await start()
    for (const owner of [
      { botId: 'home' },
      { botId: 'child', delegatedFrom: { botId: 'origin', sessionId: parent, hostId: 'peer' } },
      { createdBySessionId: parent, createdByBotId: 'origin' },
      { sideOfSessionId: parent }
    ]) {
      const created = await supervisor.createStructuredAgent({ ...params, ...owner, title: 'kept', defaultSafetyMode: 'plan' })
      if (!created.ok) throw new Error(created.error.message)
      const id = created.value.sessionId
      const config = [{ id: 'model', type: 'select' as const, name: 'Model', currentValue: 'only-A', options: [] }]
      callbacks.at(-1)!({ type: 'config.updated', options: config })
      expect(await supervisor.setConfigOption(id, 'switchAgent', 'second')).toMatchObject({ ok: true, value: [] })
      expect(sessionService.getSession(id)).toMatchObject({
        ...owner, sessionId: id, title: 'kept', workspaceId: params.workspaceId, cwd: params.cwd,
        agentKind: 'second', launch: { safetyMode: 'plan' }
      })
      if (owner.sideOfSessionId) expect((await supervisor.setConfigOption(id, 'mode', 'bypass')).ok).toBe(false)
      expect(await supervisor.setConfigOption(id, 'switchAgent', 'fixture')).toMatchObject({ ok: true, value: config })
      expect(sessionService.getSession(parent)?.agentKind).toBe('fixture')
    }
    await supervisor.dispose()
    sessionService.dispose()
  })

  it('changes the next launch tier after switching back without waking or reusing the old permission', async () => {
    const { supervisor, sessionService, start, spawns } = createRuntimeFixture({ switching: true, supportsMode: true })
    try {
      const id = await start()
      expect((await supervisor.setConfigOption(id, 'mode', 'default')).ok).toBe(true)
      expect((await supervisor.setConfigOption(id, 'switchAgent', 'second')).ok).toBe(true)
      expect((await supervisor.setConfigOption(id, 'mode', 'plan')).ok).toBe(true)
      expect((await supervisor.setConfigOption(id, 'switchAgent', 'fixture')).ok).toBe(true)
      expect(sessionService.getSession(id)?.launch?.safetyMode).toBe('plan')
      expect((await supervisor.setConfigOption(id, 'mode', 'bypass')).ok).toBe(false)
      expect(sessionService.getSession(id)?.launch?.safetyMode).toBe('plan')
      expect((await supervisor.setConfigOption(id, 'mode', 'default')).ok).toBe(true)
      expect(sessionService.getSession(id)?.launch?.safetyMode).toBe('default')
      expect(spawns).toHaveLength(1)
      expect((await supervisor.sendTurn(id, 'resume')).ok).toBe(true)
      expect(spawns.at(-1)).toEqual(['fixture', 'native-fixture'])
      expect(supervisor.readAgentHistory(id, { limit: 1 }, true).configOptions?.find(o => o.id === 'mode')?.currentValue).toBe('default')
    } finally {
      await supervisor.dispose()
      sessionService.dispose()
    }
  })

  it('allows returning to the previous thread when the new provider failed before binding', async () => {
    const { supervisor, sessionService, callbacks, start } = createRuntimeFixture({ switching: true, supportsMode: true })
    const id = await start()
    expect((await supervisor.setConfigOption(id, 'switchAgent', 'second')).ok).toBe(true)
    expect((await supervisor.sendTurn(id, 'attempt')).ok).toBe(true)
    sessionService.updateAgentState(id, { externalSessionId: null, resumable: false, status: 'error' })
    callbacks.at(-1)!({ type: 'agent.exited', agentKind: 'second', confirmed: true, exitCode: 1 })
    expect(sessionService.getSession(id)?.status).toBe('error')
    expect((await supervisor.setConfigOption(id, 'switchAgent', 'fixture')).ok).toBe(true)
    expect(sessionService.getSession(id)?.externalSessionId).toBe('native-fixture')
    await supervisor.dispose()
    sessionService.dispose()
  })

  it('rejects unsafe and concurrent switches and can retry after stop failure', async () => {
    const { supervisor, sessionService, controls, callbacks, start } = createRuntimeFixture({ switching: true, supportsMode: true })
    const id = await start()
    const change = () => supervisor.setConfigOption(id, 'switchAgent', 'second')
    for (const status of ['running', 'waiting_input', 'waiting_approval'] as const) {
      callbacks[0]!({ type: 'session.status', status })
      expect((await change()).ok).toBe(false)
    }
    callbacks[0]!({ type: 'session.status', status: 'error' })
    controls.stopFailure = 'error'
    expect((await change()).ok).toBe(false)
    expect(sessionService.getSession(id)?.agentKind).toBe('fixture')
    controls.stopFailure = 'none'
    const blocker = gate()
    controls.beforeStop = blocker.promise
    const pending = change()
    expect((await change()).ok).toBe(false)
    expect((await supervisor.sendTurn(id, 'race')).ok).toBe(false)
    blocker.release()
    expect(await pending).toMatchObject({ ok: true })
    await supervisor.dispose()
    sessionService.dispose()
  })

  it('keeps a pinned worker awake, then sleeps it at two minutes without sleeping regular chats',async()=>{
    vi.useFakeTimers()
    const {supervisor,sessionService,params,start}=createRuntimeFixture({idleMs:1800000})
    try{
      const regular=await start()
      const created=await supervisor.createStructuredAgent({...params,createdByBotId:'bot',createdBySessionId:'chat'})
      if(!created.ok)throw Error(created.error.message)
      const id=created.value.sessionId
      expect((await sessionService.setKeepAlive(id,true)).ok).toBe(true)
      await vi.advanceTimersByTimeAsync(120001)
      expect(sessionService.getSession(id)?.status).toBe('idle')
      await sessionService.setKeepAlive(id,false)
      await vi.advanceTimersByTimeAsync(119999)
      expect(sessionService.getSession(id)?.status).toBe('idle')
      await vi.advanceTimersByTimeAsync(1)
      expect(sessionService.getSession(id)?.status).toBe('dormant')
      expect(sessionService.getSession(regular)?.status).toBe('idle')
    }finally{
      await supervisor.dispose()
      vi.useRealTimers()
    }
  })

  it('surfaces a failed turn as error without locking the session and reclaims idle runtime after concurrent use', async () => {
    vi.useFakeTimers()
    const { sessionService: service, supervisor, callbacks, start, calls } = createRuntimeFixture({ idleMs: 100 })
    try {
      const id = await start()
      callbacks[0]!({ type: 'turn.finished', turnId: 't', outcome: 'failed', errorMessage: 'invalid prompt' })
      callbacks[0]!({ type: 'session.status', status: 'error', reason: 'invalid prompt' })
      expect(supervisor.readLatestSummary(id)).toMatchObject({ value: { errorMessage: 'invalid prompt' } })
      expect(service.getSession(id)).toMatchObject({
        status: 'error',
        runtimeState: 'failed',
        activity: 'idle'
      })
      expect(service.getSession(id)?.capabilities).toEqual(
        expect.arrayContaining(['rename', 'send', 'hibernate', 'archive', 'stop'])
      )
      const hold = gate()
      const operation = service.withRuntimeUse(id, async () => {
        await hold.promise
        return ok(undefined)
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(calls).not.toContain('stop')
      hold.release()
      await operation
      await vi.advanceTimersByTimeAsync(100)
      expect(service.getSession(id)?.status).toBe('error')
      expect(service.getSession(id)?.capabilities).toEqual(
        expect.arrayContaining(['rename', 'send', 'archive'])
      )
      expect(calls).toEqual(['spawn', 'stop', 'unsubscribe'])
    } finally {
      await supervisor.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps the live owner after failed sleep or stop, and commits only successful archive facts', async () => {
    const { sessionService: service, supervisor, callbacks, facts, calls, controls, start, unload } = createRuntimeFixture()
    const starting = start()
    expect(unload().ok).toBe(false)
    const id = await starting
    for (const failure of ['throw', 'error'] as const) {
      controls.stopFailure = failure
      expect((await service.archiveSession(id)).ok).toBe(false)
      expect((await service.stopSession(id)).ok).toBe(false)
      expect(supervisor.hasLiveSession(id)).toBe(true)
      expect(service.getSession(id)).toMatchObject({ status: 'idle', management: 'active' })
      expect(calls).not.toContain('unsubscribe')
      expect(facts).not.toContain('session.archived')
    }
    expect(unload().ok).toBe(false)
    controls.stopFailure = 'none'
    for (const status of ['waiting_input', 'waiting_approval', 'running'] as const) {
      callbacks[0]!({ type: 'session.status', status })
      expect((await service.archiveSession(id)).ok).toBe(false)
      expect((await supervisor.hibernate(id)).ok).toBe(false)
    }
    callbacks[0]!({ type: 'session.status', status: 'idle' })
    const hold = gate()
    controls.beforeStop = hold.promise
    const archive = service.archiveSession(id)
    expect((await supervisor.sendTurn(id, 'blocked')).ok).toBe(false)
    expect((await supervisor.approve(id, 'old', 'allow')).ok).toBe(false)
    expect((await supervisor.setConfigOption(id, 'model', 'blocked')).ok).toBe(false)
    expect(supervisor.hasLiveSession(id)).toBe(true)
    hold.release()
    expect((await archive).ok).toBe(true)
    expect((await service.archiveSession(id)).ok).toBe(true)
    expect(facts.filter(f => f === 'session.archived')).toHaveLength(1)
    expect(calls.filter(c => c === 'unsubscribe')).toHaveLength(1)
    expect(calls).not.toContain('send')
    expect(service.getSession(id)).toMatchObject({ status: 'dormant', management: 'archived' })
    expect((await supervisor.sendTurn(id, 'blocked')).ok).toBe(false)
    expect(unload().ok).toBe(true)
    await expect(start()).rejects.toThrow()
    await supervisor.dispose()
  })

  it('blocks archive during send, approve and wake, then ignores retired callbacks after restoration or deletion', async () => {
    const { sessionService: service, supervisor, callbacks, controls, start, calls, params } = createRuntimeFixture()
    const id = await start()
    const send = gate()
    controls.beforeSend = send.promise
    const sending = supervisor.sendTurn(id, 'message')
    expect((await service.archiveSession(id)).ok).toBe(false)
    await vi.waitFor(() => expect(calls).toContain('send'))
    expect(await supervisor.sendTurn(id, 'second client')).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    send.release()
    expect((await sending).ok).toBe(true)

    callbacks[0]!({ type: 'approval.requested', requestId: 'r', action: 'edit', detail: {}, title: 'approve' })
    const approval = gate()
    controls.beforeApprove = approval.promise
    const approving = supervisor.approve(id, 'r', 'allow')
    expect((await supervisor.approve(id, 'r', 'allow')).ok).toBe(false)
    expect((await service.archiveSession(id)).ok).toBe(false)
    approval.release()
    expect((await approving).ok).toBe(true)
    expect((await service.archiveSession(id)).ok).toBe(true)
    const archivedHistory = supervisor.listAgentEvents(id)
    expect((await supervisor.importExternalSession({ ...params, externalSessionId: 'external-1' })).ok).toBe(false)
    expect((await service.restoreSession(id)).ok).toBe(true)
    expect(calls.filter(c => c === 'spawn')).toHaveLength(1)
    expect(supervisor.listAgentEvents(id)).toEqual(archivedHistory)

    const resume = gate()
    controls.beforeSpawn = resume.promise
    const waking = supervisor.sendTurn(id, 'resume')
    expect(supervisor.hasLiveSession(id)).toBe(true)
    expect((await service.archiveSession(id)).ok).toBe(false)
    resume.release()
    expect((await waking).ok).toBe(true)
    const history = supervisor.listAgentEvents(id)
    callbacks[0]!({ type: 'session.status', status: 'exited' })
    expect(supervisor.hasLiveSession(id)).toBe(true)
    expect(supervisor.listAgentEvents(id)).toEqual(history)
    expect((await service.archiveSession(id)).ok).toBe(true)
    expect((await service.deleteSession(id, true)).ok).toBe(true)
    callbacks[1]!({ type: 'session.status', status: 'running' })
    expect(service.getSession(id)).toBeUndefined()
    expect(supervisor.listAgentEvents(id)).toEqual([])
    expect((await supervisor.sendTurn(id, 'deleted')).ok).toBe(false)
    await supervisor.dispose()
  })

  it('blocks delivery of a prompt when an explicit Worker mode cannot be applied', async () => {
    const { supervisor, params, sessionService } = createRuntimeFixture()
    const result = await supervisor.createStructuredAgent({
      ...params, createdByBotId: 'b', defaultSafetyMode: 'default', initialPrompt: 'do not send'
    })
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('无法应用执行权限') } })
    const id = sessionService.listSessions()[0]!.sessionId
    expect(supervisor.listAgentEvents(id).some(e => e.event.type === 'turn.started')).toBe(false)
    await supervisor.dispose()
  })

  it('retains a published session and diagnostics if the initial prompt fails', async () => {
    const { sessionService, supervisor, controls, params, facts } = createRuntimeFixture({ supportsMode: true })
    controls.failSend = true
    const res = await supervisor.createStructuredAgent({
      ...params, defaultSafetyMode: 'auto', initialPrompt: 'test'
    })
    expect(res.ok).toBe(false)
    const [session] = sessionService.listSessions()
    expect(session).toMatchObject({ management: 'active', runtimeState: 'failed' })
    expect(session?.capabilities).toContain('archive')
    expect(facts).not.toContain('session.removed')
    expect(supervisor.listAgentEvents(session!.sessionId).at(-1)?.event).toMatchObject({ reason: 'Offline failure' })
    await supervisor.dispose()
  })

  it('isolates reused adapter turn and approval identifiers after waking the same session', async () => {
    const { sessionService: service, supervisor, callbacks, start } = createRuntimeFixture()
    const id = await start()
    for (const i of [0, 1]) {
      if (i === 1) {
        expect((await service.hibernateSession(id)).ok).toBe(true)
        expect((await supervisor.sendTurn(id, 'again')).ok).toBe(true)
      }
      callbacks[i]!({ type: 'turn.started', turnId: '1' })
      callbacks[i]!({ type: 'approval.requested', requestId: '1', turnId: '1', title: 'check', action: 'test', detail: {} })
      const request = supervisor.listAgentEvents(id).at(-1)!.event
      if (request.type !== 'approval.requested') throw new Error('Expected approval request')
      if (i === 1) {
        expect(request.turnId).not.toBe('1')
        expect((await supervisor.approve(id, '1', 'allow')).ok).toBe(false)
      }
      expect((await supervisor.approve(id, request.requestId, 'deny')).ok).toBe(true)
      expect(supervisor.listAgentEvents(id).at(-2)!.event).toMatchObject({
        type: 'approval.resolved', requestId: request.requestId
      })
      callbacks[i]!({ type: 'turn.finished', turnId: '1', outcome: 'completed' })
      expect(supervisor.listAgentEvents(id).at(-1)!.event).toMatchObject({ turnId: request.turnId })
    }
    await supervisor.dispose()
  })

  it('requires declared resume and interrupt support and respects synchronous buffered exits', async () => {
    const { sessionService, supervisor, start, calls, params } = createRuntimeFixture({ resume: false })
    const id = await start()
    expect(sessionService.getSession(id)?.resumable).toBe(false)
    expect((await supervisor.sendTurn(id, '', { interrupt: true })).ok).toBe(false)
    expect((await supervisor.importExternalSession({ ...params, externalSessionId: 'other' })).ok).toBe(false)
    expect((await sessionService.archiveSession(id)).ok).toBe(false)
    expect(calls).toEqual(['spawn'])
    const wait = supervisor.waitForIdle(id, { afterSeq: supervisor.listAgentEvents(id).at(-1)!.seq })
    expect((await sessionService.stopSession(id)).ok).toBe(true)
    expect(await wait).toMatchObject({ value: { status: 'exited' } })
    expect((await sessionService.archiveSession(id)).ok).toBe(true)
    await supervisor.dispose()

    const early = createRuntimeFixture({ exitOnSubscribe: true })
    const earlyId = await early.start()
    expect(early.supervisor.hasLiveSession(earlyId)).toBe(false)
    expect(early.sessionService.getSession(earlyId)?.status).toBe('dormant')
    expect(early.calls).toEqual(['spawn', 'unsubscribe'])
    await early.supervisor.dispose()
  })

  it('keeps the same terminal identity across foreground changes and rejects a delayed probe after exit', async () => {
    const storage = createTestStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const service = createSessionService({ storage, eventBus, ptyRuntime })
    let foreground = 'claude'
    const agentRegistry: IAgentRegistry = {
      ...createAgentRegistryStub(),
      detector: { detectFromProcess: () => ({ agentKind: foreground, confidence: 1, detectedBy: 'process' }) }
    }
    const supervisor = createAgentSupervisor({ storage, eventBus, sessionService: service, ptyRuntime, agentRegistry })
    const result = await service.createTerminalSession({ workspaceId: 'ws', cwd: '/tmp/ws' })
    if (!result.ok) throw new Error(result.error.message)
    const id = result.value.session.sessionId
    for (foreground of ['claude', 'codex']) {
      expect((await supervisor.probePtySession(id)).ok).toBe(true)
      expect(service.getSession(id)).toMatchObject({
        sessionKind: 'terminal', runtimeKind: 'pty', agentKind: foreground, sessionId: id
      })
    }
    foreground = 'claude'
    const late = supervisor.probePtySession(id)
    service.updateAgentState(id, { status: 'exited' })
    expect((await late).ok).toBe(false)
    expect(supervisor.listAgentEvents(id)).toHaveLength(2)
    expect(service.getSession(id)?.status).toBe('exited')
    await supervisor.dispose()
  })
})

describe('committed history and runtime authority', () => {
  it('marks an incomplete turn and rejects a summary containing a single oversized event', async () => {
    const storage = createTestStorage()
    const { supervisor, sessionService, callbacks, start } = createRuntimeFixture({ storage })
    try {
      const sessionId = await start()
      callbacks[0]!({ type: 'turn.started', turnId: 't', userPrompt: 'request' })
      const seq = supervisor.lastAgentSeq(sessionId) + 2
      const envelope = { sessionId, workspaceId: 'ws', timestampMs: Date.now(), seq }
      const event = { type: 'message.delta', turnId: 't', messageId: 'm', role: 'assistant', delta: 'partial' } as const
      storage.appendAgentEvent({ ...envelope, event })
      expect(supervisor.readLatestSummary(sessionId)).toMatchObject({
        value: { assistantReply: 'partial', historyIncomplete: true, lastSeq: seq }
      })
      storage.appendAgentEvent({ ...envelope, seq: seq + 1, event: { ...event, delta: 'x'.repeat(2 * 1024 * 1024) } })
      expect(supervisor.readLatestSummary(sessionId)).toMatchObject({ ok: false, error: { code: 'BACKPRESSURE' } })
      expect(supervisor.readAgentHistory(sessionId, { afterSeq: seq }).gaps).toEqual([
        { fromSeq: seq + 1, toSeq: seq + 1, reason: 'oversized' }
      ])
    } finally {
      await supervisor.dispose()
      sessionService.dispose()
    }
  })

  it('does not advance history or retry a delivered approval when persistence fails', async () => {
    const { supervisor, sessionService, eventBus, callbacks, start, storage, calls } = createRuntimeFixture()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const id = await start()
      const before = supervisor.lastAgentSeq(id)
      const facts: ServerEvent[] = []
      const off = eventBus.subscribe(event => facts.push(event))
      const approval = { type: 'approval.requested', requestId: 'approval', action: 'read', title: 'Approve?', detail: {} } as const
      const commit = storage.commitAgentEvent
      const diskFull = () => { throw new Error('disk full') }
      storage.commitAgentEvent = diskFull
      callbacks[0]!(approval)
      storage.commitAgentEvent = commit
      expect(facts).toEqual([])
      expect(log).toHaveBeenCalled()
      expect(supervisor.lastAgentSeq(id)).toBe(before)
      expect(supervisor.pendingApprovalCount(id)).toBe(0)
      expect(sessionService.getSession(id)?.status).toBe('idle')
      expect((await supervisor.approve(id, 'approval', 'deny')).ok).toBe(false)

      callbacks[0]!(approval)
      expect(supervisor.lastAgentSeq(id)).toBe(before + 1)
      expect(facts.map(e => e.kind)).toEqual(['session', 'agent'])
      expect(sessionService.getSession(id)?.status).toBe('waiting_approval')
      expect(supervisor.pendingApprovalCount(id)).toBe(1)
      const page = supervisor.readAgentHistory(id, { afterSeq: before + 1 }, true)
      expect(page.events).toEqual([])
      expect(page.pendingApprovals).toMatchObject([{ seq: before + 1, event: approval }])
      callbacks[0]!({ type: 'turn.finished', turnId: 't', outcome: 'interrupted' })
      expect(supervisor.readAgentHistory(id, {}, true).pendingApprovals).toEqual([])
      expect(supervisor.readLatestSummary(id)).toMatchObject({ value: { pendingApprovals: 0 } })
      expect((await supervisor.approve(id, 'approval', 'allow')).ok).toBe(false)

      callbacks[0]!({ ...approval, requestId: 'delivered' })
      const last = supervisor.lastAgentSeq(id)
      storage.commitAgentEvent = diskFull
      expect(await supervisor.approve(id, 'delivered', 'deny')).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } })
      storage.commitAgentEvent = commit
      expect(supervisor.lastAgentSeq(id)).toBe(last)
      expect(supervisor.readAgentHistory(id, {}, true).pendingApprovals).toEqual([])
      expect(await supervisor.approve(id, 'delivered', 'allow')).toMatchObject({ error: { code: 'CONFLICT' } })
      expect(calls.filter(call => call === 'approve')).toHaveLength(1)
      off()
    } finally {
      log.mockRestore()
      await supervisor.dispose()
      sessionService.dispose()
    }
  })

  it('cancels outstanding waits on shutdown and ignores queued completion callbacks', async () => {
    vi.useFakeTimers()
    const { supervisor, storage, callbacks, start } = createRuntimeFixture()
    try {
      const id = await start()
      const afterSeq = supervisor.lastAgentSeq(id)
      const timed = supervisor.waitForIdle(id, { afterSeq, timeoutMs: 10 })
      await vi.advanceTimersByTimeAsync(10)
      expect(await timed).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
      const waiting = supervisor.waitForIdle(id, { afterSeq })
      const pages = vi.spyOn(storage, 'readAgentHistory')
      callbacks[0]!({ type: 'turn.finished', turnId: 'last', outcome: 'completed' })
      await supervisor.dispose()
      expect(vi.getTimerCount()).toBe(0)
      const cancelled = { ok: false, error: { code: 'CANCELLED' } }
      expect(await waiting).toMatchObject(cancelled)
      expect(await supervisor.waitForIdle(id)).toMatchObject(cancelled)
      expect(pages).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads only the current turn for summary and wait, even over multiple pages, with no full history read', async () => {
    const storage = createTestStorage()
    storage.listAgentEvents = () => { throw new Error('Unexpected full replay') }
    const { supervisor, sessionService, callbacks, start, controls } = createRuntimeFixture({ storage })
    try {
      const id = await start()
      const emit = callbacks[0]!
      emit({ type: 'turn.started', turnId: 'old', userPrompt: 'previous' })
      emit({ type: 'turn.finished', turnId: 'old', outcome: 'completed' })
      const before = supervisor.lastAgentSeq(id)
      emit({ type: 'turn.started', turnId: 'new', userPrompt: 'latest' })
      let settled = false
      const waiting = supervisor.waitForIdle(id, { timeoutMs: 3000 }).then(v => { settled = true; return v })
      await Promise.resolve()
      expect(settled).toBe(false)
      for (let i = 0; i < 503; i++) emit({
        type: 'message.delta', turnId: 'new', role: 'assistant', messageId: 'message', delta: 'a'
      })
      emit({ type: 'tool.started', turnId: 'new', toolName: 'read', toolCallId: 'tool', input: {} })
      const reads = vi.spyOn(storage, 'readAgentHistory')
      emit({ type: 'turn.finished', turnId: 'new', outcome: 'completed' })
      emit({ type: 'session.status', status: 'idle' })
      const summary = await waiting
      const cursors = reads.mock.calls.map(([, query]) => query.afterSeq)
      expect(cursors.length).toBeGreaterThan(1)
      expect(new Set(cursors).size).toBe(cursors.length)
      expect(summary).toMatchObject({ value: {
        turnId: 'new', userPrompt: 'latest', assistantReply: 'a'.repeat(503), toolCount: 1,
        lastSeq: supervisor.lastAgentSeq(id)
      } })
      expect(await supervisor.waitForIdle(id, { afterSeq: before, timeoutMs: 100 })).toEqual(summary)
      emit({ type: 'config.updated', options: [{ id: 'mode', name: 'mode', type: 'select', currentValue: 'x', options: [] }] })
      expect(supervisor.readAgentHistory(id, { limit: 1 }, true).configOptions).toMatchObject([{ id: 'mode' }])
      expect((await supervisor.hibernate(id)).ok).toBe(true)
      const closed = supervisor.readAgentHistory(id, {})
      controls.unavailable = true
      expect(await supervisor.sendTurn(id, 'do not retry')).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
      expect(supervisor.readAgentHistory(id, {})).toEqual(closed)
      expect((await sessionService.archiveSession(id)).ok).toBe(true)
      expect(supervisor.readAgentHistory(id, {})).toEqual(closed)
    } finally {
      await supervisor.dispose()
      sessionService.dispose()
    }
  })
})

it('updates negotiated capabilities and records attachment turns with public metadata only', async () => {
  const { start, callbacks, supervisor, sessionService, storage } = createRuntimeFixture()
  try {
    const id = await start()
    const emit = callbacks[0]!
    const attachmentCapabilities = { images: true, files: false }
    emit({ type: 'agent.detected', agentKind: 'acp', mode: 'structured', confidence: 1,
      detectedBy: 'adapter', attachmentCapabilities })
    expect(sessionService.getSession(id)?.attachmentCapabilities).toEqual(attachmentCapabilities)
    const meta = { id: 'a', kind: 'image', mimeType: 'image/png', size: 80, name: 'a.png' } as const
    const attachments = [{ ...meta, path: '/private/path' }]
    expect((await supervisor.sendTurn(id, 'reply', { attachments })).ok).toBe(true)
    emit({ type: 'turn.started', turnId: 't', userPrompt: 'reply', attachments })
    const saved = storage.listAgentEvents(id).at(-1)!.event
    expect(saved).toMatchObject({ attachments: [meta], userPrompt: 'reply' })
    expect(JSON.stringify(saved)).not.toContain('/private')
  } finally { await supervisor.dispose(); sessionService.dispose() }
})

it('creates lazy blank project conversations without upfront spawning, configures pre-launch model, and survives restart', async () => {
  const { supervisor, sessionService, calls, callbacks, params } = createRuntimeFixture()
  try {
    const created = await supervisor.createStructuredAgent({
      ...params,
      title: '#1',
      lazy: true
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const id = created.value.sessionId
    expect(calls).toEqual([])
    expect(supervisor.hasLiveSession(id)).toBe(false)
    expect(created.value).toMatchObject({
      status: 'dormant',
      runtimeState: 'dormant',
      agentMode: 'structured'
    })
    expect(created.value.capabilities).toEqual(expect.arrayContaining(['send', 'configure', 'archive']))

    expect((await supervisor.setConfigOption(id, 'model', 'gpt-5-codex')).ok).toBe(true)
    expect((await supervisor.setConfigOption(id, 'thought_level', 'high')).ok).toBe(true)
    expect(calls).toEqual([])
    expect(sessionService.getSession(id)?.launch).toMatchObject({
      model: 'gpt-5-codex',
      effort: 'high'
    })

    sessionService.markStaleSessionsExited()
    expect(sessionService.getSession(id)?.status).toBe('dormant')
    expect(sessionService.getSession(id)?.capabilities).toContain('send')

    expect((await supervisor.sendTurn(id, 'Refactor workspace sidebar')).ok).toBe(true)
    expect(calls).toContain('spawn')
    expect(calls).toContain('send')
    callbacks[0]!({
      type: 'turn.started',
      turnId: 't1',
      userPrompt: 'Refactor workspace sidebar'
    })
    expect(sessionService.getSession(id)?.title).toBe('Refactor workspace sidebar')
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('does not acknowledge a dormant-only edit after first spawn captured the launch settings', async () => {
  const { supervisor, sessionService, controls, params, calls } = createRuntimeFixture()
  const spawning = gate()
  controls.beforeSpawn = spawning.promise
  try {
    const created = await supervisor.createStructuredAgent({ ...params, lazy: true, defaultSafetyMode: 'bypass' })
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.sessionId
    const send = supervisor.sendTurn(id, 'first turn')
    await vi.waitFor(() => expect(calls).toContain('spawn'))
    const edit = supervisor.setConfigOption(id, 'mode', 'auto')
    spawning.release()
    expect((await edit).ok).toBe(false)
    expect((await send).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch?.safetyMode).toBe('bypass')
    expect(calls.filter(call => call === 'spawn')).toHaveLength(1)
  } finally {
    spawning.release()
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('persists a runtime native mode for lazy creation', async () => {
  const { supervisor, sessionService, params } = createRuntimeFixture()
  try {
    const created = await supervisor.createStructuredAgent({
      ...params, lazy: true, runtimeNativeMode: { agent: params.kind, value: 'custom-mode' }
    })
    if (!created.ok) throw new Error(created.error.message)
    expect(sessionService.getSession(created.value.sessionId)?.launch?.runtimeNativeMode).toBe('custom-mode')
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('stops before sending when a resumed engine cannot restore explicit effort over stale history', async () => {
  const { supervisor, sessionService, start, callbacks, calls } = createRuntimeFixture()
  try {
    const id = await start()
    callbacks[0]!({ type: 'config.updated', options: [{
      id: 'thought_level', name: 'Thinking', type: 'select', currentValue: 'high',
      options: [{ value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra high' }]
    }] })
    expect(sessionService.updateAgentState(id, { launch: { effort: 'xhigh' } }).ok).toBe(true)
    expect((await supervisor.hibernate(id)).ok).toBe(true)
    const result = await supervisor.sendTurn(id, 'resume')
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(calls).not.toContain('send')
    expect(sessionService.getSession(id)?.status).toBe('dormant')
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('snapshots Bot defaults on creation and keeps only compatible thinking levels on first-turn model changes', async () => {
  const values = { agent: 'fixture', model: 'first', effort: 'high', safetyMode: 'plan' as const }
  const { supervisor, sessionService, params } = createRuntimeFixture({
    defaults: { list: () => [{ scope: 'bot', id: 'b', version: 1, values }], save: () => false }
  })
  try {
    const created = await supervisor.createStructuredAgent({ ...params, botId: 'b', lazy: true })
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.sessionId
    Object.assign(values, { model: 'changed', safetyMode: 'auto' })
    expect(sessionService.getSession(id)?.launch).toMatchObject({ model: 'first', effort: 'high', safetyMode: 'plan' })
    expect((await supervisor.setConfigOption(id, 'model', 'second')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch?.effort).toBe('high')
    expect((await supervisor.setConfigOption(id, 'model', 'cli-default')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch?.effort).toBeUndefined()
    expect(sessionService.getSession(id)?.launch?.model).toBeUndefined()
    expect(values.model).toBe('changed')
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('refreshes expired model catalog via listModels(true) on dormant model switch so compatible effort is never lost, and applies target plugin defaults when switching agent on a blank project session', async () => {
  const storage = createTestStorage()
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

  const listModelsCalls: boolean[] = []
  const codexAdapter = {
    kind: 'codex',
    supportsStructured: true,
    // Simulate 60s TTL cache expired: listModels(false) returns [], listModels(true) fetches real catalog
    listModels: async (refresh = false) => {
      listModelsCalls.push(refresh)
      return refresh
        ? [
            { name: 'gpt-5-codex', levels: ['low', 'medium', 'high'] },
            { name: 'gpt-5-nano', levels: ['low'] }
          ]
        : []
    },
    manifest: {
      kind: 'codex',
      displayName: 'Codex',
      description: 'Codex',
      defaultCommand: 'codex',
      supportsStructured: true,
      supportsPty: true,
      supportsResume: true,
      source: 'builtin' as const
    },
    spawnStructured: async () => err(createHarborError('UNAVAILABLE', 'unused'))
  }
  const claudeAdapter = {
    kind: 'claude',
    supportsStructured: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
    nativeLaunchModes: [{ value: 'claude-native', name: 'Claude Native' }],
    manifest: {
      kind: 'claude',
      displayName: 'Claude',
      description: 'Claude',
      defaultCommand: 'claude',
      supportsStructured: true,
      supportsPty: true,
      supportsResume: true,
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
      source: 'builtin' as const
    },
    spawnStructured: async () => err(createHarborError('UNAVAILABLE', 'unused'))
  }
  const adapters = new Map<string, import('@harbor/contracts').IAgentAdapter>([
    ['codex', codexAdapter],
    ['claude', claudeAdapter]
  ])
  const registry: IAgentRegistry = {
    ...createAgentRegistryStub(),
    getAdapter: (k) => adapters.get(k),
    listKinds: () => [...adapters.keys()],
    listManifests: () => [...adapters.values()].map((a) => a.manifest)
  }

  storage.defaults.save({
    scope: 'agent',
    id: 'codex',
    version: 0,
    values: { model: 'gpt-5-codex', effort: 'high', safetyMode: 'auto' }
  })
  storage.defaults.save({
    scope: 'agent',
    id: 'claude',
    version: 0,
    values: { model: 'claude-sonnet-4-6', effort: 'xhigh', nativeLaunchMode: { agent: 'claude', value: 'claude-native' } }
  })

  const supervisor = createAgentSupervisor({
    storage,
    eventBus,
    sessionService,
    ptyRuntime,
    agentRegistry: registry,
    defaults: storage.defaults
  })
  sessionService.registerRuntime({
    kind: 'structured',
    isLive: supervisor.hasLiveSession,
    supportsResume: supervisor.supportsResume,
    supportsConfigure: supervisor.supportsConfigure,
    hibernate: supervisor.hibernate,
    stop: supervisor.stop
  })
  try {
    const created = await supervisor.createStructuredAgent({
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.sessionId
    expect(sessionService.getSession(id)?.launch).toMatchObject({
      model: 'gpt-5-codex',
      effort: 'high',
      safetyMode: 'auto'
    })

    // 1. Switch model on dormant session when listModels(false) is empty -> triggers listModels(true) and preserves 'high'!
    expect((await supervisor.setConfigOption(id, 'model', 'gpt-5-codex')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch?.effort).toBe('high')

    // Switch to another model that also supports 'high' -> listModels(false) returns [] -> listModels(true) confirms compatibility!
    await supervisor.setConfigOption(id, 'thought_level', 'low')
    listModelsCalls.length = 0
    expect((await supervisor.setConfigOption(id, 'model', 'gpt-5-nano')).ok).toBe(true)
    expect(listModelsCalls).toEqual([false, true])
    expect(sessionService.getSession(id)?.launch).toMatchObject({
      model: 'gpt-5-nano',
      effort: 'low'
    })

    // Switching to gpt-5-nano when effort was 'high' clears incompatible effort after listModels(true) check
    await supervisor.setConfigOption(id, 'model', 'gpt-5-codex')
    await supervisor.setConfigOption(id, 'thought_level', 'high')
    expect((await supervisor.setConfigOption(id, 'model', 'gpt-5-nano')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch).toEqual({
      model: 'gpt-5-nano',
      safetyMode: 'auto'
    })

    // 2. Switching Agent plugin on a blank firstTurn project session automatically applies target plugin's defaults!
    expect((await supervisor.setConfigOption(id, 'agent', 'claude')).ok).toBe(true)
    const switched = sessionService.getSession(id)
    expect(switched?.agentKind).toBe('claude')
    expect(switched?.launch).toEqual({
      model: 'claude-sonnet-4-6',
      effort: 'xhigh',
      nativeLaunchMode: 'claude-native'
    })

    // And switching text model on dormant Claude session preserves compatible effort via declared effortLevels
    expect((await supervisor.setConfigOption(id, 'model', 'claude-opus-4-6')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch).toMatchObject({
      model: 'claude-opus-4-6',
      effort: 'xhigh'
    })
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})
