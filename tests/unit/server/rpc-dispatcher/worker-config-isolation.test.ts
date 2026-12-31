import { existsSync } from 'node:fs'
import { expect, it, onTestFinished } from 'vitest'
import { nodeResources } from '../../../../server/bootstrap/internal/node-resources.js'
import { RPC_METHOD } from '@harbor/contracts'
import { createWorkerHarness } from './worker-harness.js'

type Harness = ReturnType<typeof createWorkerHarness>

function seedProject({ storage }: Harness) {
  storage.defaults.save({
    scope: 'workspace',
    id: 'ws-1',
    version: 0,
    values: { agent: 'claude' }
  })
  storage.defaults.save({
    scope: 'agent',
    id: 'claude',
    version: 0,
    values: { model: 'sonnet', effort: 'medium', safetyMode: 'accept-edits' }
  })
}

async function createBotA({ botService, storage }: Harness) {
  const botARes = await botService.create({ name: 'BotA', agentKind: 'claude', model: 'sonnet' })
  if (!botARes.ok) throw Error(botARes.error.message)
  const botA = botARes.value
  const botARow = storage.defaults.list().find((r) => r.scope === 'bot' && r.id === botA.botId)
  storage.defaults.save({
    scope: 'bot',
    id: botA.botId,
    version: botARow?.version ?? 0,
    values: { model: 'sonnet', effort: 'medium', safetyMode: 'default' }
  })
  return botA
}

async function createBotB({ botService, storage }: Harness) {
  const botBRes = await botService.create({ name: 'BotB', agentKind: 'codex', model: 'gpt-5-codex' })
  if (!botBRes.ok) throw Error(botBRes.error.message)
  const botB = botBRes.value
  const botBRow = storage.defaults.list().find((r) => r.scope === 'bot' && r.id === botB.botId)
  storage.defaults.save({
    scope: 'bot',
    id: botB.botId,
    version: botBRow?.version ?? 0,
    values: { model: 'gpt-5-codex', effort: 'xhigh', safetyMode: 'bypass' }
  })
  return botB
}

async function createParent(h: Harness) {
  const botA = await createBotA(h)
  const parent = await h.botService.createSession(botA.botId, 'Parent')
  if (!parent.ok) throw Error(parent.error.message)
  return { botA, parentId: parent.value.sessionId, initialLaunch: parent.value.launch }
}

async function editParent({ supervisor, dispatcher, ui }: Harness, parentId: string) {
  const started = await supervisor.sendTurn(parentId, 'hello')
  if (!started.ok) throw Error(started.error.message)
  for (const change of [
    { configId: 'model', value: 'opus' },
    { configId: 'thought_level', value: 'high' },
    { configId: 'mode', value: 'bypass' }
  ]) {
    const response = await dispatcher.handler.onRpcRequest(ui, {
      id: 'parent-' + change.configId,
      method: RPC_METHOD.AGENT_SET_CONFIG,
      params: { sessionId: parentId, ...change }
    })
    if (response.error) throw Error(response.error.message)
  }
}

async function createLiveParent(h: Harness) {
  const { parentId } = await createParent(h)
  await editParent(h, parentId)
  return parentId
}

it('cleans up a failed scenario without closing another instance', () => {
  const other = createWorkerHarness()
  let failedDir = ''
  onTestFinished(() => {
    expect(existsSync(failedDir)).toBe(false)
    expect(other.storage.defaults.list()).toEqual([])
  })
  expect(() => {
    failedDir = createWorkerHarness().dir
    expect(existsSync(failedDir)).toBe(true)
    throw new Error('scenario failed')
  }).toThrow('scenario failed')
})

it('keeps session edits out of project defaults and fresh chats', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const { dispatcher, ui, sessionService, storage } = h
  const before = storage.defaults.list()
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
    params: { sessionId: proj1.sessionId, configId: 'mode', value: 'bypass' }
  })
  expect(sessionService.getSession(proj1.sessionId)?.launch).toEqual({
    model: 'opus',
    effort: 'high',
    safetyMode: 'bypass'
  })
  // New chats continue using the project profile.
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
  expect(storage.defaults.list()).toEqual(before)
})

