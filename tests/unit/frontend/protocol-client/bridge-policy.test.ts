import { afterEach, expect, it, vi } from 'vitest'
import { bridgePolicy } from '../../../../frontend/protocol-client/internal/bridge-policy.js'
import { tabDrafts } from '../../../../frontend/protocol-client/internal/boot-drafts.js'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('skips the extra prompt only for routine session choices and read-only Plan', () => {
  for (const params of [null, 'plan', []]) expect(bridgePolicy('agent.setConfig', params)).toBe('confirm')
  const policy = (params: object) => bridgePolicy('agent.setConfig', { sessionId: 's', ...params })
  const model = { configId: 'model', value: 'm', selection: { type: 'custom', adapter: 'codex', value: 'm' } }
  for (const params of [
    model, { configId: 'model', value: 'cli-default', selection: 'default' },
    { configId: 'thought_level', value: 'high', selection: 'high' },
    { configId: 'speed', value: 'fast' }, { configId: 'speed', value: 'cli-default', selection: null },
    { configId: 'mode', value: 'plan', selection: 'plan' }
  ]) expect(policy(params)).toBe('allow')
  for (const value of ['default', 'auto', 'accept-edits', 'bypass', 'custom'])
    expect(policy({ configId: 'mode', value })).toBe('confirm')
  for (const params of [
    { configId: 'mode', value: 'plan', selection: 'auto' },
    { configId: 'switchAgent', value: 'codex' }, { configId: 'unknown', value: 'plan' },
    { ...model, safetyMode: 'auto' }, { ...model, sessionId: '' },
    { ...model, selection: { ...model.selection, value: 'other' } },
    { ...model, selection: { ...model.selection, extra: true } }
  ]) expect(policy(params)).toBe('confirm')
  expect(policy({ ...model, selection: { ...model.selection, targetHost: 'other' } })).toBe('deny')
})

it('requires explicit review and rejects nested routes without classifying chat text as a command', () => {
  for (const method of [
    'node.call',
    'node.manage',
    'worker.start',
    'worker.send',
    'task.unmerge',
    'daemon.plugins',
    'agent.plugins',
    'fake.newRpc',
    'workbench.resource',
    'hello',
    'sign',
    'constructor'
  ]) {
    expect(bridgePolicy(method, {})).toBe('deny')
  }
  for (const params of [
    { targetHost: 'peer' },
    { input: [{ method: 'node.call' }] },
    { data: { botId: '@' + 'b'.repeat(64) + '/bot' } },
    { targetNodeId: 'b' }
  ])
    expect(bridgePolicy('agent.sendTurn', params)).toBe('deny')
  expect(bridgePolicy('hub.manage', { action: 'setDirect', enabled: false })).toBe('allow')
  expect(bridgePolicy('hub.manage', { action: 'setDirect', enabled: true })).toBe('deny')
  expect(bridgePolicy('hub.manage', { action: 'revokeDevice' })).toBe('deny')
  expect(bridgePolicy('agent.create', { options: { safetyMode: 'bypass' } })).toBe('confirm')
  expect(bridgePolicy('settings.save', { config: { targetHost: 'other' } })).toBe('deny')
  for (const method of ['settings.save', 'agent.approve', 'agent.setConfig', 'bot.update'])
    expect(bridgePolicy(method, {})).toBe('confirm')
  for (const method of ['terminal.create', 'attachment.upload', 'attachment.read', 'agent.sendTurn'])
    expect(bridgePolicy(method, { content: 'node.call' })).toBe('allow')
})

it('limits tab recovery to this host, device and approval, with bounded retention', () => {
  vi.useFakeTimers()
  let saved = ''
  vi.stubGlobal('sessionStorage', {
    setItem: (_: string, text: string) => {
      saved = text
    },
    getItem: () => saved,
    removeItem: () => {
      saved = ''
    }
  })
  const device = 'b'.repeat(64)
  const open = (host = 'A', id = device, grant = 1) =>
    tabDrafts(host, id, grant, 'boot', Date.now() + 3600000)
  for (const other of [() => open('B'), () => open('A', 'c'.repeat(64)), () => open('A', device, 2)]) {
    const d = open()
    d.update('harbor.identity', 'secret')
    d.update('harbor.draft.x', 'x'.repeat(16385))
    expect(d.initial()).toEqual([])
    for (let i = 0; i < 12; i++) d.update('harbor.draft.' + i, 'private')
    expect(d.initial()).toHaveLength(10)
    d.stop()
    expect(other().initial()).toEqual([])
    expect(saved).toBe('')
  }
  const d = open()
  d.update('harbor.draft.x', 'unsent')
  vi.advanceTimersByTime(1800001)
  expect(saved).toBe('')
})

