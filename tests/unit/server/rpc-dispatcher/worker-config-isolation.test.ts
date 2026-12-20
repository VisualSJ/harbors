import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  ok,
  RPC_METHOD,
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
  createWorkerService
} from '@harbor/core'
import { createRpcDispatcher, type DispatcherConnection } from '../../../../server/rpc-dispatcher/index.js'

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
  readonly effort?: string
  readonly safetyMode?: string
  readonly nativeLaunchMode?: string
  readonly resumeExternalSessionId?: string
}

function makeAdapter(
  kind: string,
  spawns: SpawnCall[],
  supportedModes: readonly string[] = ['plan', 'default', 'accept-edits', 'auto', 'bypass']
): { adapter: IAgentAdapter; configCalls: { sessionId: string; id: string; value: string }[] } {
  const configCalls: { sessionId: string; id: string; value: string }[] = []
  const adapter: IAgentAdapter = {
    kind,
    supportsStructured: true,
    nativeLaunchModes: kind === 'claude' ? [{ value: 'native-special', name: 'Special' }] : [],
    manifest: {
      kind,
      displayName: kind,
      description: kind,
      defaultCommand: kind,
      supportsStructured: true,
      supportsPty: false,
      supportsResume: true,
      source: 'builtin'
    },
    spawnStructured: async (opts: StructuredAgentSpawnOptions) => {
      spawns.push({
        kind,
        sessionId: opts.sessionId,
        model: opts.model,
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

it('enforces three-way launch config isolation across global/Bot defaults, live parent Worker inheritance, overrides and follow-ups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-t013-'))
  const storage = createSqliteStorage(join(dir, 'state.db'))
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

  const spawns: SpawnCall[] = []
  const claude = makeAdapter('claude', spawns)
  const codex = makeAdapter('codex', spawns)
  const limited = makeAdapter('limited', spawns, ['plan', 'default'])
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
  const modelOptions: AgentModelOptions[] = [
    {
      kind: 'codex',
      input: 'catalog',
      models: [{ name: 'gpt-5-codex', levels: ['low', 'medium', 'high', 'xhigh'] }]
    },
    { kind: 'claude', input: 'text', models: [] }
  ]
  const workspaceService = {
    get: (id: string) =>
      id === 'ws-1'
        ? { workspaceId: 'ws-1', name: 'demo', path: dir, repoPath: dir, branch: 'main', isMainWorktree: true, createdAtMs: 1 }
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

  const ui = createConn('ui', 'frontend')
  const cli = createConn('cli', 'cli')
  dispatcher.handler.onConnect(ui)
  dispatcher.handler.onConnect(cli)
  onTestFinished(async () => {
    dispatcher.dispose()
    workers.close()
    await supervisor.dispose()
    sessionService.dispose()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Seed Global default: claude + sonnet + medium + accept-edits
  storage.defaults.save({
    scope: 'global',
    id: '',
    version: 0,
    values: { agent: 'claude', modelAgent: 'claude', model: 'sonnet', effort: 'medium', safetyMode: 'accept-edits' }
  })

  // 1. Project new chats always read Global defaults; switching session #1 footer NEVER pollutes session #2.
  const proj1Res = await dispatcher.handler.onRpcRequest(ui, {
    id: 'p1',
    method: RPC_METHOD.AGENT_CREATE,
    params: { workspaceId: 'ws-1', agentKind: 'claude', useDefaultAgent: true, lazy: true }
  })
  expect(proj1Res.error).toBeUndefined()
  const proj1 = proj1Res.result as { sessionId: string; launch?: Record<string, unknown> }
  expect(proj1.launch).toEqual({ model: 'sonnet', effort: 'medium', safetyMode: 'accept-edits' })

  await dispatcher.handler.onRpcRequest(ui, {
    id: 'p1-m',
    method: RPC_METHOD.AGENT_SET_CONFIG,
    params: { sessionId: proj1.sessionId, configId: 'model', value: 'opus' }
  })
  await dispatcher.handler.onRpcRequest(ui, {
    id: 'p1-e',
    method: RPC_METHOD.AGENT_SET_CONFIG,
    params: { sessionId: proj1.sessionId, configId: 'thought_level', value: 'high' }
  })
  await dispatcher.handler.onRpcRequest(ui, {
    id: 'p1-mode',
    method: RPC_METHOD.AGENT_SET_CONFIG,
    params: { sessionId: proj1.sessionId, configId: 'mode', value: 'bypass', confirmDangerousBypass: true }
  })
  expect(sessionService.getSession(proj1.sessionId)?.launch).toEqual({
    model: 'opus',
    effort: 'high',
    safetyMode: 'bypass'
  })
  // Global defaults remain untouched; next new project chat cleanly gets Global default.
  const proj2Res = await dispatcher.handler.onRpcRequest(ui, {
    id: 'p2',
    method: RPC_METHOD.AGENT_CREATE,
    params: { workspaceId: 'ws-1', agentKind: 'claude', useDefaultAgent: true, lazy: true }
  })
  expect((proj2Res.result as { launch?: Record<string, unknown> }).launch).toEqual({
    model: 'sonnet',
    effort: 'medium',
    safetyMode: 'accept-edits'
  })

  // 2. Create Bot A (default: claude + sonnet + medium + default) and Bot B (default: codex + gpt-5-codex + xhigh + bypass).
  const botARes = await botService.create({ name: 'BotA', agentKind: 'claude', model: 'sonnet' })
  if (!botARes.ok) throw Error(botARes.error.message)
  const botA = botARes.value
  const botARow = storage.defaults.list().find((r) => r.scope === 'bot' && r.id === botA.botId)
  storage.defaults.save({
    scope: 'bot',
    id: botA.botId,
    version: botARow?.version ?? 0,
    values: { agent: 'claude', modelAgent: 'claude', model: 'sonnet', effort: 'medium', safetyMode: 'default' }
  })

  const botBRes = await botService.create({ name: 'BotB', agentKind: 'codex', model: 'gpt-5-codex' })
  if (!botBRes.ok) throw Error(botBRes.error.message)
  const botB = botBRes.value
  const botBRow = storage.defaults.list().find((r) => r.scope === 'bot' && r.id === botB.botId)
  storage.defaults.save({
    scope: 'bot',
    id: botB.botId,
    version: botBRow?.version ?? 0,
    values: { agent: 'codex', modelAgent: 'codex', model: 'gpt-5-codex', effort: 'xhigh', safetyMode: 'bypass' }
  })

  const parentChatRes = await botService.createSession(botA.botId, 'Parent')
  if (!parentChatRes.ok) throw Error(parentChatRes.error.message)
  const parentId = parentChatRes.value.sessionId
  expect(parentChatRes.value.launch).toEqual({ model: 'sonnet', effort: 'medium', safetyMode: 'default' })

  // Start parent chat and switch its live footer to opus + high + bypass.
  await supervisor.sendTurn(parentId, 'hello')
  await dispatcher.handler.onRpcRequest(ui, {
    id: 'par-m',
    method: RPC_METHOD.AGENT_SET_CONFIG,
    params: { sessionId: parentId, configId: 'model', value: 'opus' }
  })
  await dispatcher.handler.onRpcRequest(ui, {
    id: 'par-e',
    method: RPC_METHOD.AGENT_SET_CONFIG,
    params: { sessionId: parentId, configId: 'thought_level', value: 'high' }
  })
  await dispatcher.handler.onRpcRequest(ui, {
    id: 'par-mode',
    method: RPC_METHOD.AGENT_SET_CONFIG,
    params: { sessionId: parentId, configId: 'mode', value: 'bypass', confirmDangerousBypass: true }
  })

  // Another new Bot A conversation still cleanly uses Bot A's saved defaults (unpolluted).
  const botAChat2 = await botService.createSession(botA.botId, 'Fresh')
  if (!botAChat2.ok) throw Error(botAChat2.error.message)
  expect(botAChat2.value.launch).toEqual({ model: 'sonnet', effort: 'medium', safetyMode: 'default' })

  // 3a. Default same-host project Worker (no --agent/--model/--effort) inherits parent's LIVE 4-tuple (claude + opus + high + bypass).
  const wDefaultRes = await dispatcher.handler.onRpcRequest(cli, {
    id: 'w-def',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, workspaceId: 'ws-1', initialPrompt: 'implement feature' }
  })
  expect(wDefaultRes.error).toBeUndefined()
  const wDefault = wDefaultRes.result as { sessionId: string }
  expect(spawns.at(-1)).toMatchObject({
    sessionId: wDefault.sessionId,
    kind: 'claude',
    model: 'opus',
    effort: 'high',
    safetyMode: 'bypass'
  })

  // 3b. Cross-engine Worker (--agent codex, no --model/--effort) does NOT pass 'opus', uses codex defaults, AND translates bypass directly!
  const wCrossRes = await dispatcher.handler.onRpcRequest(cli, {
    id: 'w-cross',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, workspaceId: 'ws-1', agent: 'codex', initialPrompt: 'cross engine' }
  })
  expect(wCrossRes.error).toBeUndefined()
  const wCross = wCrossRes.result as { sessionId: string }
  expect(spawns.at(-1)).toMatchObject({
    sessionId: wCross.sessionId,
    kind: 'codex',
    model: undefined,
    effort: undefined,
    safetyMode: 'bypass'
  })

  // 3c. Explicit --agent + --model + --effort overrides work cleanly, and invalid catalog effort is rejected.
  const wBadEffort = await dispatcher.handler.onRpcRequest(cli, {
    id: 'w-bad',
    method: RPC_METHOD.WORKER_START,
    params: {
      fromBotSession: parentId,
      workspaceId: 'ws-1',
      agent: 'codex',
      model: 'gpt-5-codex',
      effort: 'ultra',
      initialPrompt: 'bad effort'
    }
  })
  expect(wBadEffort.error?.code).toBe('INVALID_ARGUMENT')

  const wExplicitRes = await dispatcher.handler.onRpcRequest(cli, {
    id: 'w-exp',
    method: RPC_METHOD.WORKER_START,
    params: {
      fromBotSession: parentId,
      workspaceId: 'ws-1',
      agent: 'codex',
      model: 'gpt-5-codex',
      effort: 'xhigh',
      initialPrompt: 'explicit override'
    }
  })
  expect(wExplicitRes.error).toBeUndefined()
  expect(spawns.at(-1)).toMatchObject({
    kind: 'codex',
    model: 'gpt-5-codex',
    effort: 'xhigh',
    safetyMode: 'bypass'
  })

  // 3d. An unsupported cross-engine mode uses the observed target default and reports the change.
  const wLimitedRes = await dispatcher.handler.onRpcRequest(cli, {
    id: 'w-lim',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, workspaceId: 'ws-1', agent: 'limited', initialPrompt: 'limited mode' }
  })
  expect(wLimitedRes.error).toBeUndefined()
  expect(wLimitedRes.result).toMatchObject({ launch: { safetyMode: 'default' } })
  expect((wLimitedRes.result as { safetyModeNotice?: string }).safetyModeNotice).toContain('默认模式 default')
  expect(spawns.at(-1)).toMatchObject({ kind: 'limited', safetyMode: undefined })

  // 4. Bot delegation (--bot BotB) rejects --agent/--model/--effort and uses Bot B's own 4-tuple.
  const badDelegation = await dispatcher.handler.onRpcRequest(cli, {
    id: 'd-bad',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, targetBotId: botB.botId, model: 'opus', initialPrompt: 'nope' }
  })
  expect(badDelegation.error?.code).toBe('INVALID_ARGUMENT')

  const okDelegation = await dispatcher.handler.onRpcRequest(cli, {
    id: 'd-ok',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, targetBotId: botB.botId, initialPrompt: 'delegate to bot B' }
  })
  expect(okDelegation.error).toBeUndefined()
  expect(spawns.at(-1)).toMatchObject({
    kind: 'codex',
    model: 'gpt-5-codex',
    effort: 'xhigh',
    safetyMode: 'bypass'
  })

  // 5. Human edits existing Worker footer to haiku + low + plan -> hibernate -> parent sends follow-up -> Worker preserves haiku + low + plan!
  await dispatcher.handler.onRpcRequest(ui, {
    id: 'w-edit-m',
    method: RPC_METHOD.AGENT_SET_CONFIG,
    params: { sessionId: wDefault.sessionId, configId: 'model', value: 'haiku' }
  })
  await dispatcher.handler.onRpcRequest(ui, {
    id: 'w-edit-e',
    method: RPC_METHOD.AGENT_SET_CONFIG,
    params: { sessionId: wDefault.sessionId, configId: 'thought_level', value: 'low' }
  })
  await dispatcher.handler.onRpcRequest(ui, {
    id: 'w-edit-mode',
    method: RPC_METHOD.AGENT_SET_CONFIG,
    params: { sessionId: wDefault.sessionId, configId: 'mode', value: 'plan' }
  })
  expect((await supervisor.hibernate(wDefault.sessionId)).ok).toBe(true)

  const prevClaudeCalls = claude.configCalls.length
  const followUp = await dispatcher.handler.onRpcRequest(cli, {
    id: 'w-send',
    method: RPC_METHOD.WORKER_SEND,
    params: { fromBotSession: parentId, sessionId: wDefault.sessionId, content: 'continue with edits' }
  })
  expect(followUp.error).toBeUndefined()
  expect(spawns.at(-1)).toMatchObject({
    sessionId: wDefault.sessionId,
    safetyMode: 'plan',
    resumeExternalSessionId: `ext_${wDefault.sessionId}`
  })
  const replayed = claude.configCalls.slice(prevClaudeCalls)
  expect(replayed).toEqual(
    expect.arrayContaining([
      { sessionId: wDefault.sessionId, id: 'model', value: 'haiku' },
      { sessionId: wDefault.sessionId, id: 'thought_level', value: 'low' }
    ])
  )
  expect(sessionService.getSession(wDefault.sessionId)?.launch).toMatchObject({
    model: 'haiku',
    effort: 'low',
    safetyMode: 'plan'
  })

  const oldGlobal = storage.defaults.list().find(row => row.scope === 'global')!
  const saveNative = await dispatcher.handler.onRpcRequest(ui, {
    id: 'native-default', method: RPC_METHOD.SETTINGS_SAVE,
    params: { ...oldGlobal, values: { agent: 'claude', nativeLaunchMode: { agent: 'claude', value: 'native-special' } } }
  })
  expect(saveNative.error).toBeUndefined()
  const botRow = storage.defaults.list().find(row => row.scope === 'bot' && row.id === botA.botId)!
  const saveBotNative = await dispatcher.handler.onRpcRequest(ui, {
    id: 'bot-native-default', method: RPC_METHOD.SETTINGS_SAVE,
    params: { ...botRow, values: { agent: 'claude', nativeLaunchMode: { agent: 'claude', value: 'native-special' } } }
  })
  expect(saveBotNative.error).toBeUndefined()
  const botNative = await botService.createSession(botA.botId, 'Native Bot')
  expect(botNative.ok).toBe(true)
  if (!botNative.ok) return
  expect(botNative.value.launch?.nativeLaunchMode).toBe('native-special')
  expect((await supervisor.sendTurn(botNative.value.sessionId, 'test bot')).ok).toBe(true)
  expect(spawns.at(-1)?.nativeLaunchMode).toBe('native-special')
  const nativeWorker = await dispatcher.handler.onRpcRequest(cli, {
    id: 'native-worker', method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: botNative.value.sessionId, workspaceId: 'ws-1', agent: 'claude', initialPrompt: 'same engine' }
  })
  expect(nativeWorker.error).toBeUndefined()
  expect(spawns.at(-1)?.nativeLaunchMode).toBe('native-special')
  const crossNativeWorker = await dispatcher.handler.onRpcRequest(cli, {
    id: 'native-cross-worker', method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: botNative.value.sessionId, workspaceId: 'ws-1', agent: 'limited', initialPrompt: 'other engine' }
  })
  expect(crossNativeWorker.error).toBeUndefined()
  expect((crossNativeWorker.result as { safetyModeNotice?: string }).safetyModeNotice).toContain('默认模式 default')
  const native = await dispatcher.handler.onRpcRequest(ui, {
    id: 'native-create', method: RPC_METHOD.AGENT_CREATE,
    params: { workspaceId: 'ws-1', agentKind: 'claude', useDefaultAgent: true, lazy: true }
  })
  expect(native.error).toBeUndefined()
  const nativeSession = native.result as { sessionId: string; launch: { nativeLaunchMode?: string } }
  expect(nativeSession.launch.nativeLaunchMode).toBe('native-special')
  expect((await supervisor.sendTurn(nativeSession.sessionId, 'test')).ok).toBe(true)
  expect(spawns.at(-1)?.nativeLaunchMode).toBe('native-special')
  expect((await supervisor.hibernate(nativeSession.sessionId)).ok).toBe(true)
  expect((await supervisor.sendTurn(nativeSession.sessionId, 'resume')).ok).toBe(true)
  expect(spawns.at(-1)?.nativeLaunchMode).toBe('native-special')
  expect((await supervisor.hibernate(nativeSession.sessionId)).ok).toBe(true)
  adapters.set('claude', { ...claude.adapter, nativeLaunchModes: [] })
  const unavailable = await supervisor.sendTurn(nativeSession.sessionId, 'resume again')
  expect(unavailable.ok).toBe(false)
  if (!unavailable.ok) expect(unavailable.error.message).toContain('未声明支持')
  adapters.set('claude', claude.adapter)

  expect((await supervisor.sendTurn(nativeSession.sessionId, 'restore')).ok).toBe(true)
  expect((await supervisor.setConfigOption(nativeSession.sessionId, 'mode', 'runtime-only')).ok).toBe(true)
  expect((await supervisor.hibernate(nativeSession.sessionId)).ok).toBe(true)
  const callsBeforeRuntimeRestore = claude.configCalls.length
  expect((await supervisor.sendTurn(nativeSession.sessionId, 'restore runtime mode')).ok).toBe(true)
  expect(spawns.at(-1)?.nativeLaunchMode).toBeUndefined()
  expect(claude.configCalls.slice(callsBeforeRuntimeRestore)).toContainEqual({ sessionId: nativeSession.sessionId, id: 'mode', value: 'runtime-only' })

  const badNative = await dispatcher.handler.onRpcRequest(ui, {
    id: 'native-unsupported', method: RPC_METHOD.SETTINGS_SAVE,
    params: { scope: 'global', id: '', version: oldGlobal.version + 1,
      values: { agent: 'claude', nativeLaunchMode: { agent: 'claude', value: 'runtime-only' } } }
  })
  expect(badNative.error?.code).toBe('INVALID_ARGUMENT')
})
