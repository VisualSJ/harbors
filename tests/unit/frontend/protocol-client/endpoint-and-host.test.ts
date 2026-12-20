import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildLocalImagePreviewUrl,
  fetchLocalImageBlobUrl,
  isAllowedEndpoint,
  readInitialConnectionConfig,
  saveConnectionConfig
} from '../../../../frontend/protocol-client/index.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

function stubStandaloneEnv(options: {
  href?: string
  storedWs?: string
  storedToken?: string
  hostConfig?: { wsUrl?: string; token?: string } | null
} = {}) {
  const location = new URL(options.href ?? 'http://127.0.0.1:4173/')
  const store = new Map<string, string>()
  if (options.storedWs !== undefined) store.set('harbor.wsUrl', options.storedWs)
  if (options.storedToken !== undefined) store.set('harbor.token', options.storedToken)

  const localStorageStub = {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, val: string) => {
      store.set(key, val)
    })
  }
  const history = { replaceState: vi.fn() }
  const windowStub = {
    location,
    history,
    isSecureContext: location.protocol === 'https:',
    __HARBOR_HOST__: options.hostConfig !== undefined
      ? { kind: 'electron', getConnectionConfig: () => options.hostConfig ?? null }
      : undefined
  }
  vi.stubGlobal('localStorage', localStorageStub)
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', windowStub)
  vi.stubGlobal('document', { querySelector: () => null })
  return { store, localStorageStub, history }
}

