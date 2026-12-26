import { expect, it, vi } from 'vitest'
import { WorkbenchHost, type PanelDefinition, type Resource, type WorkbenchPlugin } from '../../../../frontend/workbench/internal/host.js'
import { emptyLayout, panelIds, place, visibleIds } from '../../../../frontend/workbench/internal/layout.js'

const a: Resource = { kind: 'workspace', workspaceId: 'a', title: 'A' }
const b: Resource = { kind: 'workspace', workspaceId: 'b', title: 'B' }
const pty: Resource = { ...a, kind: 'pty', sessionId: 'shell' }
const chat: Resource = { ...b, kind: 'structured', sessionId: 'agent' }
const panel = (id: string, kind: Resource['kind'] = 'workspace'): PanelDefinition => ({
  id, kind, commandId: id + '.open', menu: { id: id + '.menu', label: 'nav.workspaceViews' },
  load: async () => () => null
})
const plugin = (id: string, ...panels: PanelDefinition[]): WorkbenchPlugin =>
  ({ id, panels, label: 'nav.workspaceViews' })

it('registers contributions atomically and rejects duplicate IDs, foreign commands and unknown resources', () => {
  const report = vi.fn()
  const host = new WorkbenchHost(report)
  const first = panel('one')
  const second = panel('two')
  const tools = plugin('tools', first)
  host.start(tools)
  for (const invalid of [
    tools, plugin('other', second, first), plugin('other', second, second),
    plugin('other', { ...second, commandId: first.commandId }),
    plugin('other', { ...second, menu: first.menu })
  ]) expect(host.start(invalid)).toBeUndefined()
  const rollback = vi.fn()
  host.start({ ...plugin('other'), activate(scope) { scope.onDispose(rollback); throw Error('failed') } })
  expect(rollback).toHaveBeenCalledOnce()
  expect(report).toHaveBeenCalledTimes(6)
  expect(host.getSnapshot().owners).toHaveLength(1)
  host.start(plugin('other', second))
  host.sync('daemon', [a])
  const owner = host.getSnapshot().owners[0]!
  expect(host.execute(owner, second.commandId, a)).toBeUndefined()
  expect(host.execute(owner, first.commandId, b)).toBeUndefined()
  expect(host.getSnapshot().instances).toEqual([])
})

it('deduplicates in-flight opens, reuses one writer across plugins and preserves bindings across navigation', () => {
  const host = new WorkbenchHost()
  const load = vi.fn(panel('default').load)
  host.start(plugin('views', { ...panel('terminal', 'pty'), load }, panel('chat', 'structured'), panel('diff')))
  host.start(plugin('alternate', panel('shell', 'pty')))
  host.sync('daemon', [a, b, pty, chat])
  const [views, alternate] = host.getSnapshot().owners
  expect(load).not.toHaveBeenCalled()
  const terminal = host.openSession('shell')!
  expect(host.openSession('shell')).toBe(terminal)
  expect(host.execute(alternate!, 'shell.open', pty)).toBe(terminal)
  expect(load).toHaveBeenCalledOnce()
  const agent = host.openSession('agent')!
  expect(visibleIds(host.getSnapshot().layout)).toEqual([agent])
  const one = host.execute(views!, 'diff.open', a)!
  const two = host.execute(views!, 'diff.open', b)!
  host.sync('daemon', [b, a, chat, pty])
  expect(host.execute(views!, 'diff.open', a)).toBe(one)
  expect(host.getSnapshot().instances.map(i => [i.id, i.workspaceId]))
    .toEqual([[terminal, 'a'], [agent, 'b'], [one, 'a'], [two, 'b']])
  host.sync(null, [])
  expect(host.openSession('shell')).toBeUndefined()
  expect(host.getSnapshot().instances).toHaveLength(4)
  host.sync('daemon', [a, b, chat])
  expect(panelIds(host.getSnapshot().layout)).toEqual([agent, one, two])
  host.sync('other-daemon', [a, b, chat])
  expect(host.getSnapshot().layout).toEqual(emptyLayout())
})

