import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  CLIENT_CAPABILITIES,
  FULL_DEVICE_CAPABILITIES,
  hostKey,
  ok,
  RPC_METHOD,
  type AgentEvent,
  type IAgentAdapter,
  type IAgentRegistry,
  type IPtyRuntime,
  type IStructuredAgentSession,
  type IWorkspaceService,
  type ServerEvent,
  type SessionQueueSnapshot,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import {
  createAgentSupervisor,
  createBotService,
  createEventBus,
  createSessionService,
  createSqliteStorage,
  createWorkerService
} from '@harbor/core'
import { createClaudeAdapter } from '../../../agent-adapters/claude-adapter/index.js'
import { openNodeWorkbench } from '../../../server/bootstrap/internal/node-workbench.js'
import { createWorkerNotifications } from '../../../server/bootstrap/internal/worker-notifications.js'
import { createNodes } from '../../../server/nodes/index.js'
import * as peer from '../../../server/nodes/internal/peer-e2ee.js'
import {
  createInlineProcessHost,
  createProcessManager
} from '../../../server/process-host/index.js'
import {
  createRpcDispatcher,
  type DispatcherConnection
} from '../../../server/rpc-dispatcher/index.js'

function createPtyStub(): IPtyRuntime {
  return {
    create: vi.fn(),
    write: vi.fn(),
    fencedWrite: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    attach: vi.fn(),
    isLive: () => false,
    listSessionIds: () => [],
    onData: () => () => {},
    onExit: () => () => {},
    dispose: vi.fn()
  } as unknown as IPtyRuntime
}

