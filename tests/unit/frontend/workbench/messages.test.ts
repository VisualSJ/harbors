import { DiagnosticBuffer } from '@harbor/contracts'
import { expect, it, vi } from 'vitest'
import { WorkbenchHost, workbenchResource,
  type PanelDefinition, type Resource, type WorkbenchPlugin } from '../../../../frontend/workbench/internal/host.js'
import type { WorkbenchMessages } from '../../../../frontend/workbench/internal/messages.js'

const a: Resource = { kind: 'workspace', workspaceId: 'a', title: 'Private project' }
const b: Resource = { kind: 'workspace', workspaceId: 'b', title: 'Other' }
const resources: Resource[] = [a, b, { ...a, kind: 'structured', sessionId: 'a1' },
  { ...b, kind: 'structured', sessionId: 'b1' }]
const panel = (id: string, kind: Resource['kind']): PanelDefinition => ({
  id: id + '.viewer', kind, commandId: id + '.open', menu: { id: id + '.menu', label: 'nav.workspaceViews' },
  load: async () => () => null
})
const plugin = (id: string, options: Partial<WorkbenchPlugin> = {}): WorkbenchPlugin =>
  ({ id, panels: [], label: 'nav.workspaceViews', ...options })
const chat = plugin('chat', {
  panels: [panel('chat', 'structured')], requests: ['diff.open'], subscribes: ['diff.opened']
})
const developer = plugin('developer', {
  panels: [panel('developer', 'workbench')], inspect: true
})
const diff = plugin('diff', {
  panels: [panel('diff', 'workspace')],
  allowedCallers: { 'diff.open': ['chat'] }, publishes: ['diff.opened'],
  handlers: {
    'diff.open': async ({ workspaceId }, context) => {
      const instanceId = await context.open('diff.open', { workspaceId })
      context.publish('diff.opened', { workspaceId, instanceId })
      return { instanceId }
    }
  }
})

function setup(provider = diff, diagnostics = new DiagnosticBuffer()) {
  const observe = vi.fn()
  const host = new WorkbenchHost(observe)
  host.configure(diagnostics)
  const stopChat = host.start(chat)!
  const stopDiff = host.start(provider)!
  host.sync('boot-a', resources)
  const id = host.openSession('a1')!
  const source = host.getSnapshot().instances.find(i => i.id === id)!
  const request = () => source.messages.request('diff.open', { workspaceId: 'a' })
  return { host, source, stopChat, stopDiff, request, diagnostics, observe }
}

function deferred() {
  let finish!: () => void
  const promise = new Promise<void>(resolve => { finish = resolve })
  return { promise, finish }
}

it('checks unique routes, known declarations, explicit callers and ownership before activating', () => {
  const { host, observe } = setup()
  const activate = vi.fn()
  const invalid = [
    { handlers: diff.handlers, allowedCallers: diff.allowedCallers },
    { requests: ['unknown'] },
    { subscribes: ['*'] },
    { publishes: ['diff.opened'] },
    { subscribes: ['diff.opened', 'diff.opened'] },
    { handlers: { 'workspace.list': vi.fn() } },
    { allowedCallers: { 'diff.open': ['chat'] } }
  ] as Partial<WorkbenchPlugin>[]
  for (const item of invalid) expect(host.start(plugin('invalid', { ...item, activate }))).toBeUndefined()
  expect(activate).not.toHaveBeenCalled()
  expect(observe).toHaveBeenCalledTimes(invalid.length)
  const empty = new WorkbenchHost(observe)
  expect(empty.start({ ...diff, allowedCallers: undefined })).toBeUndefined()
  expect(empty.start({ ...diff, allowedCallers: { 'diff.open': ['*'] } })).toBeUndefined()
  expect(empty.start({ ...diff, activate() {
    expect(empty.start(diff)).toBeUndefined()
  } })).toBeTypeOf('function')
  expect(empty.getSnapshot().owners).toHaveLength(1)
})