it('keeps live Bot edits out of saved defaults and fresh chats', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const { botService, storage, sessionService } = h
  const { botA, parentId, initialLaunch } = await createParent(h)
  const before = storage.defaults.list()
  expect(initialLaunch).toEqual({ model: 'sonnet', effort: 'medium', safetyMode: 'default' })
  await editParent(h, parentId)
  expect(storage.defaults.list()).toEqual(before)
  expect(sessionService.getSession(parentId)?.launch).toMatchObject({ model: 'opus', effort: 'high', safetyMode: 'bypass' })
  expect(storage.defaults.list().find(row => row.id === botA.botId)?.values).toEqual({
    model: 'sonnet', effort: 'medium', safetyMode: 'default'
  })
  const botAChat2 = await botService.createSession(botA.botId, 'Fresh')
  if (!botAChat2.ok) throw Error(botAChat2.error.message)
  expect(botAChat2.value.launch).toEqual({ model: 'sonnet', effort: 'medium', safetyMode: 'default' })
})

it('uses target defaults across engines and reports unsupported safety fallback', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const { dispatcher, cli, spawns } = h
  const parentId = await createLiveParent(h)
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
    effort: 'high',
    safetyMode: 'bypass'
  })

  const wLimitedRes = await dispatcher.handler.onRpcRequest(cli, {
    id: 'w-lim',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, workspaceId: 'ws-1', agent: 'limited', initialPrompt: 'limited mode' }
  })
  expect(wLimitedRes.error).toBeUndefined()
  expect(wLimitedRes.result).toMatchObject({ launch: { safetyMode: 'default' } })
  expect((wLimitedRes.result as { safetyModeNotice?: string }).safetyModeNotice).toContain('默认模式 default')
  expect(spawns.at(-1)).toMatchObject({ kind: 'limited', safetyMode: undefined })
})

it('uses the target plugin model and preserves compatible parent effort', async () => {
  const h = createWorkerHarness()
  h.storage.defaults.save({
    scope: 'agent', id: 'codex', version: 0,
    values: { model: 'gpt-5-codex', effort: 'medium' }
  })
  const parentId = await createLiveParent(h)
  const result = await h.dispatcher.handler.onRpcRequest(h.cli, {
    id: 'codex-defaults',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, workspaceId: 'ws-1', agent: 'codex', initialPrompt: 'cross engine' }
  })
  expect(result.error).toBeUndefined()
  expect(h.spawns.at(-1)).toMatchObject({
    sessionId: (result.result as { sessionId: string }).sessionId,
    kind: 'codex', model: 'gpt-5-codex', effort: 'high', safetyMode: 'bypass'
  })
})

it('rejects invalid effort before launch and accepts explicit overrides', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const { dispatcher, cli, spawns, turns } = h
  const parentId = await createLiveParent(h)
  expect(spawns.map(call => call.sessionId)).toEqual([parentId])
  expect(turns.map(call => call.sessionId)).toEqual([parentId])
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
  expect(spawns).toHaveLength(1)
  expect(turns).toHaveLength(1)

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
})

it('rejects Bot overrides before launch and uses the delegated Bot defaults', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const { dispatcher, cli, spawns, turns } = h
  const parentId = await createLiveParent(h)
  const botB = await createBotB(h)
  expect(spawns.map(call => call.sessionId)).toEqual([parentId])
  expect(turns.map(call => call.sessionId)).toEqual([parentId])
  const badDelegation = await dispatcher.handler.onRpcRequest(cli, {
    id: 'd-bad',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, targetBotId: botB.botId, model: 'opus', initialPrompt: 'nope' }
  })
  expect(badDelegation.error?.code).toBe('INVALID_ARGUMENT')
  expect(spawns).toHaveLength(1)
  expect(turns).toHaveLength(1)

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
})

