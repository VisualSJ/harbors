import { afterEach, expect, it, vi } from 'vitest'
import { bridgePolicy } from '../../../../frontend/protocol-client/internal/bridge-policy.js'
import { tabDrafts } from '../../../../frontend/protocol-client/internal/boot-drafts.js'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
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
