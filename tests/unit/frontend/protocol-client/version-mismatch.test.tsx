// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildPairUrl,
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  createProtocolCompatError,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  generateEd25519KeyPair,
  HUB_CAPABILITIES,
  nodeIdFromPublicKey,
  randomHex,
  WS_CLOSE_CODES,
  type RpcRequest
} from '@harbor/contracts'
import { setLocale } from '../../../../frontend/design-system/index.js'
import {
  HarborProtocolClient,
  isProtocolVersionMismatchError,
  resetHubClientMemoryForTests
} from '../../../../frontend/protocol-client/index.js'
import { hubBrowserAccess } from '../../../../frontend/protocol-client/internal/hub-e2ee.js'
import {
  DaemonAutostartSection as ConnectionPage,
  LanGate
} from '../../../../frontend/feature-connection/index.js'

const ZH_EXPECTED = '当前网页端与目标电脑协议版本不一致，请更新较旧一端后重试'

function flushMicrotasks(ticks = 6): Promise<void> {
  return new Promise((resolve) => {
    let remaining = ticks
    const step = () => {
      if (remaining-- <= 0) resolve()
      else queueMicrotask(step)
    }
    step()
  })
}

afterEach(() => {
  setLocale('zh')
  resetHubClientMemoryForTests()
  document.head.innerHTML = ''
  document.body.innerHTML = ''
  localStorage.clear()
  sessionStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('isProtocolVersionMismatchError', () => {
  it('detects Unsupported protocolVersion, transcriptVersion, Protocol mismatch, and close code 4002', () => {
    expect(isProtocolVersionMismatchError('Unsupported protocolVersion 2; expected 1')).toBe(true)
    expect(isProtocolVersionMismatchError('Incompatible host E2EE transcript version (got 1, expected 2); please upgrade the host daemon')).toBe(true)
    expect(isProtocolVersionMismatchError('Incompatible E2EE transcript version; please reload or upgrade')).toBe(true)
    expect(isProtocolVersionMismatchError('Protocol mismatch')).toBe(true)
    expect(isProtocolVersionMismatchError('Hub connection closed (4002): Protocol mismatch')).toBe(true)
    expect(isProtocolVersionMismatchError('Disconnected (code 4002)')).toBe(true)
    expect(isProtocolVersionMismatchError('4002')).toBe(true)
    expect(isProtocolVersionMismatchError('', WS_CLOSE_CODES.PROTOCOL_ERROR)).toBe(true)
    expect(isProtocolVersionMismatchError('Connection dropped', WS_CLOSE_CODES.PROTOCOL_ERROR)).toBe(true)
  })

  it('does not false-positive on unrelated errors or port numbers containing 4002', () => {
    expect(isProtocolVersionMismatchError('Hub connection closed (4001)')).toBe(false)
    expect(isProtocolVersionMismatchError('Unable to connect to ws://127.0.0.1:4002/ws')).toBe(false)
    expect(isProtocolVersionMismatchError('Authentication failed')).toBe(false)
    expect(isProtocolVersionMismatchError('')).toBe(false)
    expect(isProtocolVersionMismatchError(null)).toBe(false)
  })
})

describe('HarborProtocolClient & hubBrowserAccess version mismatch propagation', () => {
  it('sets versionMismatch=true only when hello returns structured compatError (ADR-0020)', async () => {
    let instance: FakeWs | undefined
    class FakeWs {
      static OPEN = 1
      static CONNECTING = 0
      readyState = 0
      binaryType = 'arraybuffer'
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null
      constructor() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        instance = this
        queueMicrotask(() => {
          this.readyState = 1
          this.onopen?.()
        })
      }
      send(raw: Uint8Array) {
        const decoder = new FrameDecoder()
        const decoded = decoder.push(raw)
        if (!decoded.ok) return
        const req = JSON.parse(new TextDecoder().decode(decoded.value[0]!.payload)) as RpcRequest
        const compatError = createProtocolCompatError({
          code: 'SECURITY_FLOOR_REJECTED',
          layer: 'rpc',
          localVersion: 1,
          remoteVersion: 2,
          upgradeTarget: 'local',
          message: 'Unsupported protocolVersion 2; expected 1'
        })
        const reply = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, {
          id: req.id,
          error: {
            code: 'INVALID_ARGUMENT',
            message: 'Unsupported protocolVersion 2; expected 1',
            details: { compatError }
          }
        })
        if (reply.ok) {
          queueMicrotask(() => this.onmessage?.({ data: reply.value }))
        }
      }
      close(code = 1000, reason = '') {
        this.readyState = 3
        queueMicrotask(() => this.onclose?.({ code, reason }))
      }
    }
    vi.stubGlobal('WebSocket', FakeWs)

    const client = new HarborProtocolClient({ wsUrl: 'ws://127.0.0.1:4311/ws', token: 'tok' })
    const res = await client.connect()
    expect(res.ok).toBe(false)
    expect(instance).toBeDefined()
    expect(client.getConnectionSnapshot().state).toBe('error')
    expect(client.getConnectionSnapshot().versionMismatch).toBe(true)
    expect(client.getConnectionSnapshot().error).toContain('Unsupported protocolVersion 2; expected 1')
  })

  it('does not infer versionMismatch from bare WS close code 4002 without structured compatError (ADR-0020)', async () => {
    let instance: FakeWs | undefined
    class FakeWs {
      static OPEN = 1
      static CONNECTING = 0
      readyState = 0
      binaryType = 'arraybuffer'
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null
      constructor() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        instance = this
      }
      send() {}
      close() {
        this.readyState = 3
      }
    }
    vi.stubGlobal('WebSocket', FakeWs)

    const client = new HarborProtocolClient({ wsUrl: 'ws://127.0.0.1:4311/ws', token: 'tok' })
    const connecting = client.connect()
    instance!.onclose?.({ code: WS_CLOSE_CODES.PROTOCOL_ERROR, reason: 'Protocol mismatch' })
    const res = await connecting
    expect(res.ok).toBe(false)
    expect(client.getConnectionSnapshot().state).toBe('disconnected')
    expect(client.getConnectionSnapshot().versionMismatch).toBeUndefined()
    expect(client.getConnectionSnapshot().compatError).toBeNull()
    expect(client.getConnectionSnapshot().error).toBe('Protocol mismatch')
  })

  it('surfaces transcriptVersion mismatch and close code 4002 detail in hubBrowserAccess', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    const hostKey = generateEd25519KeyPair()
    const hostId = nodeIdFromPublicKey(hostKey.publicKey)
    const pairUrl = buildPairUrl({
      baseUrl: 'https://hub.example.com',
      nodeId: hostId,
      inviteId: 'inv_ver_1',
      oneTimeSecret: randomHex(32),
      hubWsUrl: 'wss://hub.example.com/ws'
    })
    const parsed = new URL(pairUrl)
    vi.stubGlobal('location', {
      origin: parsed.origin,
      host: parsed.host,
      hostname: parsed.hostname,
      protocol: parsed.protocol,
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      href: pairUrl
    })

    // Case 1: transcriptVersion mismatch in e2ee.resp
    class TranscriptMismatchWs {
      static OPEN = 1
      static CONNECTING = 0
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null
      constructor() {
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.challenge',
              nonce: randomHex(16),
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: COMPAT_PROTOCOL_VERSION,
              capabilities: [...HUB_CAPABILITIES]
            })
          })
        })
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as { type: string; channelId?: string }
        if (msg.type === 'hub.auth_client') {
          queueMicrotask(() => {
            this.onmessage?.({ data: JSON.stringify({ type: 'hub.welcome', role: 'client', actorId: (msg as { clientId?: string }).clientId, compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: 1, wireVersion: 1, effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024 }) })
          })
        } else if (msg.type === 'hub.relay') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: hostId,
                channelId: msg.channelId,
                payload: {
                  kind: 'e2ee.resp',
                  transcriptVersion: 1,
                  compatTag: COMPAT_PROTOCOL_TAG,
                  protocolVersion: COMPAT_PROTOCOL_VERSION,
                  wireVersion: COMPAT_PROTOCOL_VERSION,
                  capabilities: [...CLIENT_CAPABILITIES],
                  responderNodeId: hostId,
                  responderPublicKey: hostKey.publicKey,
                  ephPublicKey: randomHex(32),
                  nonce: randomHex(32),
                  signature: randomHex(64),
                  canonicalHubKey: 'wss://hub.example.com/ws'
                }
              })
            })
          })
        }
      }
      close() {
        this.readyState = 3
      }
    }
    vi.stubGlobal('WebSocket', TranscriptMismatchWs)
    await expect(hubBrowserAccess('status')).rejects.toThrow(/transcript version \(got 1, expected 2\)/i)

    // Case 2: close code 4002 with reason preserved
    class Close4002Ws {
      static OPEN = 1
      static CONNECTING = 0
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null
      constructor() {
        queueMicrotask(() => {
          this.onclose?.({ code: 4002, reason: 'Incompatible E2EE transcript version' })
        })
      }
      send() {}
      close() {
        this.readyState = 3
      }
    }
    vi.stubGlobal('WebSocket', Close4002Ws)
    await expect(hubBrowserAccess('status')).rejects.toThrow(/4002.*Incompatible E2EE transcript version/)
  })
})