it('accepts only the two startup reads without optional paths, progress or refresh flags', () => {
  for (const [method, params] of [
    ['daemon.plugins', { action: 'status', businessVersion: 1 }],
    ['agent.plugins', { action: 'list' }]
  ] as const) {
    expect(bridgePolicy(method, params)).toBe('allow')
    for (const extra of [{ path: '/tmp' }, { progressOnly: true }, { registryUrl: 'https://invalid.test' }])
      expect(bridgePolicy(method, { ...params, ...extra })).toBe('deny')
  }
})

it('limits task approval bridge access to inspection and an explicit workbench decision', () => {
  expect(bridgePolicy('task.approval', { action: 'list', sessionId: 's' })).toBe('allow')
  expect(bridgePolicy('task.approval', { action: 'decide', decision: 'allow' })).toBe('confirm')
  expect(bridgePolicy('task.approval', { action: 'request' })).toBe('deny')
  expect(bridgePolicy('task.approval', null)).toBe('deny')
})

it('permits a single peer workbench hop and applies the inner policy without trusting routing fields', () => {
  const nodeId = 'b'.repeat(64)
  const peer = (method: string, params = {}) => ({ nodeId, input: { op: 'workbench', method, params } })
  const policy = (value: unknown) => bridgePolicy('node.call', value, 'a'.repeat(64))
  for (const method of ['bot.list', 'workspace.list', 'session.list', 'session.stop', 'task.list',
    'agent.catalog', 'agent.quota', 'agent.usage', 'agent.subscribe', 'agent.sendTurn', 'pty.write'])
    expect(policy(peer(method))).toBe('allow')
  for (const method of ['agent.approve', 'bot.update', 'agent.setConfig'])
    expect(policy(peer(method))).toBe('confirm')
  expect(policy(peer('agent.plugins', { action: 'list' }))).toBe('allow')
  const row = { scope: 'bot', id: 'bot_1', version: 1, values: { safetyMode: 'plan' } }
  for (const scope of ['bot', 'workspace', 'agent']) {
    expect(policy(peer('settings.save', { ...row, scope }))).toBe('confirm')
  }
  for (const change of [{ scope: 'global' }, { id: '' }, { id: '@' + nodeId + '/bot_1' },
    { version: -1 }, { values: { targetHost: nodeId } }, { values: { safetyMode: 'invalid' } }]) {
    expect(policy(peer('settings.save', { ...row, ...change }))).toBe('deny')
  }
  const request = peer('bot.list')
  for (const value of [
    null, { ...request, nodeId: 'peer' }, { ...request, nodeId: 'a'.repeat(64) },
    { ...request, channel: 'other' }, { ...request, input: { ...request.input, channel: 'other' } },
    { ...request, input: { ...request.input, op: 'delegate' } },
    peer('node.call', request), peer('node.manage'), peer('hub.manage', { action: 'setDirect', enabled: false }),
    peer('settings.save'), peer('agent.plugins', { action: 'install' }), peer('unknown'),
    peer('agent.subscribe', { sessionId: '@' + nodeId + '/wrong' }),
    peer('pty.write', { method: 'other' }), peer('bot.update', { nested: { targetHost: nodeId } })
  ]) expect(policy(value)).toBe('deny')
})

it('recognizes only typed session and assignee references on the connected task ledger', () => {
  const hostId = 'd'.repeat(64)
  const sessionId = '@' + hostId + '/s'
  const link = { action: 'link', id: 't', sessionId, sessionSnapshot: { hostId } }
  expect(bridgePolicy('task.change', link)).toBe('allow')
  expect(bridgePolicy('task.change', { action: 'create', fields: {
    title: 'Task', assigneeBotId: '@' + hostId + '/bot', sessionIds: [sessionId], sessionRefs: { [sessionId]: { hostId } }
  } })).toBe('allow')
  for (const value of [
    { ...link, sessionSnapshot: { hostId: 'other' } },
    { ...link, sessionId: '@' + hostId + '/' + sessionId }, { ...link, method: 'other' },
    { ...link, fields: { sessionRefs: { extra: { hostId } } } }
  ]) expect(bridgePolicy('task.change', value)).toBe('deny')
  expect(bridgePolicy('node.call', { nodeId: hostId, input: { op: 'workbench', method: 'task.change', params: link } })).toBe('deny')
})