it('derives the caller, routes once to the bound project and refreshes a reused panel with a new trace', async () => {
  const handler = vi.fn(diff.handlers!['diff.open']!)
  const load = vi.fn(panel('diff', 'workspace').load)
  const { host, source, request, diagnostics } = setup({
    ...diff, handlers: { 'diff.open': handler }, panels: [{ ...diff.panels[0]!, load }]
  })
  const received = vi.fn()
  source.messages.subscribe('diff.opened', received)
  const other = host.openSession('b1')!
  const foreign = vi.fn()
  host.getSnapshot().instances.find(i => i.id === other)!.messages.subscribe('diff.opened', foreign)
  const { instanceId } = await request()
  expect(handler.mock.calls[0]![1].caller).toEqual({ pluginId: 'chat', instanceId: source.id })
  expect(Object.isFrozen(handler.mock.calls[0]![1].caller)).toBe(true)
  expect(handler.mock.calls[0]![1].signal.aborted).toBe(true)
  const first = host.getSnapshot().instances.find(i => i.id === instanceId)!
  expect(first).toMatchObject({ phase: 'ready', workspaceId: 'a' })
  expect(received).toHaveBeenCalledWith({ instanceId, workspaceId: 'a' }, expect.objectContaining({
    caller: { pluginId: 'diff' }, trace: expect.objectContaining({ traceId: first.trace!.traceId })
  }))
  expect(foreign).not.toHaveBeenCalled()
  expect(host.getSnapshot().layout.focused).toBe(instanceId)
  host.openSession('a1')
  expect(await request()).toEqual({ instanceId })
  const again = host.getSnapshot().instances.find(i => i.id === instanceId)!
  expect(host.getSnapshot().layout.focused).toBe(instanceId)
  expect(again.revision).toBe(first.revision)
  expect(again.trace?.traceId).not.toBe(first.trace?.traceId)
  expect(handler).toHaveBeenCalledTimes(2)
  expect(load).toHaveBeenCalledOnce()
  const rows = diagnostics.read().records.filter(row => row.trace.traceId === first.trace?.traceId)
  expect(rows.filter(row => row.name === 'diff.open').map(row => row.phase))
    .toEqual(['request', 'dispatched', 'committed', 'completed'])
  const [requested, dispatched, committed, completed] = rows.filter(row => row.name === 'diff.open')
  expect(requested).toMatchObject({ pluginId: expect.any(String), instanceId: source.id })
  expect(completed).toMatchObject({ pluginId: requested!.pluginId, instanceId: source.id })
  expect(dispatched!.pluginId).toBeTruthy()
  expect(dispatched!.pluginId).not.toBe(requested!.pluginId)
  expect(committed).toMatchObject({ pluginId: dispatched!.pluginId, instanceId })
  expect(first.trace?.parentSpanId).toBe(rows.find(row => row.phase === 'dispatched')!.trace.spanId)
  expect(rows.some(row => row.name === 'diff.opened' && row.phase === 'committed')).toBe(true)
  expect(JSON.stringify(rows)).not.toContain('Private project')
})

