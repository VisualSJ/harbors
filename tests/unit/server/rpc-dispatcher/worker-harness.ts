import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, vi } from 'vitest'
import {
  ok,
  type AgentConfigOption,
  type AgentEvent,
  type AgentModelOptions,
  type IAgentAdapter,
  type IAgentRegistry,
  type IPtyRuntime,
  type IStructuredAgentSession,
  type IWorkspaceService,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import {
  createAgentSupervisor,
  createBotService,
  createEventBus,
  createSessionService,
  createSqliteStorage,
  createWorkerService,
  type WorkerService
} from '@harbor/core'
import { createRpcDispatcher, type DispatcherConnection, type RpcDispatcherDeps } from '../../../../server/rpc-dispatcher/index.js'

function createConn(id: string, kind: 'frontend' | 'cli' = 'frontend'): DispatcherConnection {
  return {
    id,
    clientKind: kind,
    transport: kind === 'cli' ? 'unix' : 'ws',
    capabilities: [],
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close: () => {}
  }
}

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

interface SpawnCall {
  readonly kind: string
  readonly sessionId: string
  readonly model?: string
  readonly speed?: string
  readonly effort?: string
  readonly safetyMode?: string
  readonly nativeLaunchMode?: string
  readonly resumeExternalSessionId?: string
}

function makeAdapter(
  kind: string,
  spawns: SpawnCall[],
  turns: { sessionId: string; content: string }[],
  supportedModes: readonly string[] = ['plan', 'default', 'accept-edits', 'auto', 'bypass']
): { adapter: IAgentAdapter; configCalls: { sessionId: string; id: string; value: string }[] } {
  const configCalls: { sessionId: string; id: string; value: string }[] = []
  const adapter: IAgentAdapter = {
    kind,
    speedLevels: ['standard', 'fast'],
    supportsStructured: true,
    ...(kind === 'claude' ? { effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const } : {}),
    nativeLaunchModes: kind === 'claude' ? [{ value: 'native-special', name: 'Special' }] : [],
    manifest: {
      kind,
      displayName: kind,
      description: kind,
      defaultCommand: kind,
      supportsStructured: true,
      supportsPty: false,
      supportsResume: true,
      ...(kind === 'claude' ? { effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const } : {}),
      source: 'builtin'
    },
    spawnStructured: async (opts: StructuredAgentSpawnOptions) => {
      spawns.push({
        kind,
        sessionId: opts.sessionId,
        model: opts.model,
        speed: opts.speed,
        effort: opts.effort,
        safetyMode: opts.safetyMode,
        nativeLaunchMode: opts.nativeLaunchMode,
        resumeExternalSessionId: opts.resumeExternalSessionId
      })
      const listeners = new Set<(event: AgentEvent) => void>()
      const emit = (event: AgentEvent) => {
        for (const l of listeners) l(event)
      }
      const state: Record<string, string> = {
        model: opts.model ?? 'cli-default',
        thought_level: opts.effort ?? 'cli-default',
        mode: opts.nativeLaunchMode ?? opts.safetyMode ?? 'default'
      }
      const currentOptions = (): AgentConfigOption[] => [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: state.model!,
          options: [
            { value: 'cli-default', name: 'Default' },
            { value: 'sonnet', name: 'Sonnet' },
            { value: 'opus', name: 'Opus' },
            { value: 'haiku', name: 'Haiku' },
            { value: 'gpt-5-codex', name: 'GPT-5 Codex' }
          ]
        },
        {
          id: 'thought_level',
          name: 'Effort',
          type: 'select',
          currentValue: state.thought_level!,
          options: [
            { value: 'cli-default', name: 'Default' },
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Extra High' }
          ]
        },
        {
          id: 'mode',
          name: 'Mode',
          type: 'select',
          currentValue: state.mode!,
          options: [...supportedModes, ...(kind === 'claude' ? ['native-special', 'runtime-only'] : [])].map((m) => ({ value: m, name: m }))
        }
      ]
      const live: IStructuredAgentSession = {
        sessionId: opts.sessionId,
        agentKind: kind,
        onEvent(listener: (event: AgentEvent) => void) {
          listeners.add(listener)
          listener({
            type: 'agent.session_bound',
            externalSessionId: `ext_${opts.sessionId}`,
            resumable: true
          })
          listener({ type: 'config.updated', options: currentOptions() })
          return () => listeners.delete(listener)
        },
        async sendTurn(content: string) {
          turns.push({ sessionId: opts.sessionId, content })
          emit({ type: 'turn.started', turnId: 't1', userPrompt: content })
          emit({ type: 'message.delta', turnId: 't1', messageId: 'm1', role: 'assistant', delta: 'ok' })
          emit({ type: 'turn.finished', turnId: 't1', outcome: 'completed' })
          emit({ type: 'session.status', status: 'idle' })
          return ok(undefined)
        },
        async resolveApproval() {
          return ok(undefined)
        },
        async setConfigOption(id: string, value: string) {
          configCalls.push({ sessionId: opts.sessionId, id, value })
          state[id] = value
          const updated = currentOptions()
          emit({ type: 'config.updated', options: updated })
          return ok(updated)
        },
        async stop() {
          return ok(undefined)
        }
      }
      return ok(live)
    }
  }
  return { adapter, configCalls }
}