describe('Version mismatch friendly UI banners (zh & en)', () => {
  it('renders friendly Chinese and English guidance with raw detail in ConnectionPage', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const snapshot = {
      state: 'error' as const,
      wsUrl: 'wss://hub.example.com/ws',
      error: 'Unsupported protocolVersion 2; expected 1',
      versionMismatch: true,
      serverInfo: null
    }

    try {
      setLocale('zh')
      act(() => root.render(<ConnectionPage conn={snapshot} />))
      const zhBanner = container.querySelector('[data-testid="connection-version-mismatch-banner"]')
      expect(zhBanner).not.toBeNull()
      expect(zhBanner!.textContent).toContain(ZH_EXPECTED)
      expect(zhBanner!.textContent).toContain('Unsupported protocolVersion 2; expected 1')

      act(() => {
        setLocale('en')
        root.render(<ConnectionPage conn={snapshot} />)
      })
      const enBanner = container.querySelector('[data-testid="connection-version-mismatch-banner"]')
      expect(enBanner).not.toBeNull()
      expect(enBanner!.textContent).toContain('incompatible protocol versions')
      expect(enBanner!.textContent).toContain('Unsupported protocolVersion 2; expected 1')
    } finally {
      act(() => root.unmount())
    }
  })

  it('explains unavailable secure storage before any pairing request', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('indexedDB', undefined)
    vi.stubGlobal('isSecureContext', true)
    const ws = vi.fn()
    vi.stubGlobal('WebSocket', ws)
    const url = buildPairUrl({
      baseUrl: 'https://hub.example.com',
      nodeId: nodeIdFromPublicKey(generateEd25519KeyPair().publicKey),
      inviteId: 'inv_storage',
      oneTimeSecret: randomHex(32),
      hubWsUrl: 'wss://hub.example.com/ws'
    })
    window.history.replaceState(null, '', new URL(url).hash)
    document.head.innerHTML = '<meta name="harbor-access" content="hub">'
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      setLocale('zh')
      await act(async () => { root.render(<LanGate><div /></LanGate>) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(container.textContent).toContain('已暂停配对')
      act(() => setLocale('en'))
      expect(container.textContent).toContain('Pairing is paused')
      expect(ws).not.toHaveBeenCalled()
    } finally {
      act(() => root.unmount())
    }
  })

  it('renders friendly version mismatch banner in LanGate when E2EE handshake fails with 4002', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    const hostId = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
    const pairUrl = buildPairUrl({
      baseUrl: 'https://hub.example.com',
      nodeId: hostId,
      inviteId: 'inv_gate_4002',
      oneTimeSecret: randomHex(32),
      hubWsUrl: 'wss://hub.example.com/ws'
    })
    const parsed = new URL(pairUrl)
    window.history.replaceState(null, '', parsed.pathname + parsed.search + parsed.hash)
    document.head.innerHTML = '<meta name="harbor-access" content="hub">'

    class Close4002Ws {
      static OPEN = 1
      static CONNECTING = 0
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null
      constructor() {
        queueMicrotask(() => {
          this.onclose?.({ code: 4002, reason: 'Incompatible E2EE transcript version' })
        })
      }
      send() {}
      close() {
        this.readyState = 3
      }
    }
    vi.stubGlobal('WebSocket', Close4002Ws)

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    setLocale('zh')

    try {
      act(() => {
        root.render(
          <LanGate>
            <div data-testid="workbench">Workbench</div>
          </LanGate>
        )
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
        await flushMicrotasks()
      })

      const banner = container.querySelector('[data-testid="lan-version-mismatch-banner"]')
      expect(banner).not.toBeNull()
      expect(banner!.textContent).toContain(ZH_EXPECTED)
      expect(banner!.textContent).toContain('4002')
      expect(banner!.textContent).toContain('Incompatible E2EE transcript version')
    } finally {
      act(() => root.unmount())
    }
  })
})
