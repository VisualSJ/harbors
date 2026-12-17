import { afterEach, expect, it, vi } from 'vitest'
import { emptyLayout, maximize, panelIds, place, resize } from '../../../../frontend/workbench/internal/layout.js'
import { layoutStorageKey, loadLayout, saveLayout, type PanelRef } from '../../../../frontend/workbench/internal/persistence.js'

const connected = {
  state: 'connected',
  serverInfo: { authenticated: true, bootId: 'f64acfc1-4205-44d6-a115-96fe7fe7a2e6' }
}
const key = layoutStorageKey(connected)!
const chat = { id: 'a', panelId: 'chat', workspaceId: 'w1', sessionId: 's1' }
const pty = { id: 'b', panelId: 'terminal', workspaceId: 'w2', sessionId: 's2' }

function isPty(ref: PanelRef) { return ref.sessionId === pty.sessionId }

function newWindow() {
  const values = new Map<string, string>()
  vi.stubGlobal('window', {
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value)
    }
  })
  return values
}

afterEach(() => { vi.unstubAllGlobals() })

it('isolates windows and authenticated daemon boots, restoring only positions and identifiers', () => {
  const storage = newWindow()
  expect(key).toBeTruthy()
  expect(layoutStorageKey({ ...connected, state: 'disconnected' })).toBeNull()
  expect(layoutStorageKey({ ...connected, serverInfo: { ...connected.serverInfo, authenticated: false } })).toBeNull()
  expect(layoutStorageKey({ ...connected, serverInfo: { authenticated: true, bootId: 'ws://host/?token=secret' } })).toBeNull()
  const split = place(place(emptyLayout(), chat.id), pty.id, undefined, 'right')
  if (split.root?.kind !== 'split') throw new Error('Expected a split')
  const layout = resize(split, split.root.id, 0.37)
  const instances = [{ ...chat, draft: 'secret draft' }, { ...pty, output: 'secret output' }]
  const live = { ...maximize(layout, split.root.second.id), token: 'secret token' }
  saveLayout(key, live, instances)
  expect(storage.get(key)).not.toContain('secret')
  expect(loadLayout(key, () => true, isPty)).toEqual({ layout, instances: [chat, pty] })
  const restarted = layoutStorageKey({
    ...connected,
    serverInfo: { authenticated: true, bootId: '722137c2-ad67-46c0-9146-9292f6dda978' }
  })!
  expect(loadLayout(restarted, () => true, isPty)).toBeNull()
  newWindow()
  expect(loadLayout(key, () => true, isPty)).toBeNull()
})

it('filters unavailable definitions, deleted sessions, mismatched projects and duplicate resources', () => {
  const storage = newWindow()
  const refs = [chat, pty]
  const layout = refs.reduce((tree, ref) => place(tree, ref.id), emptyLayout())
  saveLayout(key, layout, refs)
  const cached = JSON.parse(storage.get(key)!)
  cached.instances.push(null, { ...pty, id: 'clone', panelId: 'second-terminal' },
    { ...pty, id: 'c', panelId: 'missing' }, { ...pty, id: 'd', workspaceId: 'w1' })
  cached.layout.root.tabs.unshift('c', 'd')
  cached.layout.root.tabs.push('clone')
  storage.set(key, JSON.stringify(cached))
  const accepts = (ref: PanelRef) =>
    ['terminal', 'second-terminal'].includes(ref.panelId) && ref.workspaceId === 'w2' && ref.sessionId === 's2'
  const result = loadLayout(key, accepts, isPty)!
  expect(result.instances).toEqual([pty])
  expect(panelIds(result.layout)).toEqual([pty.id])
  expect(result.layout.focused).toBe(pty.id)
  saveLayout(key, emptyLayout(), [])
  expect(loadLayout(key, accepts, isPty)).toEqual({ layout: emptyLayout(), instances: [] })
})

it('safely skips corrupt, incompatible and unavailable caches', () => {
  const storage = newWindow()
  for (const raw of ['{', '{"version":2,"layout":{},"instances":[]}', '{"version":1,"layout":null}']) {
    storage.set(key, raw)
    expect(loadLayout(key, () => true, isPty)).toBeNull()
  }
  vi.stubGlobal('window', { get sessionStorage() { throw new Error('Storage denied') } })
  expect(loadLayout(key, () => true, isPty)).toBeNull()
  expect(() => saveLayout(key, emptyLayout(), [])).not.toThrow()
})

it('keeps a deliberately empty selection when another project has open tabs', () => {
  newWindow()
  saveLayout(key, {...place(emptyLayout(),chat.id), focused:null}, [chat])
  const saved = loadLayout(key, () => true, isPty)
  expect(saved?.layout.focused).toBeNull()
  expect(saved?.instances).toEqual([chat])
})
