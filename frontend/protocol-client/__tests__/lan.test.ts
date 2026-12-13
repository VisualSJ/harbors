import { afterEach, expect, it, vi } from 'vitest'
import { buildLocalImagePreviewUrl, createProtocolClient, lanAccess, readInitialConnectionConfig, saveConnectionConfig } from '../index.js'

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