it('launches local and peer delegations with the same target profile', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const parentId = await createLiveParent(h)
  const bot = await createBotB(h)
  const before = h.storage.defaults.list()
  const local = await h.dispatcher.handler.onRpcRequest(h.cli, {
    id: 'local', method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, targetBotId: bot.botId, initialPrompt: 'local' }
  })
  expect(local.error).toBeUndefined()
  const peer = nodeResources({
    ...h, defaults: h.storage.defaults, agentSupervisor: h.supervisor
  })
  const remote = await peer({
    op: 'delegate', action: 'start', botId: bot.botId, prompt: 'remote',
    origin: { botId: 'peer-bot', sessionId: 'peer-parent' }
  }, { nodeId: 'a'.repeat(64) }) as { sessionId: string }
  const expected = { kind: 'codex', model: 'gpt-5-codex', effort: 'xhigh', safetyMode: 'bypass' }
  expect(h.spawns.slice(1)).toMatchObject([
    { ...expected, sessionId: (local.result as { sessionId: string }).sessionId },
    { ...expected, sessionId: remote.sessionId }
  ])
  expect(h.storage.defaults.list()).toEqual(before)
})

it('inherits live settings and resumes with Worker edits on follow-up', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const { dispatcher, cli, ui, spawns, supervisor, claude, sessionService, storage } = h
  const parentId = await createLiveParent(h)
  const before = storage.defaults.list()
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

  // Local Worker edits must survive hibernation and a new dispatch from the parent.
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
  expect(storage.defaults.list()).toEqual(before)
})

it('executes a repeated local Worker request only once', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const { dispatcher, cli, spawns, turns } = h
  const parentId = await createLiveParent(h)
  const params = { fromBotSession: parentId, workspaceId: 'ws-1', requestId: 'job', initialPrompt: 'do once' }
  const first = await dispatcher.handler.onRpcRequest(cli, { id: 'a', method: RPC_METHOD.WORKER_START, params })
  expect(first.error).toBeUndefined()
  const { sessionId, dispatchId } = first.result as { sessionId: string; dispatchId: string }
  expect(dispatchId).toBeTruthy()
  expect(turns.at(-1)?.sessionId).toBe(sessionId)
  const retry = await dispatcher.handler.onRpcRequest(cli, { id: 'b', method: RPC_METHOD.WORKER_START, params })
  expect(retry.error).toBeUndefined()
  expect(retry.result).toMatchObject({ sessionId, dispatchId })
  expect(spawns.map(call => call.sessionId)).toEqual([parentId, sessionId])
  expect(turns.map(call => call.sessionId)).toEqual([parentId, sessionId])

  const send = { fromBotSession: parentId, sessionId, requestId: 'next', content: 'continue once' }
  const next = await dispatcher.handler.onRpcRequest(cli, { id: 'c', method: RPC_METHOD.WORKER_SEND, params: send })
  expect(next.error).toBeUndefined()
  const nextId = (next.result as { dispatchId: string }).dispatchId
  expect(nextId).toBeTruthy()
  expect(nextId).not.toBe(dispatchId)
  expect(turns.at(-1)).toEqual({ sessionId, content: 'continue once' })
  const repeated = await dispatcher.handler.onRpcRequest(cli, { id: 'd', method: RPC_METHOD.WORKER_SEND, params: send })
  expect(repeated.error).toBeUndefined()
  expect(repeated.result).toMatchObject({ sessionId, dispatchId: nextId })
  expect(turns.map(call => call.sessionId)).toEqual([parentId, sessionId, sessionId])
  expect(spawns.map(call => call.sessionId)).toEqual([parentId, sessionId])
})

it('restores native launch modes and checks current adapter support', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const { storage, dispatcher, ui, cli, botService, supervisor, spawns, adapters, claude } = h
  const botA = await createBotA(h)
  const oldClaudePlugin = storage.defaults.list().find(row => row.scope === 'agent' && row.id === 'claude')!
  const saveNative = await dispatcher.handler.onRpcRequest(ui, {
    id: 'native-default', method: RPC_METHOD.SETTINGS_SAVE,
    params: { ...oldClaudePlugin, values: { nativeLaunchMode: { agent: 'claude', value: 'native-special' } } }
  })
  expect(saveNative.error).toBeUndefined()
  const botRow = storage.defaults.list().find(row => row.scope === 'bot' && row.id === botA.botId)!
  const saveBotNative = await dispatcher.handler.onRpcRequest(ui, {
    id: 'bot-native-default', method: RPC_METHOD.SETTINGS_SAVE,
    params: { ...botRow, values: { nativeLaunchMode: { agent: 'claude', value: 'native-special' } } }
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
  const planWorker = await dispatcher.handler.onRpcRequest(cli, {
    id: 'native-plan-worker', method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: botNative.value.sessionId, workspaceId: 'ws-1', agent: 'codex', initialPrompt: 'safe' }
  })
  expect(planWorker.error).toBeUndefined()
  expect(spawns.at(-1)?.safetyMode).toBe('plan')
  const crossNativeWorker = await dispatcher.handler.onRpcRequest(cli, {
    id: 'native-cross-worker', method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: botNative.value.sessionId, workspaceId: 'ws-1', agent: 'limited', initialPrompt: 'other engine' }
  })
  expect(crossNativeWorker.error?.code).toBe('CONFLICT')
  expect(spawns.at(-1)?.safetyMode).toBe('plan')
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
  const spawnCount = spawns.length
  const unavailable = await supervisor.sendTurn(nativeSession.sessionId, 'resume again')
  expect(unavailable.ok).toBe(false)
  expect(spawns).toHaveLength(spawnCount)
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
    params: { scope: 'agent', id: 'claude', version: oldClaudePlugin.version + 1,
      values: { nativeLaunchMode: { agent: 'claude', value: 'runtime-only' } } }
  })
  expect(badNative.error?.code).toBe('INVALID_ARGUMENT')
})