interface BusinessServices {
  workers: WorkerService
  eventBus: ReturnType<typeof createEventBus>
}

export function createWorkerHarness(tasks?: RpcDispatcherDeps['tasks']) {
  // Vitest unwinds these hooks in reverse order, including on partial setup failure.
  const dir = mkdtempSync(join(tmpdir(), 'hb-worker-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const storage = createSqliteStorage(join(dir, 'state.db'))
  onTestFinished(() => storage.close())
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

  onTestFinished(() => sessionService.dispose())
  const turns: { sessionId: string; content: string }[] = []
  const spawns: SpawnCall[] = []
  const claude = makeAdapter('claude', spawns, turns)
  const codex = makeAdapter('codex', spawns, turns)
  const limited = makeAdapter('limited', spawns, turns, ['plan', 'default'])
  const adapters = new Map<string, IAgentAdapter>([
    ['claude', claude.adapter],
    ['codex', codex.adapter],
    ['limited', limited.adapter]
  ])
  const agentRegistry: IAgentRegistry = {
    register: () => {},
    unregister: () => false,
    getAdapter: (k) => adapters.get(k),
    listKinds: () => [...adapters.keys()],
    listManifests: () => [...adapters.values()].map((a) => a.manifest),
    catalog: async () =>
      [...adapters.values()].map((a) => ({
        ...a.manifest,
        resolvedBinaryPath: `/bin/${a.kind}`,
        installed: true,
        ...(a.nativeLaunchModes?.length ? { nativeLaunchModes: a.nativeLaunchModes } : {})
      })),
    detector: {} as IAgentRegistry['detector'],
    hookBridge: {} as IAgentRegistry['hookBridge']
  }

  const supervisor = createAgentSupervisor({
    storage,
    eventBus,
    sessionService,
    ptyRuntime,
    agentRegistry,
    defaults: storage.defaults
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
  const modelOptions: AgentModelOptions[] = [
    {
      kind: 'codex',
      input: 'catalog',
      speedLevels: ['standard', 'fast'],
      models: [{ name: 'gpt-5-codex', levels: ['low', 'medium', 'high', 'xhigh'] }]
    },
    {
      kind: 'claude',
      input: 'text',
      models: [],
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max']
    }
  ]
  const workspaceService = {
    get: (id: string) =>
      id === 'ws-1'
        ? { workspaceId: 'ws-1', name: 'demo', path: dir, repoPath: dir, branch: 'main', isMainWorktree: true, createdAtMs: 1 }
        : undefined
  } as unknown as IWorkspaceService

  const dispatcher = createRpcDispatcher({
    tasks,
    eventBus,
    ptyRuntime,
    sessionService,
    agentSupervisor: supervisor,
    botService,
    workers,
    workspaceService,
    defaults: storage.defaults,
    modelOptions: async (kind) => (kind ? modelOptions.filter((m) => m.kind === kind) : [...modelOptions]),
    getMetadata: () => ({
      pid: 1,
      bootId: 'b',
      protocolVersion: 1,
      socketPath: join(dir, 'd.sock'),
      wsUrl: 'ws://127.0.0.1:0/ws',
      startedAtMs: 1
    }),
    onShutdown: () => {}
  })

  onTestFinished(() => dispatcher.dispose())
  const ui = createConn('ui', 'frontend')
  const cli = createConn('cli', 'cli')
  dispatcher.handler.onConnect(ui)
  dispatcher.handler.onConnect(cli)
  const business: BusinessServices = { workers, eventBus }
  return {
    dir, storage, workspaceService, business, sessionService, supervisor, botService, dispatcher,
    ui, cli, spawns, turns, claude, adapters
  }
}
