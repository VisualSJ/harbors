import { afterEach, expect, it, vi } from 'vitest'
import { buildLocalImagePreviewUrl, createProtocolClient, lanAccess, readInitialConnectionConfig, saveConnectionConfig } from '../../../../frontend/protocol-client/index.js'

afterEach(() => { vi.unstubAllGlobals() })

function browser(remote: boolean) {
  const location = new URL('https://192.168.10.1:9999/?ws=ws://127.0.0.1:9998&token=ignored')
  const memory = new Map([['harbor.token', 'local-credential'], ['harbor.wsUrl', 'ws://127.0.0.1:1234']])
  const storage = { getItem: vi.fn((key: string) => memory.get(key)), setItem: vi.fn() }
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', { isSecureContext: true, location })
  vi.stubGlobal('document', { querySelector: () => remote })
  return { storage, location }
}

it('keeps the LAN socket and previews on the serving origin and ignores local administrator settings', () => {
  const { storage } = browser(true)
  const config = readInitialConnectionConfig()
  expect(config).toEqual({ wsUrl: 'wss://192.168.10.1:9999/ws', token: 'paired-browser' })
  saveConnectionConfig({ wsUrl: 'ws://127.0.0.1', token: 'ignored' })
  expect(storage.getItem).not.toHaveBeenCalled()
  expect(storage.setItem).not.toHaveBeenCalled()
  expect(buildLocalImagePreviewUrl(config, '/tmp/ok.png')).toBe('https://192.168.10.1:9999/api/local-image?path=%2Ftmp%2Fok.png')
  expect(buildLocalImagePreviewUrl({ ...config, wsUrl: 'wss://elsewhere.test' }, '/a.png')).toBeNull()
})

it('refuses pairing and remote HELLO in an insecure context', async () => {
  browser(true)
  vi.stubGlobal('window', { isSecureContext: false })
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await expect(lanAccess('request', 'test')).rejects.toThrow('HTTPS')
  expect((await createProtocolClient().connect()).ok).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
})

it('does not forward saved credentials to URL overrides or external image servers', async () => {
  const { location } = browser(false)
  location.search = '?ws=ws://127.0.0.1:9998'
  expect(readInitialConnectionConfig()).toEqual({ wsUrl: 'ws://127.0.0.1:9998', token: '' })
  location.search = '?ws=ws://elsewhere.test&token=ignored'
  expect(readInitialConnectionConfig()).toEqual({ wsUrl: 'ws://127.0.0.1:1234', token: 'local-credential' })
  const external = { wsUrl: 'ws://elsewhere.test', token: 'ignored' }
  expect(buildLocalImagePreviewUrl(external, '/a.png')).toBeNull()
  expect((await createProtocolClient().connect(external)).ok).toBe(false)
})

it('keeps a launched workbench on its own origin across reloads without touching manual settings', () => {
  const { storage } = browser(false)
  const meta = { content: 'temporary' }
  const history = { replaceState: vi.fn() }
  const location = new URL('http://127.0.0.1:51000/open/once?ws=ws://localhost:9999&token=bad')
  const data = new Map<string, string>()
  vi.stubGlobal('window', { location, history })
  vi.stubGlobal('location', location)
  vi.stubGlobal('sessionStorage', { getItem: data.get.bind(data), setItem: data.set.bind(data) })
  vi.stubGlobal('document', { querySelector: (s: string) => s.includes('harbor-local') ? meta : null })
  const expected = { wsUrl: 'ws://127.0.0.1:51000/ws', token: 'temporary' }
  expect(readInitialConnectionConfig()).toEqual(expected)
  expect(history.replaceState).toHaveBeenCalledWith(null, '', '/')
  expect(meta.content).toBe('')
  expect(readInitialConnectionConfig()).toEqual(expected)
  expect(storage.getItem).not.toHaveBeenCalled()
  expect(storage.setItem).not.toHaveBeenCalled()
})