it('strictly preserves parent session cli-default (undefined) on same-engine sub-Workers without secondary resolveDefaults reverse-overwrite', async () => {
  const h = createWorkerHarness()
  seedProject(h)
  const { dispatcher, ui, cli, supervisor, spawns, sessionService } = h
  const { parentId } = await createParent(h)

  // Start parent Bot session (initially sonnet / medium / default from BotA + claude defaults)
  expect((await supervisor.sendTurn(parentId, 'start parent')).ok).toBe(true)

  // User explicitly switches parent bottom bar back to CLI default ('cli-default') for both model and thought_level
  for (const change of [
    { configId: 'model', value: 'cli-default' },
    { configId: 'thought_level', value: 'cli-default' }
  ]) {
    const res = await dispatcher.handler.onRpcRequest(ui, {
      id: `cli-def-${change.configId}`,
      method: RPC_METHOD.AGENT_SET_CONFIG,
      params: { sessionId: parentId, ...change }
    })
    expect(res.error).toBeUndefined()
  }
  expect(sessionService.getSession(parentId)?.launch).toEqual({
    safetyMode: 'default'
  })

  // 1. Live parent spawns same-engine sub-Worker -> MUST spawn with model: undefined, effort: undefined!
  const liveChild = await dispatcher.handler.onRpcRequest(cli, {
    id: 'w-live-clidef',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, workspaceId: 'ws-1', initialPrompt: 'respect live cli-default' }
  })
  expect(liveChild.error).toBeUndefined()
  expect(spawns.at(-1)).toMatchObject({
    sessionId: (liveChild.result as { sessionId: string }).sessionId,
    kind: 'claude',
    model: undefined,
    effort: undefined,
    safetyMode: 'default'
  })

  // 2. Hibernate parent session to dormant -> spawned same-engine sub-Worker MUST STILL preserve undefined!
  expect((await supervisor.hibernate(parentId)).ok).toBe(true)
  const dormantChild = await dispatcher.handler.onRpcRequest(cli, {
    id: 'w-dormant-clidef',
    method: RPC_METHOD.WORKER_START,
    params: { fromBotSession: parentId, workspaceId: 'ws-1', initialPrompt: 'respect dormant cli-default' }
  })
  expect(dormantChild.error).toBeUndefined()
  expect(spawns.at(-1)).toMatchObject({
    sessionId: (dormantChild.result as { sessionId: string }).sessionId,
    kind: 'claude',
    model: undefined,
    effort: undefined,
    safetyMode: 'default'
  })
})

