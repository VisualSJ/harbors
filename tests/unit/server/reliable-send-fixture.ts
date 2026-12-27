import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, vi } from 'vitest'
import { CLIENT_CAPABILITIES, ok, type AgentEvent, type IAgentAdapter, type IAgentRegistry, type IPtyRuntime, type IStructuredAgentSession, type IWorkspaceService, type ServerEvent, type StructuredAgentSpawnOptions } from '@harbor/contracts'
import {
  createAgentSupervisor,
  createBotService,
  createEventBus,
  createSessionService,
  createSqliteStorage,
  createWorkerService
} from '@harbor/core'
import {
  createRpcDispatcher,
  type DispatcherConnection
} from '../../../server/rpc-dispatcher/index.js'

export function createPtyStub(): IPtyRuntime {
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

export function createHarness(options?: {
  readonly pauseSpawn?: boolean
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

  let releaseSpawn!: () => void
  const spawnGate = new Promise<void>(resolve => { releaseSpawn = resolve })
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
      if (options?.pauseSpawn) await spawnGate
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

  onTestFinished(releaseSpawn)
  return {
    releaseSpawn,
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
