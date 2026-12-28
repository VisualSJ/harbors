import { officialBrowserOrigin } from '@harbor/contracts'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, it, expect, vi } from 'vitest'
import { connectionService } from '../../../../frontend/state-connection/internal/rpc.js'
import {
  saveStoredHubTarget, getOrCreateBrowserDeviceSigner, resetHubClientMemoryForTests
} from '../../../../frontend/protocol-client/internal/hub-e2ee.js'

afterEach(() => {
  resetHubClientMemoryForTests()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([
  ['hub', '4001', 6], ['hub', '4005', 6], ['hub', 'hang', 6], ['hub', 'hidden', 0], ['hub', 'offline', 0],
  ['lan', 'network', 6], ['lan', '403', 1], ['lan', '404', 1], ['lan', 'hang', 6], ['lan', 'hidden', 0], ['lan', 'offline', 0]
] as const)('%s access with %s stops at %i actual transport starts', async (kind, fault, count) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const nodeId = '1'.repeat(64)
  const location = new URL(officialBrowserOrigin(nodeId))
  vi.stubGlobal('window', { location, isSecureContext: true })
  vi.stubGlobal('location', location)
  vi.stubGlobal('navigator', { onLine: fault !== 'offline', userAgent: 'fixture' })
  vi.stubGlobal('document', {
    hidden: fault === 'hidden',
    querySelector: (selector: string) => selector.includes('content="' + kind + '"') ? {} : null
  })
  const starts: number[] = []
  if (kind === 'hub') {
    vi.stubGlobal('indexedDB', new IDBFactory())
    for (const name of ['sessionStorage', 'localStorage']) {
      const data = new Map<string, string>()
      vi.stubGlobal(name, {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => data.set(key, value),
        removeItem: (key: string) => data.delete(key)
      })
    }
    saveStoredHubTarget({ nodeId, hubWsUrl: 'wss://' + location.host + '/ws', pairedAtMs: Date.now(), name: 'test' })
    await getOrCreateBrowserDeviceSigner()
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1
      readyState = 1
      onclose?: (event: { code: number, reason: string }) => void
      constructor() {
        starts.push(Date.now())
        if (fault !== 'hang') queueMicrotask(() => this.onclose?.({ code: Number(fault), reason: 'test' }))
      }
      close() { this.readyState = 3 }
    })
  } else {
    vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
      starts.push(Date.now())
      if (fault === 'hang') await new Promise((_, reject) => init.signal!.addEventListener('abort', reject))
      if (fault === 'network') throw Error('offline')
      return new Response(null, { status: Number(fault) })
    }))
  }
  const update = vi.fn()
  const watch = connectionService.watchAccess(update, vi.fn())
  try {
    await vi.advanceTimersByTimeAsync(600000)
    expect(starts).toHaveLength(count)
    if (count === 6) {
      expect(starts[5]! - starts[1]!).toBeLessThan(60000)
      expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }))
    }
    if (fault === '404') expect(update).toHaveBeenLastCalledWith({ stopped: true })
    if (fault === '403') expect(update).toHaveBeenLastCalledWith({ access: { state: 'denied' }, ended: false })
    watch.wake()
    await vi.advanceTimersByTimeAsync(1800000)
    expect(starts).toHaveLength(count)
    if (kind === 'lan') for (const [, init] of vi.mocked(fetch).mock.calls)
      expect(JSON.parse(String(init!.body))).toEqual({ action: 'status' })
  } finally { watch.dispose() }
})