it('unlocks effort for Claude text engine and Codex without model, preserves plugin configs across defaultAgent switches, syncs bots.agent_kind, and forwards Task safety overrides to bot.createSession', async () => {
  const h = createWorkerHarness()
  const { dispatcher, ui, storage, botService } = h

  // 1. Configure Claude plugin effort WITHOUT specifying a model, and Codex plugin effort WITHOUT specifying a model
  const saveClaudeEffortOnly = await dispatcher.handler.onRpcRequest(ui, {
    id: 'claude-effort-only',
    method: RPC_METHOD.SETTINGS_SAVE,
    params: {
      scope: 'agent',
      id: 'claude',
      version: 0,
      values: { effort: 'xhigh', safetyMode: 'auto' }
    }
  })
  expect(saveClaudeEffortOnly.error).toBeUndefined()

  const saveCodexEffortOnly = await dispatcher.handler.onRpcRequest(ui, {
    id: 'codex-effort-only',
    method: RPC_METHOD.SETTINGS_SAVE,
    params: {
      scope: 'agent',
      id: 'codex',
      version: 0,
      values: { effort: 'high', safetyMode: 'accept-edits' }
    }
  })
  expect(saveCodexEffortOnly.error).toBeUndefined()

  // Invalid Claude effort level is still rejected
  const badClaudeEffort = await dispatcher.handler.onRpcRequest(ui, {
    id: 'claude-bad-effort',
    method: RPC_METHOD.SETTINGS_SAVE,
    params: {
      scope: 'agent',
      id: 'claude',
      version: 1,
      values: { effort: 'nonexistent' }
    }
  })
  expect(badClaudeEffort.error?.code).toBe('INVALID_ARGUMENT')

  // 2. Switch global defaultAgent from claude -> codex -> claude: neither plugin's config is wiped!
  expect(
    (
      await dispatcher.handler.onRpcRequest(ui, {
        id: 'g1',
        method: RPC_METHOD.SETTINGS_SAVE,
        params: { scope: 'global', id: '', version: 0, values: { agent: 'claude' } }
      })
    ).error
  ).toBeUndefined()
  expect(
    (
      await dispatcher.handler.onRpcRequest(ui, {
        id: 'g2',
        method: RPC_METHOD.SETTINGS_SAVE,
        params: { scope: 'global', id: '', version: 1, values: { agent: 'codex' } }
      })
    ).error
  ).toBeUndefined()

  expect(storage.defaults.list().find((r) => r.scope === 'agent' && r.id === 'claude')?.values).toEqual({
    effort: 'xhigh',
    safetyMode: 'auto'
  })
  expect(storage.defaults.list().find((r) => r.scope === 'agent' && r.id === 'codex')?.values).toEqual({
    effort: 'high',
    safetyMode: 'accept-edits'
  })

  // 3. Uncustomized Bot writes zero shadowing row in run_defaults(bot) and inherits Claude's effort & safetyMode
  const cleanBotRes = await dispatcher.handler.onRpcRequest(ui, {
    id: 'bot-clean',
    method: RPC_METHOD.BOT_CREATE,
    params: { name: 'CleanClaudeBot', agentKind: 'claude' }
  })
  expect(cleanBotRes.error).toBeUndefined()
  const cleanBot = cleanBotRes.result as { botId: string; agentKind: string }
  expect(storage.defaults.list().find((r) => r.scope === 'bot' && r.id === cleanBot.botId)).toBeUndefined()

  const inheritedSession = await botService.createSession(cleanBot.botId, 'Inherited')
  if (!inheritedSession.ok) throw new Error(inheritedSession.error.message)
  expect(inheritedSession.value.launch).toEqual({
    effort: 'xhigh',
    safetyMode: 'auto'
  })

  // 4. Switching Bot's Agent plugin via settings.save updates bots.agent_kind synchronously
  const switchBotEngine = await dispatcher.handler.onRpcRequest(ui, {
    id: 'bot-switch-engine',
    method: RPC_METHOD.SETTINGS_SAVE,
    params: {
      scope: 'bot',
      id: cleanBot.botId,
      version: 0,
      values: { agent: 'codex', model: 'gpt-5-codex' }
    }
  })
  expect(switchBotEngine.error).toBeUndefined()
  expect(botService.get(cleanBot.botId)?.agentKind).toBe('codex')
  // And the Codex Bot overriding ONLY model still inherits Codex plugin's effort ('high') and safetyMode ('accept-edits')!
  const codexBotSession = await botService.createSession(cleanBot.botId, 'Codex Partial Override')
  if (!codexBotSession.ok) throw new Error(codexBotSession.error.message)
  expect(codexBotSession.value.launch).toEqual({
    model: 'gpt-5-codex',
    effort: 'high',
    safetyMode: 'accept-edits'
  })

  // 5. Manual Task "New conversation" via bot.createSession forwards Task's safetyMode / nativeLaunchMode override!
  const taskOverrideSession = await dispatcher.handler.onRpcRequest(ui, {
    id: 'task-manual-sess',
    method: RPC_METHOD.BOT_CREATE_SESSION,
    params: {
      botId: cleanBot.botId,
      title: 'Task Manual Session',
      safetyMode: 'plan'
    }
  })
  expect(taskOverrideSession.error).toBeUndefined()
  expect((taskOverrideSession.result as { launch?: Record<string, unknown> }).launch).toMatchObject({
    model: 'gpt-5-codex',
    effort: 'high',
    safetyMode: 'plan'
  })
})