it.each([true, false])('transfers attachments with origin-specific credentials (LAN=%s)', async remote => {
  const { location } = browser(remote)
  location.search = ''
  const client = createProtocolClient()
  const file = new File(['hello'], '报告 test.txt', { type: 'text/plain' })
  const meta = { id: 'ref', kind: 'file', name: file.name, mimeType: file.type, size: 5 }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(meta, { status: 201 }))
    .mockResolvedValueOnce(new Response(file, { headers: {
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name)
    } }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', fetch)
  const controller = new AbortController()
  const signal = controller.signal
  expect(await client.uploadChatAttachment('s', file, { signal })).toEqual({ ok: true, value: meta })
  const url = (remote ? location.origin : 'http://127.0.0.1:1234') + '/api/sessions/s/attachments'
  const auth = remote ? {} : { Authorization: 'Bearer local-credential' }
  expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({
    method: 'POST', body: file, signal, redirect: 'error', cache: 'no-store',
    headers: { ...auth, 'X-Attachment-Name': encodeURIComponent(file.name), 'Content-Type': file.type }
  }))
  const loaded = await client.fetchChatAttachment('s', 'ref', { signal })
  expect(loaded).toMatchObject({ ok: true, value: { filename: file.name, contentType: file.type } })
  expect(loaded.ok && await loaded.value.blob.text()).toBe('hello')
  expect(fetch).toHaveBeenCalledWith(url + '/ref', expect.objectContaining({
    method: 'GET', signal: expect.any(AbortSignal), redirect: 'error', ...(remote ? { credentials: 'same-origin' } : { headers: auth })
  }))
  if (remote) expect(fetch.mock.calls[1]![1].headers).toBeUndefined()
  expect((await client.fetchChatAttachment('s', 'gone')).ok).toBe(false)
  fetch.mockResolvedValueOnce(new Response(null, { status: 413 }))
  expect(await client.uploadChatAttachment('s', file, { signal })).toMatchObject({
    ok: false, error: { details: { status: 413 } }
  })
  controller.abort()
  expect((await client.uploadChatAttachment('s', file, { signal })).ok).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('renews the same local workbench across tabs without using another home or the saved daemon token', () => {
  browser(false)
  const location = new URL('http://127.0.0.1:4310/open/once?token=ignored')
  const meta = { content: 'first', dataset: { scope: 'home-a' } }
  const shared = new Map([['harbor.token', 'admin']])
  const tab = new Map<string, string>()
  vi.stubGlobal('window', { location, history: { replaceState: vi.fn() } })
  vi.stubGlobal('location', location)
  vi.stubGlobal('document', { querySelector: (s: string) => s.includes('harbor-local') ? meta : null })
  vi.stubGlobal('sessionStorage', { getItem: tab.get.bind(tab), setItem: tab.set.bind(tab) })
  vi.stubGlobal('localStorage', { getItem: shared.get.bind(shared), setItem: shared.set.bind(shared) })
  expect(readInitialConnectionConfig()).toEqual({ wsUrl: 'ws://127.0.0.1:4310/ws', token: 'first' })
  tab.clear()
  expect(readInitialConnectionConfig().token).toBe('first')
  shared.set('harbor.local.home-a', 'renewed')
  expect(readInitialConnectionConfig().token).toBe('renewed')
  expect(tab.get('harbor.local')).toBe('renewed')
  meta.dataset.scope = 'home-b'
  expect(readInitialConnectionConfig().token).toBe('')
  expect(shared.get('harbor.token')).toBe('admin')
})

it('shares an attachment GET until both consumers cancel and never caches the response', async () => {
  browser(true)
  const client = createProtocolClient()
  const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
  }))
  vi.stubGlobal('fetch', fetch)
  const a = new AbortController()
  const b = new AbortController()
  const first = client.fetchChatAttachment('s', 'ref', { signal: a.signal })
  const second = client.fetchChatAttachment('s', 'ref', { signal: b.signal })
  await Promise.resolve()
  expect(fetch).toHaveBeenCalledOnce()
  const transport = fetch.mock.calls[0]![1].signal!
  a.abort()
  expect((await first).ok).toBe(false)
  expect(transport.aborted).toBe(false)
  b.abort()
  expect((await second).ok).toBe(false)
  expect(transport.aborted).toBe(true)
  fetch.mockResolvedValueOnce(new Response('first')).mockResolvedValueOnce(new Response('next'))
  for (const text of ['first', 'next']) {
    const result = await client.fetchChatAttachment('s', 'ref')
    expect(result.ok && await result.value.blob.text()).toBe(text)
  }
  expect(fetch).toHaveBeenCalledTimes(3)
})