function createHarness(options?: {
  readonly spawnDelayMs?: number
  readonly manualTurnFinish?: boolean
  readonly failFirstSend?: boolean
  readonly idleHibernateMs?: number
}) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-instant-send-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const storage = createSqliteStorage(join(dir, 'state.db'))
  onTestFinished(() => storage.close())
  const queues = storage.queues
  const attachments = storage.attachments
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  onTestFinished(() => sessionService.dispose())

  let spawnCount = 0
  let failNextSend = Boolean(options?.failFirstSend)
  const emitBySession = new Map<string, (ev: AgentEvent) => void>()
  const delivered: Array<{
    readonly sessionId: string
    readonly content: string
    readonly clientMessageId?: string
  }> = []
  const pendingTurns: Array<{
    readonly sessionId: string
    readonly turnId: string
    readonly finish: (outcome?: 'completed' | 'failed') => void
    readonly requestApproval: (requestId: string) => void
    readonly resolveApproval: (requestId: string) => void
  }> = []

  const adapter: IAgentAdapter = {
    kind: 'codex',
    supportsStructured: true,
    manifest: {
      kind: 'codex',
      displayName: 'Codex',
      description: 'Codex test adapter',
      defaultCommand: 'codex',
      supportsStructured: true,
      supportsPty: false,
      supportsResume: true,
      source: 'builtin'
    },
    spawnStructured: async (opts: StructuredAgentSpawnOptions) => {
      spawnCount += 1
      if (options?.spawnDelayMs) {
        await new Promise((r) => setTimeout(r, options.spawnDelayMs))
      }
      const listeners = new Set<(event: AgentEvent) => void>()
      const emit = (ev: AgentEvent) => {
        for (const l of listeners) l(ev)
      }
      emitBySession.set(opts.sessionId, emit)
      let turnCounter = 0
      const live: IStructuredAgentSession = {
        sessionId: opts.sessionId,
        agentKind: 'codex',
        onEvent(listener) {
          listeners.add(listener)
          listener({
            type: 'agent.session_bound',
            externalSessionId: opts.resumeExternalSessionId ?? `ext_${opts.sessionId}`,
            resumable: true
          })
          return () => listeners.delete(listener)
        },
        async sendTurn(content, turnOpts) {
          if (turnOpts?.interrupt && !content.trim()) {
            return ok(undefined)
          }
          if (failNextSend) {
            failNextSend = false
            const failedTurnId = `turn-fail-${++turnCounter}`
            emit({
              type: 'turn.started',
              turnId: failedTurnId,
              userPrompt: content,
              ...(turnOpts?.clientMessageId ? { clientMessageId: turnOpts.clientMessageId } : {})
            })
            emit({
              type: 'turn.finished',
              turnId: failedTurnId,
              outcome: 'failed',
              errorMessage: 'Child stdin closed'
            })
            return {
              ok: false,
              error: { code: 'CONFLICT', message: 'Child stdin is closed', retryable: false }
            }
          }
          const turnId = `turn-${++turnCounter}`
          delivered.push({
            sessionId: opts.sessionId,
            content,
            ...(turnOpts?.clientMessageId ? { clientMessageId: turnOpts.clientMessageId } : {})
          })
          emit({
            type: 'turn.started',
            turnId,
            userPrompt: content,
            ...(turnOpts?.clientMessageId ? { clientMessageId: turnOpts.clientMessageId } : {})
          })
          emit({ type: 'session.status', status: 'running' })
          const finish = (outcome: 'completed' | 'failed' = 'completed') => {
            emit({
              type: 'message.delta',
              turnId,
              messageId: `msg-${turnId}`,
              role: 'assistant',
              delta: `reply:${content}`
            })
            emit({ type: 'turn.finished', turnId, outcome })
            emit({ type: 'session.status', status: outcome === 'failed' ? 'error' : 'idle' })
          }
          const requestApproval = (requestId: string) => {
            emit({
              type: 'approval.requested',
              turnId,
              requestId,
              action: 'Bash',
              title: 'Approve command',
              detail: { cmd: 'echo test' }
            })
            emit({ type: 'session.status', status: 'waiting_approval' })
          }
          const resolveApproval = (requestId: string) => {
            emit({
              type: 'approval.resolved',
              requestId,
              decision: 'allow',
              resolvedBy: 'user'
            })
            emit({ type: 'session.status', status: 'running' })
          }
          if (options?.manualTurnFinish) {
            pendingTurns.push({
              sessionId: opts.sessionId,
              turnId,
              finish,
              requestApproval,
              resolveApproval
            })
          } else {
            finish('completed')
          }
          return ok(undefined)
        },
        async resolveApproval() {
          return ok(undefined)
        },
        async stop() {
          return ok(undefined)
        }
      }
      return ok(live)
    }
  }

  const agentRegistry: IAgentRegistry = {
    register: () => {},
    unregister: () => false,
    getAdapter: (k) => (k === 'codex' ? adapter : undefined),
    listKinds: () => ['codex'],
    listManifests: () => [adapter.manifest],
    catalog: async () => [
      { ...adapter.manifest, resolvedBinaryPath: '/bin/codex', installed: true }
    ],
    detector: {} as IAgentRegistry['detector'],
    hookBridge: {} as IAgentRegistry['hookBridge']
  }

  const supervisor = createAgentSupervisor({
    storage,
    eventBus,
    sessionService,
    ptyRuntime,
    agentRegistry,
    defaults: storage.defaults,
    attachmentDir: (sid) => attachments.directory(sid, true, 'chat-inputs'),
    idleHibernateMs: options?.idleHibernateMs ?? 60_000,
    hasQueuedWork: (sid) => {
      const q = queues.get(sid)
      return Boolean(q.sending || q.items.length > 0)
    }
  })
  onTestFinished(() => supervisor.dispose())

  sessionService.registerRuntime({
    kind: 'structured',
    isLive: (id) => supervisor.hasLiveSession(id),
    supportsResume: (k) => supervisor.supportsResume(k),
    supportsInterrupt: (k) => supervisor.supportsInterrupt(k),
    supportsConfigure: (id, k) => supervisor.supportsConfigure(id, k),
    hibernate: (id) => supervisor.hibernate(id),
    stop: (id) => supervisor.stop(id)
  })

  const botService = createBotService({
    storage,
    eventBus,
    sessionService,
    botsRootDir: join(dir, 'bots')
  })
  const workers = createWorkerService(join(dir, 'state.db'), eventBus)
  onTestFinished(() => workers.close())

  const workspaceService = {
    get: (id: string) =>
      id === 'ws-1'
        ? {
            workspaceId: 'ws-1',
            name: 'demo',
            path: dir,
            repoPath: dir,
            branch: 'main',
            isMainWorktree: true,
            createdAtMs: 1
          }
        : undefined
  } as unknown as IWorkspaceService

  const dispatcher = createRpcDispatcher({
    eventBus,
    ptyRuntime,
    sessionService,
    agentSupervisor: supervisor,
    botService,
    workers,
    workspaceService,
    defaults: storage.defaults,
    attachments,
    queues,
    queueTurn: (id) => {
      const started = storage.latestAgentEvent(id, 'turn.started')
      const finished = started
        ? storage.latestAgentEvent(id, 'turn.finished', Infinity)
        : undefined
      return {
        seq: started?.seq ?? 0,
        outcome:
          finished && started && finished.seq > started.seq && finished.event.type === 'turn.finished'
            ? finished.event.outcome
            : ''
      }
    },
    modelOptions: async () => [],
    getMetadata: () => ({
      pid: 1,
      bootId: 'boot-1',
      protocolVersion: 1,
      socketPath: join(dir, 'd.sock'),
      wsUrl: 'ws://127.0.0.1:0/ws',
      startedAtMs: 1
    }),
    onShutdown: () => {}
  })
  onTestFinished(() => dispatcher.dispose())

  const receivedEvents: ServerEvent[] = []
  const ui: DispatcherConnection = {
    id: 'ui-1',
    clientKind: 'frontend',
    transport: 'ws',
    capabilities: CLIENT_CAPABILITIES,
    sendFrame: () => true,
    sendEvent: (ev) => {
      receivedEvents.push(ev)
      return true
    },
    sendPtyData: () => true,
    close: () => {}
  }
  dispatcher.handler.onConnect(ui)

  let reqId = 0
  const rpc = async <T = unknown>(method: string, params: Record<string, unknown>) => {
    const id = `req-${++reqId}`
    const reply = await dispatcher.handler.onRpcRequest(ui, { id, method, params })
    return reply as { id: string; result?: T; error?: { code: string; message: string } }
  }

  return {
    dir,
    storage,
    queues,
    attachments,
    eventBus,
    sessionService,
    supervisor,
    dispatcher,
    ui,
    rpc,
    receivedEvents,
    delivered,
    pendingTurns,
    emitAdapterEvent: (sid: string, ev: AgentEvent) => emitBySession.get(sid)?.(ev),
    getSpawnCount: () => spawnCount
  }
}