it('serializes defaults against Bot changes and rejects stale or removed targets without partial writes', async () => {
  const { botService, storage } = createWorkerHarness()
  const created = await botService.create({ name: 'Old', purpose: 'Old', agentKind: 'claude' })
  if (!created.ok) throw Error(created.error.message)
  const botId = created.value.botId
  const row = { scope: 'bot' as const, id: botId, version: 0, values: { model: 'gpt-5-codex' } }
  const profile = botService.update({ botId, name: 'New', purpose: 'New purpose' })
  const switchAgent = botService.saveDefaults!(row, 'claude', 'codex')
  expect((await profile).ok).toBe(true)
  expect((await switchAgent).ok).toBe(true)
  expect(botService.get(botId)).toMatchObject({ name: 'New', purpose: 'New purpose', agentKind: 'codex' })
  expect((await botService.saveDefaults!(row, 'codex', 'claude')).ok).toBe(false)
  expect(botService.get(botId)?.agentKind).toBe('codex')
  expect((await botService.remove(botId)).ok).toBe(true)
  expect((await botService.saveDefaults!(row, 'codex', 'claude')).ok).toBe(false)
  expect(storage.defaults.list().find(r => r.id === botId)).toBeUndefined()
})

it('scopes network defaults to Codex, snapshots Bot overrides and excludes side chats', async () => {
  const { dispatcher, ui, botService } = createWorkerHarness()
  const save = (scope: 'agent' | 'bot', id: string, codexNetwork: string) =>
    dispatcher.handler.onRpcRequest(ui, {
      id: 'network-' + id, method: RPC_METHOD.SETTINGS_SAVE,
      params: { scope, id, version: 0, values: { codexNetwork, safetyMode: 'auto' } }
    })
  expect((await save('agent', 'claude', 'enabled')).error).toBeDefined()
  expect((await save('agent', 'codex', 'invalid')).error).toBeDefined()
  expect((await save('agent', 'codex', 'localhost')).error).toBeUndefined()
  const bot = await botService.create({ name: 'Browser', agentKind: 'codex' })
  if (!bot.ok) throw new Error(bot.error.message)
  const id = bot.value.botId
  const first = await botService.createSession(id, 'First')
  if (!first.ok) throw new Error(first.error.message)
  expect(first.value.launch?.codexNetwork).toBe('localhost')
  expect((await save('bot', id, 'restricted')).error).toBeUndefined()
  const second = await botService.createSession(id, 'Second')
  if (!second.ok) throw new Error(second.error.message)
  expect(second.value.launch?.codexNetwork).toBe('restricted')
  expect(first.value.launch?.codexNetwork).toBe('localhost')
  const side = await botService.createSession(id, 'Side', { sideOfSessionId: first.value.sessionId })
  if (!side.ok) throw new Error(side.error.message)
  expect(side.value.launch?.codexNetwork).toBeUndefined()
})

it('transfers compatible speed across engines and honors a one-shot speed without changing the parent', async () => {
  const h = createWorkerHarness()
  const bot = await createBotA(h)
  const row = h.storage.defaults.list().find(r => r.id === bot.botId)!
  h.storage.defaults.save({ ...row, values: { ...row.values, speed: 'fast' } })
  const parent = await h.botService.createSession(bot.botId, 'speed')
  if (!parent.ok) throw Error(parent.error.message)
  for (const speed of [undefined, 'standard', undefined]) {
    const result = await h.dispatcher.handler.onRpcRequest(h.cli, {
      id: 'speed-' + h.spawns.length, method: RPC_METHOD.WORKER_START,
      params: { fromBotSession: parent.value.sessionId, workspaceId: 'ws-1', agent: 'codex',
        initialPrompt: 'speed ' + h.spawns.length, ...(speed ? { speed } : {}) }
    })
    expect(result.error).toBeUndefined()
    expect(h.spawns.at(-1)?.speed).toBe(speed ?? 'fast')
  }
})