it('emits local facts after the change and keeps the definition usable after closing or resetting', () => {
  const host = new WorkbenchHost()
  const released = vi.fn()
  host.start(plugin('views', { ...panel('chat', 'structured'), load: async scope => {
    scope.onDispose(released)
    return () => null
  } }))
  host.sync('daemon', [chat])
  const events: string[] = []
  const unsubscribe = host.onFact(event => {
    events.push(event.type + ':' + host.getSnapshot().instances.length)
  })
  const first = host.openSession('agent')!
  host.close(first)
  host.close(first)
  expect(events).toEqual(['opened:1', 'activated:1', 'visibilityChanged:1', 'layout.changed:1',
    'closed:0', 'visibilityChanged:0', 'layout.changed:0'])
  unsubscribe()
  expect(host.openSession('agent')).not.toBe(first)
  host.reset()
  expect(host.openSession('agent')).toBeTruthy()
  host.dispose()
  expect(released).toHaveBeenCalledTimes(3)
  expect(events).toHaveLength(7)
})

it('keeps other views usable after load failure, retries in place and ignores stale retries', async () => {
  const report = vi.fn(() => { throw Error('broken observer') })
  const host = new WorkbenchHost(report)
  const load = vi.fn(panel('diff').load).mockRejectedValueOnce(Error('chunk missing'))
  host.start(plugin('tools', { ...panel('diff'), load }))
  host.sync('daemon', [a, b])
  const owner = host.getSnapshot().owners[0]!
  const failedId = host.execute(owner, 'diff.open', a)
  const otherId = host.execute(owner, 'diff.open', b)
  await Promise.resolve()
  const [failed, healthy] = host.getSnapshot().instances
  expect(failed).toMatchObject({ id: failedId, phase: 'failed' })
  expect(healthy).toMatchObject({ id: otherId, phase: 'ready' })
  host.retry(failed!)
  host.retry(failed!)
  await Promise.resolve()
  expect(host.getSnapshot().instances[0]).toMatchObject({ id: failedId, phase: 'ready' })
  expect(host.getSnapshot().instances[1]).toBe(healthy)
  expect(load).toHaveBeenCalledTimes(3)
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ phase: 'load', pluginId: 'tools' }))
})

it('invalidates pending loads, late disposers and old owners across stop and restart', async () => {
  const host = new WorkbenchHost()
  const releaseLate = vi.fn()
  let resume!: () => void
  const pending = new Promise<void>(resolve => { resume = resolve })
  const load = vi.fn(panel('diff').load).mockImplementationOnce(async scope => {
    await pending
    scope.onDispose(releaseLate)
    return () => null
  })
  const tools = plugin('tools', { ...panel('diff'), load })
  const stop = host.start(tools)!
  host.sync('daemon', [a])
  const old = host.getSnapshot().owners[0]!
  host.execute(old, 'diff.open', a)
  stop()
  const stopAgain = host.start(tools)!
  stop()
  expect(host.execute(old, 'diff.open', a)).toBeUndefined()
  const fresh = host.execute(host.getSnapshot().owners[0]!, 'diff.open', a)
  resume()
  await pending
  await Promise.resolve()
  expect(releaseLate).toHaveBeenCalledOnce()
  expect(host.getSnapshot().owners).toHaveLength(1)
  expect(host.getSnapshot().instances).toMatchObject([{ id: fresh, phase: 'ready' }])
  stopAgain()
  expect(host.getSnapshot()).toEqual({ owners: [], layout: emptyLayout(), instances: [] })
})

it('retains moved views and isolates broken cleanups when stopping a plugin with several instances', () => {
  const report = vi.fn()
  const host = new WorkbenchHost(report)
  const released: string[] = []
  const stop = host.start({
    ...plugin('tools', { ...panel('diff'), load: async scope => {
      scope.onDispose(() => released.push('panel'))
      scope.onDispose(() => { throw Error('cleanup failed') })
      return () => null
    } }),
    activate: scope => scope.onDispose(() => released.push('plugin'))
  })!
  host.start(plugin('sessions', panel('terminal', 'pty')))
  host.sync('daemon', [a, b, pty])
  const owner = host.getSnapshot().owners[0]!
  const one = host.execute(owner, 'diff.open', a)!
  host.execute(owner, 'diff.open', b)
  const terminal = host.openSession('shell')!
  host.change(place(host.getSnapshot().layout, one, undefined, 'right'))
  const layout = host.getSnapshot().layout
  expect(layout.root?.kind).toBe('group')
  expect(visibleIds(layout)).toEqual([one])
  expect(panelIds(layout)).toHaveLength(3)
  expect(released).toEqual([])
  stop()
  stop()
  expect(report).toHaveBeenCalledTimes(2)
  expect(released).toEqual(['panel', 'panel', 'plugin'])
  expect(visibleIds(host.getSnapshot().layout)).toEqual([terminal])
  expect(host.openSession('shell')).toBe(terminal)
})