describe('Instant persistent enqueue, serial dormant wakeup, idempotency & process/queue reliability', () => {
  it('enqueues rapid-fire messages into SQLite in milliseconds during dormant cold-start wakeup and drains them strictly serially in FIFO order without CONFLICT', async () => {
    const h = createHarness({ spawnDelayMs: 90, manualTurnFinish: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const sid = created.value.sessionId
    expect(h.sessionService.getSession(sid)?.status).toBe('dormant')

    // Rapidly fire 3 messages with enqueue: true while cold-start spawn (90ms) is still running
    const t0 = performance.now()
    const [r1, r2, r3] = await Promise.all([
      h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
        sessionId: sid,
        content: 'msg-1',
        enqueue: true,
        clientMessageId: 'cm-1'
      }),
      h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
        sessionId: sid,
        content: 'msg-2',
        enqueue: true,
        clientMessageId: 'cm-2'
      }),
      h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
        sessionId: sid,
        content: 'msg-3',
        enqueue: true,
        clientMessageId: 'cm-3'
      })
    ])
    const elapsedMs = performance.now() - t0

    // All 3 RPCs return persistent queue ACKs immediately BEFORE the 90ms spawn finishes!
    expect(r1.error).toBeUndefined()
    expect(r2.error).toBeUndefined()
    expect(r3.error).toBeUndefined()
    expect(elapsedMs).toBeLessThan(70)
    expect(h.queues.get(sid).items.map((it) => it.content)).toEqual(['msg-1', 'msg-2', 'msg-3'])

    // Wait for cold-start wakeup to complete and deliver ONLY msg-1 first
    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(1)
    })
    expect(h.getSpawnCount()).toBe(1)
    expect(h.delivered.map((d) => d.content)).toEqual(['msg-1'])
    expect(h.delivered[0]?.clientMessageId).toBe('cm-1')

    // Finish turn 1 -> event-driven drain immediately delivers msg-2
    h.pendingTurns[0]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(2)
    })
    expect(h.delivered.map((d) => d.content)).toEqual(['msg-1', 'msg-2'])
    expect(h.delivered[1]?.clientMessageId).toBe('cm-2')

    // Finish turn 2 -> event-driven drain immediately delivers msg-3
    h.pendingTurns[1]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(3)
    })
    expect(h.delivered.map((d) => d.content)).toEqual(['msg-1', 'msg-2', 'msg-3'])
    expect(h.delivered[2]?.clientMessageId).toBe('cm-3')

    h.pendingTurns[2]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })
    expect(h.getSpawnCount()).toBe(1)

    // Real-time queue.updated events were broadcast over WS
    const queueEvents = h.receivedEvents.filter((ev) => ev.kind === 'queue')
    expect(queueEvents.length).toBeGreaterThanOrEqual(4)
  })

  it('deduplicates repeated clientMessageId both while queued and after delivery', async () => {
    const h = createHarness({ manualTurnFinish: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    // First send + duplicate retry while turn 1 is still running / queued
    const first = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'once only',
      enqueue: true,
      clientMessageId: 'idem-key-1'
    })
    const dupWhileActive = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'once only',
      enqueue: true,
      clientMessageId: 'idem-key-1'
    })
    expect(first.error).toBeUndefined()
    expect(dupWhileActive.error).toBeUndefined()

    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(1)
    })
    h.pendingTurns[0]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })

    // Duplicate retry AFTER turn 1 has already been delivered and shifted out of session_queues
    const dupAfterDelivered = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'once only',
      enqueue: true,
      clientMessageId: 'idem-key-1'
    })
    const dupViaQueueAdd = await h.rpc(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'add',
      version: h.queues.get(sid).version,
      content: 'once only',
      clientMessageId: 'idem-key-1'
    })
    expect(dupAfterDelivered.error).toBeUndefined()
    expect(dupViaQueueAdd.error).toBeUndefined()
    expect(h.delivered).toHaveLength(1)
    expect(h.queues.get(sid).items).toHaveLength(0)
  })

  it('detects closed/unwritable stdin in process-manager, closes turn.started with turn.finished(failed) in ClaudeAdapter, and retains the failed head item in session_queues for retry', async () => {
    // 1. Real createProcessManager + ClaudeAdapter pipe stdin failure detection
    const pmDir = mkdtempSync(join(tmpdir(), 'hb-pm-stdin-'))
    const pm = createProcessManager()
    const inlineHost = createInlineProcessHost()
    onTestFinished(async () => {
      await inlineHost.dispose()
      await pm.dispose()
      rmSync(pmDir, { recursive: true, force: true })
    })

    const claude = createClaudeAdapter()
    const spawned = await claude.spawnStructured({
      sessionId: 'sess-claude-dead-stdin',
      workspaceId: 'ws-1',
      cwd: pmDir,
      processHost: inlineHost,
      commandOverride: process.execPath,
      // Child stays alive while we close its hosted stdin so claude-adapter is still live when proc.write fails!
      argsOverride: [
        '-e',
        'process.stdout.write(JSON.stringify({type:"system",subtype:"init",session_id:"c1"})+"\\n"); setTimeout(()=>process.exit(0), 1000);'
      ]
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return

    const claudeEvents: AgentEvent[] = []
    spawned.value.onEvent((ev: AgentEvent) => claudeEvents.push(ev))
    const attached = await inlineHost.attach('sess-claude-dead-stdin')
    expect(attached.ok).toBe(true)
    if (attached.ok) {
      await attached.value.endStdin?.()
      await attached.value.detach()
    }
    await new Promise((r) => setTimeout(r, 20))
    const writeRes = await spawned.value.sendTurn('Will fail write', {
      clientMessageId: 'cm-stdin-fail'
    })
    expect(writeRes.ok).toBe(false)
    // Closed stdin detected: turn.started MUST be closed by turn.finished(failed)!
    const started = claudeEvents.find((e) => e.type === 'turn.started')
    const finished = claudeEvents.find((e) => e.type === 'turn.finished')
    expect(started).toMatchObject({
      type: 'turn.started',
      userPrompt: 'Will fail write',
      clientMessageId: 'cm-stdin-fail'
    })
    expect(finished).toMatchObject({
      type: 'turn.finished',
      outcome: 'failed'
    })
    await spawned.value.stop()

    // Direct process-manager verification: writing after child exit returns err(CONFLICT), never ok!
    const exitedProc = await pm.spawn({
      sessionId: 'sess-pm-exited',
      kind: 'pipe',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: pmDir
    })
    expect(exitedProc.ok).toBe(true)
    await vi.waitFor(() => {
      expect(pm.write('sess-pm-exited', 'late line\n').ok).toBe(false)
    })
    expect(pm.write('sess-pm-exited', 'late line\n')).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT' }
    })

    // 2. Queue head retention when adapter sendTurn fails: message is NEVER silently shifted/dropped!
    const h = createHarness({ failFirstSend: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'precious message must not be lost',
      enqueue: true,
      clientMessageId: 'cm-precious'
    })

    await vi.waitFor(() => {
      expect(h.queues.get(sid).paused).toBe('failed')
    })
    const pausedQueue = h.queues.get(sid)
    expect(pausedQueue.items).toHaveLength(1)
    expect(pausedQueue.items[0]?.content).toBe('precious message must not be lost')

    // Resuming the queue retries and delivers the retained head item cleanly!
    const resumeReply = await h.rpc<SessionQueueSnapshot>(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'resume',
      version: pausedQueue.version
    })
    expect(resumeReply.error).toBeUndefined()
    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })
    expect(h.delivered.map((d) => d.content)).toEqual(['precious message must not be lost'])
  })

  it('breaks out of paused: "unknown" on resume when an unclosed historical turn exists, without suppressing future failures', async () => {
    const h = createHarness()
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    // Persist an unclosed historical turn.started (seq = 1, no turn.finished) simulating pre-crash state
    h.storage.appendAgentEvent({
      sessionId: sid,
      workspaceId: 'ws-1',
      seq: 1,
      timestampMs: Date.now(),
      event: { type: 'turn.started', turnId: 'unclosed-crash-turn', userPrompt: 'old' }
    })
    h.queues.put(sid, {
      version: 1,
      paused: 'unknown',
      items: [{ id: 'q-stuck', content: 'recover after crash', attachments: [] }]
    })

    const resumeRes = await h.rpc<SessionQueueSnapshot>(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'resume',
      version: h.queues.get(sid).version
    })
    expect(resumeRes.error).toBeUndefined()

    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })
    expect(h.queues.get(sid).paused).toBeUndefined()
    expect(h.delivered.map((d) => d.content)).toEqual(['recover after crash'])
  })

  it('supports waiting_approval enqueue + auto-drain, process-less error+resumable wakeup, >32KB long prompts, and friendly expired-attachment errors', async () => {
    const h = createHarness({ manualTurnFinish: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    // Start turn 1 and transition to waiting_approval
    await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'turn-1',
      enqueue: true
    })
    await vi.waitFor(() => expect(h.pendingTurns).toHaveLength(1))
    h.pendingTurns[0]!.requestApproval('apr-1')
    await vi.waitFor(() => {
      expect(h.sessionService.getSession(sid)?.status).toBe('waiting_approval')
    })

    // 1. Enqueue >32KB (120 KiB) long prompt while session is waiting_approval
    const longPrompt = 'L'.repeat(120 * 1024)
    const addLong = await h.rpc<SessionQueueSnapshot>(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'add',
      version: h.queues.get(sid).version,
      content: longPrompt
    })
    expect(addLong.error).toBeUndefined()
    expect(h.queues.get(sid).items).toHaveLength(1)

    // Still not delivered while approval is pending
    expect(h.delivered).toHaveLength(1)

    // Resolve approval & finish turn 1 -> auto-drains the 120 KiB queued prompt!
    h.pendingTurns[0]!.resolveApproval('apr-1')
    h.pendingTurns[0]!.finish('completed')
    await vi.waitFor(() => expect(h.pendingTurns).toHaveLength(2))
    expect(h.delivered[1]?.content.length).toBe(120 * 1024)
    h.pendingTurns[1]!.finish('completed')
    await vi.waitFor(() => expect(h.queues.get(sid).items).toHaveLength(0))

    // 2. Expired / missing attachment returns friendly error message
    const expiredRes = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'with expired file',
      attachments: [{ id: 'missing-expired-att-id' }],
      enqueue: true
    })
    expect(expiredRes.error?.code).toBe('CONFLICT')
    expect(expiredRes.error?.message).toContain('附件已过期或不存在')

    // 3. Process-less error + resumable === true session wakes up cleanly on fresh send!
    await h.supervisor.hibernate(sid)
    h.sessionService.updateAgentState(sid, { status: 'error' })
    const errSession = h.sessionService.getSession(sid)!
    expect(errSession.status).toBe('error')
    expect(errSession.resumable).toBe(true)
    expect(errSession.capabilities).toContain('send')
    expect(h.supervisor.hasLiveSession(sid)).toBe(false)

    const wakeFromError = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'wake from resumable error',
      enqueue: true
    })
    expect(wakeFromError.error).toBeUndefined()
    await vi.waitFor(() => expect(h.pendingTurns).toHaveLength(3))
    expect(h.delivered[2]?.content).toBe('wake from resumable error')
    h.pendingTurns[2]!.finish('completed')
  })

  it('skips idle auto-hibernation while queue has pending items and defers worker-notifications while user queue is active', async () => {
    const h = createHarness({ idleHibernateMs: 30 })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      initialPrompt: 'boot'
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId
    expect(h.supervisor.hasLiveSession(sid)).toBe(true)

    // Put a paused item in the queue so hasQueuedWork(sid) === true, then trigger another turn so idle timer runs with queued work present
    h.queues.put(sid, {
      version: 2,
      paused: 'stopped',
      items: [{ id: 'q-keep-warm', content: 'queued work', attachments: [] }]
    })
    await h.supervisor.sendTurn(sid, 'refresh idle timer')

    // Wait longer than idleHibernateMs (30ms) -> session MUST remain live because hasQueuedWork is true!
    await new Promise((r) => setTimeout(r, 80))
    expect(h.supervisor.hasLiveSession(sid)).toBe(true)

    // Worker notifications defer delivery when parent queue has sending or queued items
    const workerEvents: Array<{ sessionId: string; seq: number; event: AgentEvent }> = []
    const parentSend = vi.fn(async () => ok(undefined))
    const notifications = createWorkerNotifications({
      path: join(h.dir, 'notify.db'),
      eventBus: h.eventBus,
      paused: (parentId) => {
        const q = h.queues.get(parentId)
        return Boolean(q.paused || q.sending || q.items.length > 0)
      },
      session: (id) =>
        id === sid
          ? {
              ...h.sessionService.getSession(sid)!,
              botId: 'bot-owner',
              status: 'idle'
            }
          : ({
              sessionId: id,
              workspaceId: 'ws-1',
              status: 'idle',
              management: 'active',
              agentMode: 'structured',
              createdBySessionId: sid,
              createdByBotId: 'bot-owner'
            } as ReturnType<typeof h.sessionService.getSession>),
      send: parentSend,
      storage: {
        latestAgentEvent: (id, type, through = Infinity) => {
          const found = workerEvents.findLast(
            (e) => e.sessionId === id && (!type || e.event.type === type) && e.seq <= through
          )
          return found
            ? {
                ...found,
                workspaceId: 'ws-1',
                timestampMs: Date.now()
              }
            : undefined
        }
      }
    })
    onTestFinished(() => notifications.close())

    // Parent has unpaused queued user item (paused: undefined, items.length === 1)
    h.queues.put(sid, {
      version: 3,
      items: [{ id: 'q-user-first', content: 'user message first', attachments: [] }]
    })

    notifications.watch('worker-1', sid, 0)
    workerEvents.push(
      {
        sessionId: 'worker-1',
        seq: 1,
        event: { type: 'turn.started', turnId: 'wt-1', userPrompt: 'job' }
      },
      {
        sessionId: 'worker-1',
        seq: 2,
        event: { type: 'turn.finished', turnId: 'wt-1', outcome: 'completed' }
      }
    )
    h.eventBus.publish({
      kind: 'agent',
      payload: {
        sessionId: 'worker-1',
        workspaceId: 'ws-1',
        seq: 2,
        timestampMs: Date.now(),
        event: { type: 'turn.finished', turnId: 'wt-1', outcome: 'completed' }
      }
    })
    notifications.tick()
    await new Promise((r) => setTimeout(r, 20))
    // Must NOT cut ahead of user's queued message!
    expect(parentSend).not.toHaveBeenCalled()

    // Once user's queue drains empty, worker notification delivers cleanly
    h.queues.put(sid, { version: 4, items: [] })
    notifications.tick()
    await vi.waitFor(() => {
      expect(parentSend).toHaveBeenCalledTimes(1)
    })
  })

  it('forwards real-time session and queue events over node-workbench and qualifies @<peerNodeId>/ IDs in nodes.ts', async () => {
    const h = createHarness()
    const peerEvents: unknown[] = []
    const peerNodeId = 'c'.repeat(64)

    const wb = openNodeWorkbench(
      h.dispatcher.handler,
      peerNodeId,
      (ev) => peerEvents.push(ev),
      h.attachments,
      false,
      {
        fullTrust: true,
        peerGrant: { grant: 'write', workbench: true },
        delegatedCapabilities: FULL_DEVICE_CAPABILITIES
      }
    )
    onTestFinished(() => wb.close())

    // Trigger a session creation and queue update on target node -> both session and queue events reach peer stream!
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    await h.rpc(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'add',
      version: 0,
      content: 'cross-host queued'
    })

    expect(peerEvents.some((e) => (e as ServerEvent).kind === 'session')).toBe(true)
    expect(peerEvents.some((e) => (e as ServerEvent).kind === 'queue')).toBe(true)

    // Verify nodes.ts stream packet qualification prefixes @<peerNodeId>/ on both session and queue events
    const nodesDir = mkdtempSync(join(tmpdir(), 'hb-nodes-qualify-'))
    const managerSpy = vi.spyOn(peer, 'createPeerHandshakeManager')
    const nodes = createNodes({
      dataDir: nodesDir,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      changed: () => {},
      execute: async () => ({}),
      openWorkbench: () => ({ call: async () => ({ result: {} }), close: () => {} })
    })
    try {
      await nodes.restore()
      await nodes.manageHub({ action: 'setLan', enabled: true })
      const callbacks = managerSpy.mock.calls[0]![0]
      const peerKey = 'd'.repeat(64)
      callbacks.onAutoPairWithInvite(peerNodeId, peerKey, 'peer', true)
      const route: peer.PeerRouteLink = {
        hubId: 'lan',
        channelId: 'ch-1',
        peerNodeId,
        peerPublicKey: peerKey,
        grant: 'write',
        workbench: true,
        supportsControl: true,
        pairingVersion: 3,
        taskRead: true,
        taskWrite: true,
        taskExecute: true,
        syncTasks: false,
        delegatedCapCeiling: FULL_DEVICE_CAPABILITIES,
        isReady: () => true,
        sendPermissions: () => true,
        sendStream: () => true,
        sendRelease: () => true,
        call: async () => ({ result: {} }),
        close() {
          callbacks.onRouteClosed(this)
        }
      }
      callbacks.onRouteEstablished(route)

      const forwarded: ServerEvent[] = []
      const browserConn = {
        id: 'browser-1',
        deviceId: 'dev-1',
        multiHost: true,
        sendEvent: (ev: ServerEvent) => {
          forwarded.push(ev)
          return true
        },
        sendPtyData: () => true
      }
      await nodes.request(
        'node.call',
        {
          nodeId: peerNodeId,
          input: { op: 'workbench', method: 'session.list', params: {}, channel: 'browser-1' }
        },
        browserConn
      )

      callbacks.onStreamPacket(peerNodeId, 'browser-1', {
        kind: 'queue',
        payload: {
          type: 'queue.updated',
          sessionId: 's-remote',
          queue: { version: 2, turn: 1, items: [{ id: 'i1', content: 'hi' }] }
        }
      })
      callbacks.onStreamPacket(peerNodeId, 'browser-1', {
        kind: 'session',
        payload: {
          type: 'session.updated',
          session: {
            sessionId: 's-remote',
            workspaceId: 'ws-remote',
            botId: 'bot-remote',
            sideOfSessionId: 's-parent',
            cwd: '/repo',
            title: 'Remote',
            agentMode: 'structured',
            status: 'running',
            cols: 80,
            rows: 24,
            createdAtMs: 1,
            updatedAtMs: 2
          }
        }
      })

      expect(forwarded).toHaveLength(2)
      expect(forwarded[0]).toEqual({
        kind: 'queue',
        payload: {
          type: 'queue.updated',
          sessionId: hostKey(peerNodeId, 's-remote'),
          queue: { version: 2, turn: 1, items: [{ id: 'i1', content: 'hi' }] }
        }
      })
      expect(forwarded[1]).toMatchObject({
        kind: 'session',
        payload: {
          type: 'session.updated',
          session: {
            sessionId: hostKey(peerNodeId, 's-remote'),
            workspaceId: hostKey(peerNodeId, 'ws-remote'),
            botId: hostKey(peerNodeId, 'bot-remote'),
            sideOfSessionId: hostKey(peerNodeId, 's-parent')
          }
        }
      })
    } finally {
      await nodes.close()
      managerSpy.mockRestore()
      rmSync(nodesDir, { recursive: true, force: true })
    }
  })

  it('allows single-host remote E2EE connections (clientKind: "remote", multiHost: undefined) to enqueue turns and manage agent.queue', async () => {
    const h = createHarness({ spawnDelayMs: 60, manualTurnFinish: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    const mobileEvents: ServerEvent[] = []
    const mobileRemoteConn: DispatcherConnection = {
      id: 'mobile-e2ee-1',
      clientKind: 'remote',
      transport: 'ws',
      fullTrust: true,
      deviceCapabilities: { ...FULL_DEVICE_CAPABILITIES, multiHost: false },
      capabilities: CLIENT_CAPABILITIES,
      sendFrame: () => true,
      sendEvent: (ev) => {
        mobileEvents.push(ev)
        return true
      },
      sendPtyData: () => true,
      close: () => {}
    }
    h.dispatcher.handler.onConnect(mobileRemoteConn)
    onTestFinished(() => h.dispatcher.handler.onDisconnect(mobileRemoteConn))

    const sendReply = (await h.dispatcher.handler.onRpcRequest(mobileRemoteConn, {
      id: 'm-1',
      method: RPC_METHOD.AGENT_SEND_TURN,
      params: {
        sessionId: sid,
        content: 'mobile turn 1',
        enqueue: true,
        clientMessageId: 'cm-mobile-1'
      }
    })) as { result?: { accepted?: boolean; queued?: boolean }; error?: { message: string } }
    expect(sendReply.error).toBeUndefined()
    expect(sendReply.result?.queued).toBe(true)

    const queueReply = (await h.dispatcher.handler.onRpcRequest(mobileRemoteConn, {
      id: 'm-2',
      method: RPC_METHOD.AGENT_QUEUE,
      params: {
        sessionId: sid,
        action: 'add',
        version: h.queues.get(sid).version,
        content: 'mobile turn 2',
        clientMessageId: 'cm-mobile-2'
      }
    })) as { result?: SessionQueueSnapshot; error?: { message: string } }
    expect(queueReply.error).toBeUndefined()
    expect(queueReply.result?.items.map((it) => it.content)).toContain('mobile turn 2')

    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(1)
    })
    h.pendingTurns[0]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(2)
    })
    h.pendingTurns[1]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })
    expect(h.delivered.map((d) => d.content)).toEqual(['mobile turn 1', 'mobile turn 2'])

    // Verify event-bridge sanitizes malformed adapter attachments before SQLite commit so readAgentHistory never produces gaps
    h.emitAdapterEvent(sid, {
      type: 'turn.started',
      turnId: 't-corrupt-bridge',
      userPrompt: '',
      attachments: [{} as never]
    })
    const historyPage = h.storage.readAgentHistory(sid, { maxBytes: 2 * 1024 * 1024 })
    expect(historyPage.gaps).toEqual([])
    const bridgedTurn = historyPage.events.find(
      (e) => e.event.type === 'turn.started' && e.event.turnId.endsWith('t-corrupt-bridge')
    )
    expect(bridgedTurn?.event).toMatchObject({
      type: 'turn.started',
      userPrompt: '[附件]'
    })
    expect(bridgedTurn && 'attachments' in bridgedTurn.event).toBe(false)
  })
})
