import { it, expect, vi, afterEach } from 'vitest'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { createHash } from 'node:crypto'
import { download } from '../../../../frontend/protocol-client/internal/boot-cache.js'
import { forgetDrafts, quarantineDrafts, tabDrafts } from '../../../../frontend/protocol-client/internal/boot-drafts.js'
import { bridgePolicy } from '../../../../frontend/protocol-client/internal/bridge-policy.js'
import { portSocket } from '../../../../frontend/protocol-client/internal/port.js'
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
it('commits two most recently verified versions atomically and rejects malformed chunks', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  const id = 'a'.repeat(64)
  let version = '1',
    data: unknown = 'YWJj'
  const files = ['app.js', 'app.css'].map((name) => ({
    name,
    size: 3,
    digest: createHash('sha256').update('abc').digest('hex')
  }))
  const get = () =>
    download(id, async (q) => {
      const { index, manifest } = q as { index: number; manifest: boolean }
      return manifest ? { nodeId: id, files, version } : { index, offset: 0, data }
    })
  for (data of [null, 'x', 'YQ==']) await expect(get()).rejects.toThrow('integrity')
  data = 'YWJj'
  for (version of ['1', '2', '3']) expect(await get()).toMatchObject({ saved: true, transferred: 6 })
  version = '2'
  const mounted = await get()
  expect(mounted.transferred).toBe(0)
  const manifestOnly = vi.fn(async () => ({ nodeId: id, files, version }))
  const resumed = await download(id, manifestOnly, mounted.key)
  expect(resumed.files).toEqual([])
  expect(manifestOnly).toHaveBeenCalledOnce()
  version = '1'
  const put = IDBObjectStore.prototype.put
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, v, k) {
    const r = put.call(this, v, k)
    queueMicrotask(() => this.transaction.abort())
    return r
  })
  expect(await get()).toMatchObject({ saved: false, transferred: 6 })
  version = '3'
  expect((await get()).transferred).toBe(0)
})
it('restores layout under new boot id and clears failed or expired entries', () => {
  vi.useFakeTimers()
  let raw = ''
  vi.stubGlobal('sessionStorage', {
    getItem: () => raw,
    setItem: (_: string, s: string) => {
      raw = s
    },
    removeItem: () => {
      raw = ''
    }
  })
  const open = (id = 'a', token = 1) => tabDrafts('host', 'a'.repeat(64), token, id, Date.now() + 10000)
  const a = open()
  a.update('harbor.taskFlags.host', '[":2",":1"]')
  a.update('harbor.taskFlags.other', '[":9"]')
  a.update('harbor.layout.a', 'panel')
  a.update('harbor.layout.a.navigation', 'chat')
  a.update('harbor.draft.a', 'text')
  a.update('harbor.draft.a', null)
  a.update('harbor.draft.' + 'x'.repeat(512), 'ignored')
  a.stop()
  const b = open('b')
  expect(b.initial()).toEqual([
    ['harbor.taskFlags.host', '[":2",":1"]'],
    ['harbor.layout.b', 'panel'],
    ['harbor.layout.b.navigation', 'chat']
  ])
  b.stop()
  const disabled = open('x', 0)
  disabled.update('harbor.draft.x', 'text')
  expect(disabled.initial()).toEqual([])
  vi.stubGlobal('sessionStorage', undefined)
  const d = open()
  d.update('harbor.draft.x', 'test')
  expect(d.initial()).toHaveLength(1)
  expect(bridgePolicy(null, {})).toBe('deny')
  expect(bridgePolicy('session.list', JSON.parse('['.repeat(26) + '0' + ']'.repeat(26)))).toBe('deny')
})
it('ports enforce readiness and ordered binary writes', async () => {
  expect(portSocket()).toBeUndefined()
  const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: vi.fn() }
  vi.stubGlobal('window', { __harborSession: { port, onTransport: vi.fn() } })
  const socket = portSocket()!
  expect(() => socket.send(new Uint8Array())).toThrow('Closed')
  socket.onopen = vi.fn()
  socket.onmessage = vi.fn()
  await Promise.resolve()
  expect(socket.onopen).toHaveBeenCalled()
  socket.send(new ArrayBuffer(2))
  socket.send(new Uint8Array(3))
  port.onmessage({ data: 2 })
  expect(socket.onmessage).toHaveBeenCalledWith({ data: 2 })
  expect(port.postMessage.mock.calls[0]![0].resumable).toBe(true)
  expect(port.postMessage.mock.calls[1]![0].resumable).toBeUndefined()
  expect(port.postMessage.mock.calls[1]![0].seq).toBe(2)
  socket.close()
  const next = portSocket()!
  next.close()
  await Promise.resolve()
  expect(next.readyState).toBe(3)
})
it('upgrades the legacy cache without deleting its store', async () => {
  const db = new IDBFactory()
  vi.stubGlobal('indexedDB', db)
  await new Promise<void>((resolve) => {
    const open = db.open('harbor-workbench-v1', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('versions')
    open.onsuccess = () => {
      open.result.close()
      resolve()
    }
  })
  const id = 'c'.repeat(64)
  const files = ['app.js', 'app.css'].map((name) => ({ name, size: 3, digest: 'f'.repeat(64) }))
  await expect(download(id, async () => ({ nodeId: id, version: '1', files }))).rejects.toThrow('integrity')
  expect((await db.databases())[0]?.version).toBe(2)
})
it('treats denied cache access as optional, never as verified content', async () => {
  const id = 'a'.repeat(64)
  const files = ['app.js', 'app.css'].map((name) => ({
    name,
    size: 3,
    digest: createHash('sha256').update('abc').digest('hex')
  }))
  vi.stubGlobal('indexedDB', {
    open() {
      const req = { onerror: vi.fn() }
      queueMicrotask(() => req.onerror())
      return req
    }
  })
  const result = await download(id, async (q) => {
    const { manifest, index } = q as { manifest: boolean; index: number }
    return manifest ? { nodeId: id, version: '1', files } : { index, offset: 0, data: 'YWJj' }
  })
  expect(result).toMatchObject({ saved: false, transferred: 6 })
})

it('hands expiry from the unauthenticated page to the active grant without extending or duplicating timers', () => {
  vi.useFakeTimers()
  let raw: string | null = null
  const write = vi.fn((_: string, value: string) => { raw = value })
  vi.stubGlobal('sessionStorage', {
    getItem: () => raw,
    setItem: write,
    removeItem: () => { raw = null }
  })
  const open = () => tabDrafts('host', 'b'.repeat(64), 1, 'boot', Date.now() + 60000)
  const before = open()
  before.update('harbor.draft.a', 'text')
  before.stop()
  write.mockClear()
  quarantineDrafts()
  vi.advanceTimersByTime(20000)
  expect(write).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(1)
  const after = open()
  expect(after.initial()).toEqual([['harbor.draft.a', 'text']])
  expect(vi.getTimerCount()).toBe(1)
  vi.advanceTimersByTime(40001)
  expect(after.initial()).toEqual([])
  expect(raw).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  after.update('harbor.draft.b', 'unsent')
  after.stop()
  quarantineDrafts()
  expect(vi.getTimerCount()).toBe(1)
  forgetDrafts()
  expect(vi.getTimerCount()).toBe(0)
  expect(raw).toBeNull()
})

it('limits plain text to the same grant across refresh, re-pairing and revocation', () => {
  let raw: string | null = null
  vi.stubGlobal('sessionStorage', {
    getItem: () => raw,
    setItem: (_: string, value: string) => { raw = value },
    removeItem: () => { raw = null }
  })
  const open = (grant: number, boot: string) => tabDrafts('host', 'a'.repeat(64), grant, boot, Date.now() + 60000)
  const first = open(1, 'old')
  first.update('harbor.draft.s', 'unsent')
  first.update('harbor.taskFlags.host', '[":1"]')
  first.update('harbor.draft.attachment', { path: 'private' })
  first.stop()
  const refreshed = open(1, 'new')
  expect(refreshed.initial()).toEqual([['harbor.draft.s', 'unsent'], ['harbor.taskFlags.host', '[":1"]']])
  refreshed.stop()
  const paired = open(2, 'new')
  expect(paired.initial()).toEqual([])
  paired.update('harbor.draft.s', 'later')
  paired.stop()
  forgetDrafts()
  expect(open(2, 'new').initial()).toEqual([])
})