it('rejects forged metadata, unknown routes, wrong resource, undeclared caller and fake publications', async () => {
  const { host, source, request } = setup()
  const { messages } = source
  const forged = { workspaceId: 'a', caller: { pluginId: 'diff' } }
  await expect(messages.request('diff.open', forged)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  await expect(messages.request('diff.open', { workspaceId: 'b' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  // @ts-expect-error No protocol calls through the local workbench.
  await expect(messages.request('session.delete', {})).rejects.toMatchObject({ code: 'FORBIDDEN' })
  let denied!: WorkbenchMessages
  host.start(plugin('unknown', { requests: ['diff.open'], activate: scope => { denied = scope.messages } }))
  await expect(denied.request('diff.open', { workspaceId: 'a' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(() => denied.subscribe('diff.opened', vi.fn())).toThrow('FORBIDDEN')
  expect(() => messages.publish('diff.opened', { instanceId: source.id, workspaceId: 'a' })).toThrow('FORBIDDEN')
  expect(host.getSnapshot().instances).toHaveLength(1)
  const { instanceId } = await request()
  const provider = host.getSnapshot().instances.find(i => i.id === instanceId)!.messages
  expect(() => provider.publish('diff.opened', { workspaceId: 'b', instanceId })).toThrow('FORBIDDEN')
  await expect(provider.request('diff.open', { workspaceId: 'a' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
})

it('deduplicates the panel load but resolves each request once, after loading', async () => {
  const gate = deferred()
  const load = vi.fn(async () => { await gate.promise; return () => null })
  const { host, source, request } = setup({ ...diff, panels: [{ ...diff.panels[0]!, load }] })
  const applied = vi.fn()
  source.messages.subscribe('diff.opened', applied)
  const all = Promise.all([request(), request()])
  expect(load).toHaveBeenCalledOnce()
  expect(applied).not.toHaveBeenCalled()
  gate.finish()
  const [one, two] = await all
  expect(one).toEqual(two)
  expect(applied).toHaveBeenCalledTimes(2)
  expect(host.getSnapshot().instances.find(i => i.id === one.instanceId)?.phase).toBe('ready')
})

it('isolates sync and async observer errors and removes subscriptions on rollback, release and restart', async () => {
  const { host, request, source, observe } = setup()
  const rolledBack = vi.fn()
  const received = vi.fn()
  const listener = plugin('listener', {
    subscribes: ['diff.opened'],
    activate: ({ messages }) => {
      messages.subscribe('diff.opened', () => { throw Error('bad listener') })
      messages.subscribe('diff.opened', async () => { throw Error('async listener') })
      messages.subscribe('diff.opened', received)
    }
  })
  host.start({ ...listener, activate({ messages }) {
    messages.subscribe('diff.opened', rolledBack)
    throw Error('rollback')
  } })
  const stop = host.start(listener)!
  const cancelled = vi.fn()
  const off = source.messages.subscribe('diff.opened', cancelled)
  off()
  off()
  const removeBroken = host.subscribe(() => { throw Error('broken observer') })
  await request()
  removeBroken()
  expect(received).toHaveBeenCalledOnce()
  expect(rolledBack).not.toHaveBeenCalled()
  expect(cancelled).not.toHaveBeenCalled()
  expect(observe.mock.calls.filter(([e]) => e.pluginId === 'listener' && e.phase === 'listener')).toHaveLength(2)
  stop()
  await request()
  expect(received).toHaveBeenCalledOnce()
  host.start(listener)
  stop()
  await request()
  expect(received).toHaveBeenCalledTimes(2)
})

it.each(['close', 'stop caller', 'stop provider', 'disconnect', 'switch host'] as const)(
  'cancels an unresolved request on %s and refuses a late handler after restart',
  async reason => {
    const gate = deferred()
    const handler = vi.fn<NonNullable<NonNullable<WorkbenchPlugin['handlers']>['diff.open']>>(
      async (input, context) => { await gate.promise; return diff.handlers!['diff.open']!(input, context) }
    )
    const { host, source, request, stopChat, stopDiff, diagnostics } = setup({
      ...diff, handlers: { 'diff.open': handler }
    })
    const pending = request()
    switch (reason) {
      case 'close': host.close(source.id); break
      case 'stop caller': stopChat(); host.start(chat); break
      case 'stop provider': stopDiff(); host.start(diff); break
      case 'disconnect': host.sync(null, []); host.sync('boot-a', resources); break
      case 'switch host': host.sync('boot-b', resources); break
    }
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(handler.mock.calls[0]![1].signal.aborted).toBe(true)
    gate.finish()
    await Promise.resolve()
    await Promise.resolve()
    expect(host.getSnapshot().instances.some(i => i.panelId === 'diff.viewer')).toBe(false)
    expect(diagnostics.read().records.some(r => r.name === 'diff.open' && r.phase === 'dropped')).toBe(true)
    if (reason === 'close' || reason === 'stop caller' || reason === 'switch host') {
      await expect(request()).rejects.toMatchObject({ code: 'CANCELLED' })
      expect(() => source.messages.subscribe('diff.opened', vi.fn())).toThrow('CANCELLED')
    }
  }
)

it('fails closed on load error and never publishes success for failed or closed target', async () => {
  const gate = deferred()
  const load = vi.fn(diff.panels[0]!.load).mockRejectedValueOnce(Error('missing')).mockImplementationOnce(async () => {
    await gate.promise
    return () => null
  })
  const { host, source, request, stopDiff } = setup({ ...diff, panels: [{ ...diff.panels[0]!, load }] })
  const event = vi.fn()
  source.messages.subscribe('diff.opened', event)
  await expect(request()).rejects.toMatchObject({ code: 'HANDLER_FAILED' })
  const failed = host.getSnapshot().instances.find(i => i.phase === 'failed')!
  host.retry(failed)
  const pending = request()
  host.close(failed.id)
  await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
  gate.finish()
  stopDiff()
  await expect(request()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  expect(event).not.toHaveBeenCalled()
})

it('exposes bounded inspection metadata only to workbench inspect panels even without projects, and revokes stale handles', async () => {
  const host = new WorkbenchHost(vi.fn())
  expect(host.start({ ...developer, panels: [panel('bad-dev', 'structured')] })).toBeUndefined()
  host.start(developer)
  host.start(chat)
  host.sync('boot', [])
  const id = host.execute(host.getSnapshot().owners[0]!, 'developer.open', workbenchResource)!
  await Promise.resolve()
  const inspect = host.getSnapshot().instances[0]!.inspect!
  expect(inspect().panels).toEqual([{ id, pluginId: 'developer', subscriptions: 0, visible: true }])
  const stop = host.start(plugin('watcher', { subscribes: ['diff.opened'], activate({ onFact, messages }) {
    onFact(vi.fn())
    messages.subscribe('diff.opened', vi.fn())
  } }))!
  host.sync('boot', resources)
  const chatId = host.openSession('a1')!
  const item = host.getSnapshot().instances.find(i => i.id === chatId)!
  expect(item.inspect).toBeUndefined()
  const unsubscribe = item.messages.subscribe('diff.opened', vi.fn())
  expect(inspect().plugins).toContainEqual({ id: 'watcher', subscriptions: 2 })
  expect(inspect().panels).toEqual([{ id, pluginId: 'developer', subscriptions: 0, visible: false },
    { id: chatId, pluginId: 'chat', subscriptions: 1, visible: true }])
  stop()
  unsubscribe()
  expect(inspect().plugins.map(p => p.id)).not.toContain('watcher')
  expect(inspect().panels[1]!.subscriptions).toBe(0)
  host.sync(null, [])
  expect(() => inspect()).toThrow('FORBIDDEN')
})

it('does not let failed diagnostics block requests', async () => {
  const diagnostics = new DiagnosticBuffer()
  vi.spyOn(diagnostics, 'record').mockImplementation(() => { throw Error('observer offline') })
  const { request } = setup(diff, diagnostics)
  await expect(request()).resolves.toMatchObject({ instanceId: expect.any(String) })
})

it('validates a plugin-level caller and rejects forged results even for an authorized provider', async () => {
  const host = new WorkbenchHost()
  let commands!: WorkbenchMessages
  host.start({ ...chat, panels: [], activate({ messages }) { commands = messages } })
  const handler = vi.fn(diff.handlers!['diff.open']!)
    .mockResolvedValueOnce({ instanceId: '' })
  host.start({ ...diff, handlers: { 'diff.open': handler } })
  host.sync('boot', [a])
  await expect(commands.request('diff.open', { workspaceId: 'a' })).rejects.toMatchObject({ code: 'INVALID_RESULT' })
  await expect(commands.request('diff.open', { workspaceId: 'a' })).resolves.toMatchObject({ instanceId: expect.any(String) })
  expect(handler.mock.calls[1]![1].caller).toEqual({ pluginId: 'chat' })
})

it('bounds an uncooperative handler and rejects late operations without rolling back a committed panel', async () => {
  vi.useFakeTimers()
  try {
    const gate = deferred()
    const late = vi.fn()
    const { request, host, source, diagnostics } = setup({
      ...diff, handlers: {
        'diff.open': async (input, context) => {
          const instanceId = await context.open('diff.open', input)
          await gate.promise
          late(context.signal.aborted)
          context.publish('diff.opened', { ...input, instanceId })
          return { instanceId }
        }
      }
    })
    const delivered = vi.fn()
    source.messages.subscribe('diff.opened', delivered)
    const result = expect(request()).rejects.toMatchObject({ code: 'TIMEOUT' })
    await vi.advanceTimersByTimeAsync(15_000)
    await result
    expect(diagnostics.read().records.at(-1)).toMatchObject({ phase: 'failed', code: 'TIMEOUT' })
    gate.finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(late).toHaveBeenCalledWith(true)
    expect(delivered).not.toHaveBeenCalled()
    expect(host.getSnapshot().instances.some(i => i.panelId === 'diff.viewer')).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('cancels a handler waiting after its target has already loaded and been closed', async () => {
  const opened = deferred()
  const gate = deferred()
  const { request, host } = setup({
    ...diff, handlers: {
      'diff.open': async (input, context) => {
        const instanceId = await context.open('diff.open', input)
        opened.finish()
        await gate.promise
        return { instanceId }
      }
    }
  })
  const result = request()
  await opened.promise
  host.close(host.getSnapshot().layout.focused!)
  await expect(result).rejects.toMatchObject({ code: 'CANCELLED' })
  gate.finish()
})

it('redacts raw errors in the default observer, including async cleanup failures', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const host = new WorkbenchHost()
    const stop = host.start(plugin('private-plugin', { activate({ onDispose }) {
      onDispose(async () => { throw Error('secret cleanup payload') })
    } }))!
    host.start({ ...developer, panels: [panel('bad-dev', 'structured')] })
    stop()
    await Promise.resolve()
    expect(log.mock.calls).toEqual([['Workbench', 'register', 'UNAUTHORIZED'], ['Workbench', 'dispose', 'INTERNAL']])
  } finally {
    log.mockRestore()
  }
})

it('isolates rejected observer and cleanup promises without blocking other releases', async () => {
  const observe = vi.fn(async (_event: unknown) => { throw Error('observer offline') })
  const release = vi.fn()
  const host = new WorkbenchHost(observe)
  const stop = host.start(plugin('cleanup', { activate({ onDispose }) {
    onDispose(release)
    onDispose(async () => { throw Error('async cleanup') })
  } }))!
  stop()
  expect(release).toHaveBeenCalledOnce()
  await Promise.resolve()
  expect(observe).toHaveBeenCalledWith(expect.objectContaining({ phase: 'dispose' }))
  expect(host.getSnapshot().owners).toHaveLength(0)
})

it('binds settings pages to their registered owner and releases them on disable', async () => {
  const host = new WorkbenchHost(() => {})
  const open = vi.fn(() => ({ instanceId: 'harbor.settings' }))
  host.start(plugin('harbor.settings', {
    allowedCallers: { 'settings.open': ['terminal', 'other'] }, handlers: { 'settings.open': open }
  }))
  const section = { id: 'terminal', offline: true, label: 'nav.terminal', group: 'device', Page: () => null } as const
  const stop = host.start(plugin('terminal', { settings: [section], requests: ['settings.open'] }))
  expect(host.start(plugin('duplicate', { settings: [section] }))).toBeUndefined()
  host.start(plugin('other', { requests: ['settings.open'] }))
  await expect(host.requestSettings('other', { section: 'terminal' })).rejects.toMatchObject({code:'FORBIDDEN'})
  await host.requestSettings('terminal', { section: 'terminal' })
  expect(open).toHaveBeenCalledOnce()
  stop!()
  await expect(host.requestSettings('terminal', { section: 'terminal' })).rejects.toMatchObject({code:'UNAVAILABLE'})
  expect(host.start(plugin('new-owner', { settings: [section] }))).toBeTypeOf('function')
  host.dispose()
})

it('gives only registered inspection settings a live metadata reader, without opening a panel', () => {
  const host = new WorkbenchHost(vi.fn())
  const section = { id: 'diagnostics', group: 'service', label: 'dev.title', Page: () => null } as const
  const stop = host.start(plugin('diagnostic', { settings: [section], inspect: true }))!
  host.start(plugin('other', { settings: [{ ...section, id: 'other-page' }] }))
  host.sync('boot', [])
  const [dev, other] = host.getSnapshot().owners
  const inspect = host.settingsFor(dev!)[0]!.inspect!
  expect(host.settingsFor(other!)[0]!.inspect).toBeUndefined()
  expect(inspect().plugins.map(p => p.id)).toEqual(['diagnostic', 'other'])
  expect(inspect().panels).toEqual([])
  host.sync(null, [])
  expect(() => inspect()).toThrow('FORBIDDEN')
  host.sync('boot', [])
  stop()
  expect(() => inspect()).toThrow('FORBIDDEN')
})