it('retires plugin-owned subscriptions, including definitions without panels', () => {
  const host = new WorkbenchHost()
  const observed = vi.fn()
  const stop = host.start({ ...plugin('observer'), activate: scope => scope.onFact(observed) })!
  host.start(plugin('chat', panel('view', 'structured')))
  host.sync('daemon', [chat])
  host.openSession('agent')
  expect(observed).toHaveBeenCalledWith(expect.objectContaining({ type: 'opened' }))
  stop()
  observed.mockClear()
  host.reset()
  expect(observed).not.toHaveBeenCalled()
})

it('restores multiple views of the same session while retaining only one PTY writer', () => {
  const cache = new Map<string, string>()
  vi.stubGlobal('window', { sessionStorage: {
    setItem: (k: string, v: string) => cache.set(k, v),
    getItem: (k: string) => cache.get(k)
  } })
  try {
    const terminalResource: Resource = { ...chat, kind: 'pty' }
    const makeHost = () => {
      const host = new WorkbenchHost()
      host.start(plugin('tools', panel('chat', 'structured'), panel('inspector', 'structured'),
        panel('terminal', 'pty'), panel('alternate', 'pty')))
      host.sync('boot', [chat, terminalResource])
      return host
    }
    const host = makeHost()
    const owner = host.getSnapshot().owners[0]!
    const first = host.openSession('agent')
    const inspector = host.execute(owner, 'inspector.open', chat)
    expect(inspector).not.toBe(first)
    expect(host.execute(owner, 'inspector.open', chat)).toBe(inspector)
    const terminal = host.execute(owner, 'terminal.open', terminalResource)
    expect(terminal).not.toBe(first)
    expect(host.execute(owner, 'alternate.open', terminalResource)).toBe(terminal)
    const restored = makeHost()
    expect(restored.getSnapshot().instances.map(i => i.id)).toEqual([first, inspector, terminal])
    restored.sync('boot', [terminalResource])
    expect(restored.getSnapshot().instances.map(i => i.id)).toEqual([terminal])
    restored.sync('boot', [chat, terminalResource])
    expect(restored.getSnapshot().instances.map(i => i.id)).toEqual([terminal])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('remembers each scope, focuses existing Workers and parks unrelated tabs in empty projects', () => {
  const host = new WorkbenchHost()
  host.start(plugin('views', panel('chat', 'structured')))
  const worker = { ...chat, tabScope: 'project:b' }
  const main = { ...chat, workspaceId: 'internal', sessionId: 'main', tabScope: 'bot:b' }
  const second = { ...main, sessionId: 'second' }
  const other = { ...main, sessionId: 'other', tabScope: 'bot:c' }
  host.sync('daemon', [worker, main, second, other])
  const id = host.openSession('agent')!
  host.selectScope('bot:b', 'main')
  const selected = host.openSession('second')!
  host.selectScope('bot:c')
  expect(host.openSession('agent')).toBe(id)
  expect(visibleIds(host.getSnapshot().layout)).toEqual([id])
  host.selectScope('project:empty')
  expect(visibleIds(host.getSnapshot().layout)).toEqual([])
  host.selectScope('bot:b', 'main')
  expect(visibleIds(host.getSnapshot().layout)).toEqual([selected])
  host.showScopeHome('bot:b')
  expect(visibleIds(host.getSnapshot().layout)).toEqual([])
  expect(host.getSnapshot().instances).toHaveLength(4)
  host.selectScope('bot:b')
  expect(visibleIds(host.getSnapshot().layout)).toEqual([selected])
  host.selectScope('bot:b', 'second', 'main')
  expect(visibleIds(host.getSnapshot().layout)).not.toEqual([selected])
  expect(host.getSnapshot().instances).toHaveLength(4)
  host.sync('daemon', [worker, other])
  expect(visibleIds(host.getSnapshot().layout)).toEqual([])
  host.selectScope('project:b')
  expect(visibleIds(host.getSnapshot().layout)).toEqual([id])
})

it('can close every Bot tab and reopen the same conversations', () => {
  const host = new WorkbenchHost()
  host.start(plugin('views', panel('chat', 'structured')))
  const main = { ...chat, tabScope: 'bot:a', sessionId: 'main', closable: true }
  const second = { ...chat, tabScope: 'bot:a', sessionId: 'second' }
  const other = { ...chat, tabScope: 'bot:b', sessionId: 'other', closable: true }
  host.sync('daemon', [other, main, second])
  host.openSession('other')
  const id = host.openSession('second')!
  host.closeTab(id)
  const home = host.getSnapshot().layout.focused!
  expect(host.openSession('main')).toBe(home)
  host.closeTab(home)
  expect(host.isDismissed('main')).toBe(true)
  expect(host.getSnapshot().layout.focused).toBeNull()
  expect(host.openSession('main')).toBeTruthy()
  expect(host.openSession('second')).toBeTruthy()
  expect(host.getSnapshot().instances).toHaveLength(3)
})

it('keeps closed project tabs out of scope navigation until explicitly reopened', () => {
  const host = new WorkbenchHost()
  host.start(plugin('views', panel('chat', 'structured')))
  const first = { ...chat, tabScope: 'project:a', closable: true }
  const second = { ...first, sessionId: 'second' }
  const third = { ...first, sessionId: 'third' }
  const other = { ...first, tabScope: 'project:b', sessionId: 'other' }
  host.sync('daemon', [first, second, third, other])
  host.openSession('other')
  const id = host.openSession('agent')!
  host.dismissLazyTab('second')
  host.closeTab(id)
  const current = host.getSnapshot().layout.focused!
  expect(host.getSnapshot().instances.find(i => i.id === current)?.sessionId).toBe('third')
  host.closeTab(current)
  expect(visibleIds(host.getSnapshot().layout)).toEqual([])
  host.selectScope('project:b')
  host.selectScope('project:a', 'agent')
  expect(visibleIds(host.getSnapshot().layout)).toEqual([])
  const reopened = host.openSession('second')!
  expect(visibleIds(host.getSnapshot().layout)).toEqual([reopened])
  expect(host.isDismissed('second')).toBe(false)
  expect(host.isDismissed('agent')).toBe(true)
})

it('persists hidden lazy and mounted tabs across reloads and daemon restarts', () => {
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key),
    setItem: (key: string, value: string) => saved.set(key, value)
  })
  try {
    const host = new WorkbenchHost()
    host.start(plugin('views', panel('chat', 'structured')))
    const first = { ...chat, tabScope: 'project:a', closable: true }
    const sessions = [first, { ...first, sessionId: 'second' }]
    host.sync('first', sessions)
    host.openSession('agent')
    host.toggleSessionTab('second')
    host.toggleSessionTab('agent')
    host.sync('second', sessions)
    expect(host.isDismissed('agent')).toBe(true)
    expect(host.isDismissed('second')).toBe(true)
    host.toggleSessionTab('agent')
    expect(host.isDismissed('agent')).toBe(false)
    host.openSession('second')
    host.sync('third', sessions)
    expect(host.isDismissed('second')).toBe(false)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('owns object view types until disposal and reserves native sessions for panel commands', () => {
  const host = new WorkbenchHost(vi.fn())
  const object = (id: string, kind: string) => ({
    ...plugin(id), objectViews: [{ kind, View: () => null }]
  })
  const dispose = host.start(object('notes', 'note'))!
  expect(host.start(object('duplicates', 'note'))).toBeUndefined()
  expect(host.start(object('reserved', 'pty'))).toBeUndefined()
  expect(host.getSnapshot().owners).toHaveLength(1)
  dispose()
  expect(host.start(object('replacement', 'note'))).toBeTypeOf('function')
  host.dispose()
})
