// @vitest-environment happy-dom
import { it, expect, vi, afterEach } from 'vitest'
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
it('accepts only the parent, isolates storage, routes links and cleans up failed modules', async () => {
  const child = { addEventListener: vi.fn() } as unknown as Window
  vi.stubGlobal('window', child)
  vi.stubGlobal('parent', {})
  const listen = vi.spyOn(document, 'addEventListener')
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('data:text/javascript,throw%20Error()')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  await import('../../../../frontend/protocol-client/internal/boot-loader.js')
  const receive = vi.mocked(child.addEventListener).mock.calls[0]![1] as unknown as (
    e: unknown
  ) => Promise<void>
  const p = { postMessage: vi.fn() },
    storage = { postMessage: vi.fn(), close: vi.fn(), onmessage: vi.fn() }
  await receive({ source: null })
  await receive({ source: parent, ports: [p] })
  expect(p.postMessage).not.toHaveBeenCalled()
  const replaceState = vi.fn()
  vi.stubGlobal('history', { replaceState })
  vi.stubGlobal('window', {})
  await receive({ source: parent, ports: [p, storage], data: { initial: [], files: [] } })
  vi.stubGlobal('window', child)
  listen.mockClear()
  revoke.mockClear()
  expect(replaceState).not.toHaveBeenCalled()
  p.postMessage.mockClear()
  await receive({
    source: parent,
    ports: [p, storage],
    data: {
      nodeId: 'host', route: '#/bot/b',
      linkKey: 'first',
      initial: [
        ['harbor.layout.x', 'layout'],
        ['harbor.draft.x', 'draft'],
        ['harbor.taskFlags.host', '[":1"]'],
        ['harbor.taskFlags.other', '[":2"]'],
        ['secret', 's']
      ],
      files: [new Uint8Array(), new Uint8Array()]
    }
  })
  expect(p.postMessage).toHaveBeenCalledWith('failed')
  expect(revoke).toHaveBeenCalledOnce()
  expect(replaceState).toHaveBeenCalledWith(null, '', 'about:srcdoc#/bot/b')
  const local = child.localStorage
  expect(local.getItem('secret')).toBeNull()
  expect(local.length).toBe(2)
  expect(child.__harborSession?.nodeId).toBe('host')
  expect(local.getItem('harbor.taskFlags.host')).toBe('[":1"]')
  expect(local.getItem('harbor.taskFlags.other')).toBeNull()
  local.setItem('harbor.taskFlags.other', '[]')
  local.setItem('harbor.taskFlags.host', '[":3"]')
  expect(storage.postMessage).toHaveBeenCalledExactlyOnceWith(['harbor.taskFlags.host', '[":3"]'])
  storage.postMessage.mockClear()
  expect(local.getItem(local.key(0)!)).toBe('draft')
  expect(local.key(3)).toBeNull()
  local.setItem('other', 'not persisted')
  local.setItem('harbor.draft.x', 'note')
  local.removeItem('harbor.draft.x')
  child.sessionStorage.clear()
  expect(storage.postMessage).toHaveBeenCalledTimes(3)
  const click = listen.mock.calls.find((c) => c[0] === 'click')![1] as (e: unknown) => void
  click({ target: null })
  click({ target: document.body })
  const a = document.createElement('a')
  a.href = 'https://example.invalid'
  a.target = '_blank'
  click({ target: a, preventDefault: vi.fn() })
  const aux = listen.mock.calls.find(c => c[0] === 'auxclick')![1] as (e: unknown) => void
  aux({ type: 'auxclick', button: 2, target: a, isTrusted: true })
  expect(storage.postMessage).toHaveBeenCalledTimes(3)
  aux({ type: 'auxclick', button: 1, target: a, isTrusted: true, preventDefault: vi.fn() })
  expect(storage.postMessage).toHaveBeenCalledTimes(4)
  click({ target: a, preventDefault: vi.fn(), isTrusted: true })
  expect(storage.postMessage).toHaveBeenLastCalledWith({ href: a.href, linkKey: 'first' })
  child.__harborSession!.save(new Blob(), 'x')
  expect(storage.postMessage).toHaveBeenCalledWith(expect.objectContaining({ name: 'x' }))
  const session = child.__harborSession!
  session.onTransport = vi.fn()
  storage.onmessage({ data: { type: 'resume' }, ports: [] })
  expect(session.onTransport).not.toHaveBeenCalled()
  storage.onmessage({ data: 'offline' })
  expect(session.onTransport).toHaveBeenCalledWith(false)
  const next = { postMessage: vi.fn(), onmessage: vi.fn() }
  const rpc = { postMessage: vi.fn() }
  storage.onmessage({ data: { type: 'resume', linkKey: 'next', negotiated: { wireVersion: 1 } }, ports: [rpc, next] })
  expect(storage.close).toHaveBeenCalledOnce()
  expect(next.postMessage).not.toHaveBeenCalled()
  next.onmessage({ data: 'syncTab' })
  expect(next.postMessage).toHaveBeenCalledWith({ type: 'tab', title: document.title, route: location.hash })
  expect(session.port).toBe(rpc)
  expect(session.negotiated?.wireVersion).toBe(1)
  expect(session.onTransport).toHaveBeenLastCalledWith(true)
  storage.onmessage({ data: 'offline' })
  expect(session.onTransport).toHaveBeenCalledTimes(2)
  local.setItem('harbor.draft.x', 'new')
  expect(next.postMessage).toHaveBeenCalledWith(['harbor.draft.x', 'new'])
  click({ target: a, preventDefault: vi.fn(), isTrusted: true })
  expect(storage.postMessage.mock.contexts.at(-1)).toBe(next)
  expect(storage.postMessage).toHaveBeenLastCalledWith({ href: a.href, linkKey: 'next' })
  next.onmessage({ data: 'offline' })
  expect(session.onTransport).toHaveBeenLastCalledWith(false)
})