describe('protocol-client endpoint validation and host bridge', () => {
  it('validates loopback, private/CGNAT ws://, remote wss://, and rejects plaintext public ws:// or embedded credentials', () => {
    // Loopback
    expect(isAllowedEndpoint('ws://127.0.0.1:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('ws://127.0.1.5:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('ws://localhost:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('ws://[::1]:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('wss://localhost:4310/ws')).toBe(true)

    // Private RFC1918 & RFC6598 shared addresses (100.64.0.0/10)
    expect(isAllowedEndpoint('ws://10.0.0.8:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('ws://172.16.0.1:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('ws://172.31.255.1:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('ws://192.168.1.50:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('ws://100.64.0.1:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('ws://100.127.255.254:4310/ws')).toBe(true)

    // Out-of-range private/CGNAT must not use plaintext ws://
    expect(isAllowedEndpoint('ws://172.15.0.1:4310/ws')).toBe(false)
    expect(isAllowedEndpoint('ws://172.32.0.1:4310/ws')).toBe(false)
    expect(isAllowedEndpoint('ws://100.63.0.1:4310/ws')).toBe(false)
    expect(isAllowedEndpoint('ws://100.128.0.1:4310/ws')).toBe(false)

    // Public wss:// allowed, public ws:// rejected
    expect(isAllowedEndpoint('wss://harbor.example.com/ws')).toBe(true)
    expect(isAllowedEndpoint('wss://8.8.8.8:4310/ws')).toBe(true)
    expect(isAllowedEndpoint('ws://harbor.example.com/ws')).toBe(false)
    expect(isAllowedEndpoint('ws://8.8.8.8:4310/ws')).toBe(false)

    // Embedded credentials & wrong schemes rejected
    expect(isAllowedEndpoint('wss://user:pass@harbor.example.com/ws')).toBe(false)
    expect(isAllowedEndpoint('https://harbor.example.com/ws')).toBe(false)
    expect(isAllowedEndpoint('not-a-url')).toBe(false)
  })

  it('prioritizes window.__HARBOR_HOST__ over localStorage and URL query while preserving credential isolation', () => {
    // Host bridge overrides localStorage and URL query
    stubStandaloneEnv({
      href: 'http://127.0.0.1:4173/?ws=ws://127.0.0.1:9999/ws&token=query-tok',
      storedWs: 'ws://127.0.0.1:4310/ws',
      storedToken: 'stored-tok',
      hostConfig: { wsUrl: 'ws://127.0.0.1:5555/ws', token: 'electron-tok' }
    })
    expect(readInitialConnectionConfig()).toEqual({
      wsUrl: 'ws://127.0.0.1:5555/ws',
      token: 'electron-tok'
    })

    // Host bridge with new wsUrl only does not forward stale stored token
    stubStandaloneEnv({
      storedWs: 'ws://127.0.0.1:4310/ws',
      storedToken: 'stored-tok',
      hostConfig: { wsUrl: 'wss://remote.example.com/ws' }
    })
    expect(readInitialConnectionConfig()).toEqual({
      wsUrl: 'wss://remote.example.com/ws',
      token: ''
    })

    // Invalid hostConfig wsUrl is ignored, falling back to localStorage / default
    stubStandaloneEnv({
      storedWs: 'wss://remote.example.com/ws',
      storedToken: 'remote-tok',
      hostConfig: { wsUrl: 'ws://public.example.com/ws', token: 'bad-tok' }
    })
    expect(readInitialConnectionConfig()).toEqual({
      wsUrl: 'wss://remote.example.com/ws',
      token: 'remote-tok'
    })

    // Default endpoint when nothing is configured
    stubStandaloneEnv()
    expect(readInitialConnectionConfig()).toEqual({
      wsUrl: 'ws://127.0.0.1:4311/ws',
      token: ''
    })

    // URL ?ws= pointing to non-same-origin, non-loopback host MUST be rejected (even wss://)
    stubStandaloneEnv({
      href: 'http://127.0.0.1:4173/?ws=wss://attacker.example.com/ws&token=stolen-tok',
      hostConfig: { token: 'local-secret' }
    })
    expect(readInitialConnectionConfig()).toEqual({
      wsUrl: 'ws://127.0.0.1:4311/ws',
      token: 'local-secret'
    })

    // Loopback ?ws= is allowed, and hostToken MUST NOT leak to a URL query ?ws= target
    stubStandaloneEnv({
      href: 'http://127.0.0.1:4173/?ws=ws://127.0.0.1:9998/ws',
      hostConfig: { token: 'local-secret' }
    })
    expect(readInitialConnectionConfig()).toEqual({
      wsUrl: 'ws://127.0.0.1:9998/ws',
      token: ''
    })

    // Same-origin ?ws= is allowed (e.g. https://workbench.example.com/?ws=wss://workbench.example.com/ws)
    stubStandaloneEnv({
      href: 'https://workbench.example.com/?ws=wss://workbench.example.com/ws',
      storedWs: 'ws://127.0.0.1:4311/ws',
      storedToken: 'stored-tok'
    })
    expect(readInitialConnectionConfig()).toEqual({
      wsUrl: 'wss://workbench.example.com/ws',
      token: ''
    })

    // Cross-origin ?ws= on HTTPS page is rejected and does not adopt query token
    stubStandaloneEnv({
      href: 'https://workbench.example.com/?ws=wss://evil.example.com/ws&token=evil-tok',
      storedWs: 'wss://workbench.example.com/ws',
      storedToken: 'stored-tok'
    })
    expect(readInitialConnectionConfig()).toEqual({
      wsUrl: 'wss://workbench.example.com/ws',
      token: 'stored-tok'
    })

    // Host bridge with invalid wsUrl must NOT attach hostToken even without query override
    stubStandaloneEnv({
      hostConfig: { wsUrl: 'ws://public.invalid/ws', token: 'local-secret' }
    })
    expect(readInitialConnectionConfig()).toEqual({
      wsUrl: 'ws://127.0.0.1:4311/ws',
      token: ''
    })
  })

  it('persists remote wss:// config and fetches remote local images via Authorization header into Blob URLs', async () => {
    const { store } = stubStandaloneEnv()
    const remoteConfig = { wsUrl: 'wss://harbor.example.com/ws', token: 'secret-token' }

    saveConnectionConfig(remoteConfig)
    expect(store.get('harbor.wsUrl')).toBe('wss://harbor.example.com/ws')
    expect(store.get('harbor.token')).toBe('secret-token')

    // Plaintext public ws:// is never persisted
    saveConnectionConfig({ wsUrl: 'ws://harbor.example.com/ws', token: 'bad' })
    expect(store.get('harbor.wsUrl')).toBe('wss://harbor.example.com/ws')

    // buildLocalImagePreviewUrl never puts ?token= in any URL (loopback or remote must use Bearer fetch -> Blob URL)
    expect(buildLocalImagePreviewUrl(remoteConfig, '/tmp/a.png')).toBeNull()
    expect(
      buildLocalImagePreviewUrl({ wsUrl: 'ws://127.0.0.1:4310/ws', token: 'secret-token' }, '/tmp/a.png')
    ).toBeNull()

    // fetchLocalImageBlobUrl uses Authorization header without query token and converts to Blob URL
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      blob: async () => new Blob(['png-bytes'], { type: 'image/png' })
    })
    const createObjectURLMock = vi.fn().mockReturnValue('blob:https://harbor.example.com/uuid-1')
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: createObjectURLMock }))

    const blobUrl = await fetchLocalImageBlobUrl(remoteConfig, '/tmp/shot.png')
    expect(blobUrl).toBe('blob:https://harbor.example.com/uuid-1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe('https://harbor.example.com/api/local-image?path=%2Ftmp%2Fshot.png')
    expect(calledUrl).not.toContain('secret-token')
    expect(calledInit.headers).toEqual({ Authorization: 'Bearer secret-token' })

    // SVG image response is allowed for Blob <img> preview
    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'image/svg+xml; charset=utf-8' }),
      blob: async () => new Blob(['<svg/>'], { type: 'image/svg+xml' })
    })
    expect(await fetchLocalImageBlobUrl(remoteConfig, '/tmp/icon.svg')).toBe(
      'blob:https://harbor.example.com/uuid-1'
    )

    // Non-image Content-Type (e.g. text/html or application/javascript) and missing Content-Type are rejected
    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      blob: async () => new Blob(['<script>alert(1)</script>'], { type: 'text/html' })
    })
    expect(await fetchLocalImageBlobUrl(remoteConfig, '/tmp/evil.png')).toBeNull()

    fetchMock.mockResolvedValueOnce({
      ok: true,
      headers: new Headers(),
      blob: async () => new Blob(['unknown'])
    })
    expect(await fetchLocalImageBlobUrl(remoteConfig, '/tmp/unknown.png')).toBeNull()

    // Failed response returns null
    fetchMock.mockResolvedValueOnce({ ok: false, status: 401 })
    expect(await fetchLocalImageBlobUrl(remoteConfig, '/tmp/shot.png')).toBeNull()
  })
})