it('applies workspace saves only to fresh chats and honors explicit and fallback Agents', async () => {
  const { storage, dispatcher, ui, supervisor, spawns, adapters, claude } = createWorkerHarness()
  storage.defaults.save({ scope: 'agent', id: 'claude', version: 0, values: { effort: 'medium', safetyMode: 'plan' } })
  const save = (version: number, values: Record<string, string>, id = 'ws-1') =>
    dispatcher.handler.onRpcRequest(ui, {
      id: 'save', method: RPC_METHOD.SETTINGS_SAVE, params: { scope: 'workspace', id, version, values }
    })
  const create = (useDefaultAgent = true) => dispatcher.handler.onRpcRequest(ui, {
    id: 'create', method: RPC_METHOD.AGENT_CREATE,
    params: { workspaceId: 'ws-1', agentKind: 'codex', useDefaultAgent, lazy: true }
  })
  expect((await save(0, { agent: 'claude' }, 'missing')).error?.code).toBe('NOT_FOUND')
  expect((await save(0, { safetyMode: 'bypass' })).error?.code).toBe('INVALID_ARGUMENT')
  expect((await save(0, { agent: 'claude', model: 'opus' })).error).toBeUndefined()
  expect((await save(0, { agent: 'codex' })).error?.code).toBe('CONFLICT')
  const old = (await create()).result as { sessionId: string }
  expect(old).toMatchObject({ agentKind: 'claude', launch: { model: 'opus', effort: 'medium', safetyMode: 'plan' } })
  expect((await create(false)).result).toMatchObject({ agentKind: 'codex' })
  expect((await supervisor.sendTurn(old.sessionId, 'start')).ok).toBe(true)
  expect((await supervisor.hibernate(old.sessionId)).ok).toBe(true)
  expect((await save(1, { agent: 'claude', model: 'sonnet', safetyMode: 'auto' })).error).toBeUndefined()
  expect((await create()).result).toMatchObject({ launch: { model: 'sonnet', safetyMode: 'auto' } })
  const beforeResume = claude.configCalls.length
  expect((await supervisor.sendTurn(old.sessionId, 'resume')).ok).toBe(true)
  expect(claude.configCalls.slice(beforeResume)).toContainEqual({ sessionId: old.sessionId, id: 'model', value: 'opus' })
  expect(spawns.at(-1)).toMatchObject({ resumeExternalSessionId: 'ext_' + old.sessionId, safetyMode: 'plan' })
  expect(storage.getSession(old.sessionId)?.launch).toMatchObject({ model: 'opus', effort: 'medium', safetyMode: 'plan' })
  adapters.delete('claude')
  expect((await create()).result).toMatchObject({ agentKind: 'codex' })
  expect((await save(2, {})).error).toBeUndefined()
  expect((await create()).result).toMatchObject({ agentKind: 'codex' })
})

it('drops incompatible inherited speed and effort without changing Agent defaults', async () => {
  const { storage, dispatcher, ui, adapters } = createWorkerHarness()
  adapters.set('codex', {
    ...adapters.get('codex')!,
    listModels: async () => [{ name: 'light', levels: ['low'], speeds: ['standard'] }]
  })
  storage.defaults.save({ scope: 'agent', id: 'codex', version: 0,
    values: { model: 'large', effort: 'high', speed: 'fast' } })
  storage.defaults.save({ scope: 'workspace', id: 'ws-1', version: 0,
    values: { agent: 'codex', model: 'light' } })
  const result = await dispatcher.handler.onRpcRequest(ui, {
    id: 'light', method: RPC_METHOD.AGENT_CREATE,
    params: { workspaceId: 'ws-1', agentKind: 'codex', lazy: true }
  })
  expect(result.error).toBeUndefined()
  expect((result.result as { launch: unknown }).launch).toEqual({ model: 'light' })
  expect(storage.defaults.list().find(r => r.scope === 'agent')?.values).toEqual({
    model: 'large', effort: 'high', speed: 'fast'
  })
})
