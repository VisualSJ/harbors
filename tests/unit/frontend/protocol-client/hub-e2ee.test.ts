import { afterEach, expect, it, vi } from 'vitest'
import {
  buildPairUrl,
  canonicalizeE2eeCapabilities,
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeE2eeTranscriptHash,
  createE2eeChannel,
  decodeJsonPayload,
  deriveE2eeSessionKeys,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  HUB_CAPABILITIES,
  nodeIdFromPublicKey,
  PROTOCOL_VERSION,
  randomHex,
  RPC_METHOD,
  SERVER_CAPABILITIES,
  signE2eeTranscript,
  type E2eeChannel,
  type RpcRequest
} from '@harbor/contracts'
import {
  buildLocalImagePreviewUrl,
  cancelActiveHubPairing,
  consumePairFragmentFromLocation,
  createProtocolClient,
  fetchLocalImageBlobUrl,
  isHubClient,
  isLanClient,
  listStoredHubTargets,
  readInitialConnectionConfig,
  readStoredHubTarget,
  removeStoredHubTarget,
  requestHubHostPicker,
  resetHubClientMemoryForTests,
  resolveHubEndpointConfig,
  saveStoredHubTarget,
  selectHubTarget
} from '../../../../frontend/protocol-client/index.js'
import {
  createHubE2eeSocket,
  hubBrowserAccess
} from '../../../../frontend/protocol-client/internal/hub-e2ee.js'

afterEach(() => {
  resetHubClientMemoryForTests()
  vi.unstubAllGlobals()
})

it('consumes #pair hash fragments on plain LAN HTTP, scrubs the URL bar, and blocks plaintext /api/local-image side-channels', async () => {
  const hostKey = generateEd25519KeyPair()
  const nodeId = nodeIdFromPublicKey(hostKey.publicKey)
  const secret = randomHex(32)
  const pairHref = buildPairUrl({
    baseUrl: 'http://192.168.1.50:8787',
    nodeId,
    inviteId: 'inv_abcdefgh1234',
    oneTimeSecret: secret
  })
  const loc = new URL(pairHref)
  const replaceState = vi.fn((_state: unknown, _title: string, nextUrl: string) => {
    loc.hash = ''
    loc.pathname = nextUrl
  })
  const localData = new Map<string, string>()
  const sessionData = new Map<string, string>()

  vi.stubGlobal('location', loc)
  vi.stubGlobal('window', { isSecureContext: false, location: loc, history: { replaceState } })
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => localData.get(k) ?? null,
    setItem: (k: string, v: string) => localData.set(k, v),
    removeItem: (k: string) => localData.delete(k)
  })
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => sessionData.get(k) ?? null,
    setItem: (k: string, v: string) => sessionData.set(k, v),
    removeItem: (k: string) => sessionData.delete(k)
  })
  vi.stubGlobal('document', {
    querySelector: (sel: string) => (sel.includes('content="hub"') ? {} : null)
  })

  expect(isHubClient()).toBe(true)
  expect(isLanClient()).toBe(true)

  const consumed = consumePairFragmentFromLocation()
  expect(consumed).toMatchObject({
    nodeId,
    inviteId: 'inv_abcdefgh1234',
    oneTimeSecret: secret,
    hubWsUrl: 'ws://192.168.1.50:8787/ws'
  })
  // Secret #pair fragment MUST be scrubbed immediately from URL history!
  expect(replaceState).toHaveBeenCalledWith(null, '', '/')

  const cfg = readInitialConnectionConfig()
  expect(cfg).toEqual({ wsUrl: 'ws://192.168.1.50:8787/ws', token: 'e2ee-paired-browser' })

  // Zero plaintext HTTP image URLs or fetches over Hub E2EE!
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  expect(buildLocalImagePreviewUrl(cfg, '/workspace/diagram.png')).toBeNull()
  expect(await fetchLocalImageBlobUrl(cfg, '/workspace/diagram.png')).toBeNull()
  expect(fetchSpy).not.toHaveBeenCalled()
})

it('completes Hub E2EE hello without /integrity-manifest.json and tolerates legacy daemon frontendIntegrity payloads', async () => {
  const hostKey = generateEd25519KeyPair()
  const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
  const loc = new URL('https://relay.itharbors.com/')
  const localData = new Map<string, string>()
  const sessionData = new Map<string, string>()

  vi.stubGlobal('location', loc)
  vi.stubGlobal('window', { isSecureContext: true, location: loc })
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => localData.get(k) ?? null,
    setItem: (k: string, v: string) => localData.set(k, v),
    removeItem: (k: string) => localData.delete(k)
  })
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => sessionData.get(k) ?? null,
    setItem: (k: string, v: string) => sessionData.set(k, v),
    removeItem: (k: string) => sessionData.delete(k)
  })
  vi.stubGlobal('document', {
    querySelector: (sel: string) => (sel.includes('content="hub"') ? {} : null)
  })

  const fetchSpy = vi.fn(async () => new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', fetchSpy)

  saveStoredHubTarget({
    nodeId: targetNodeId,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
    pairedAtMs: 1_000,
    name: 'Home Mac'
  })

  async function runHandshakeCase(extraHelloFields: Record<string, unknown>) {
    resetHubClientMemoryForTests()
    const decoder = new FrameDecoder()
    let responderChannel: E2eeChannel | null = null
    let clientActorId = ''

    class FakeE2eeDaemonHubWs {
      static OPEN = 1
      static CONNECTING = 0
      readyState = 1
      closed = false
      closeCode?: number
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null

      constructor() {
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.challenge',
              nonce: randomHex(16),
              serverTimeMs: Date.now(),
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: COMPAT_PROTOCOL_VERSION,
              capabilities: [...HUB_CAPABILITIES]
            })
          })
        })
      }

      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>
        if (msg.type === 'hub.auth_client') {
          clientActorId = msg.clientId as string
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.welcome',
                compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
                effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024,
                connectionId: 'hc_hello',
                actorId: clientActorId,
                role: 'client',
                serverTimeMs: Date.now()
              })
            })
          })
          return
        }
        if (msg.type !== 'hub.relay') return
        const payload = msg.payload as Record<string, unknown>
        const channelId = msg.channelId as string
        if (payload.kind === 'e2ee.init') {
          const respEph = generateX25519KeyPair()
          const respNonce = randomHex(32)
          const initiatorPublicKey = payload.initiatorPublicKey as string
          const initiatorId = nodeIdFromPublicKey(initiatorPublicKey)
          const effectiveCaps = canonicalizeE2eeCapabilities(
            SERVER_CAPABILITIES.filter((c) => CLIENT_CAPABILITIES.includes(c as (typeof CLIENT_CAPABILITIES)[number]))
          )
          const canonicalHubKey = 'wss://relay.itharbors.com/ws'
          const transcriptHash = computeE2eeTranscriptHash({
            version: 2,
            initiatorId,
            initiatorPublicKey,
            initiatorEphPublicKey: payload.ephPublicKey as string,
            initiatorNonce: payload.nonce as string,
            responderNodeId: targetNodeId,
            responderPublicKey: hostKey.publicKey,
            responderEphPublicKey: respEph.publicKey,
            responderNonce: respNonce,
            initiatorKind: 'device',
            channelId,
            inviteId: typeof payload.inviteId === 'string' ? payload.inviteId : undefined,
            canonicalHubKey,
            compatTag: COMPAT_PROTOCOL_TAG,
            wireVersion: COMPAT_PROTOCOL_VERSION,
            effectiveCapabilities: effectiveCaps
          })
          const signature = signE2eeTranscript('responder', transcriptHash, hostKey.secretKey)
          const keys = deriveE2eeSessionKeys(
            'responder',
            respEph.secretKey,
            payload.ephPublicKey as string,
            transcriptHash
          )
          if (!keys.ok) throw new Error('Key derivation failed')
          responderChannel = createE2eeChannel({
            channelId,
            role: 'responder',
            sendKey: keys.value.sendKey,
            recvKey: keys.value.recvKey
          })
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: targetNodeId,
                toId: initiatorId,
                channelId,
                payload: {
                  kind: 'e2ee.resp',
                  responderNodeId: targetNodeId,
                  responderName: 'Home Mac',
                  responderPublicKey: hostKey.publicKey,
                  ephPublicKey: respEph.publicKey,
                  nonce: respNonce,
                  signature,
                  transcriptVersion: 2,
                  canonicalHubKey,
                  compatTag: COMPAT_PROTOCOL_TAG,
                  protocolVersion: COMPAT_PROTOCOL_VERSION,
                  wireVersion: COMPAT_PROTOCOL_VERSION,
                  capabilities: effectiveCaps
                }
              })
            })
          })
        } else if (payload.kind === 'e2ee.auth') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: targetNodeId,
                toId: clientActorId,
                channelId,
                payload: { kind: 'e2ee.state', state: 'authorized', multiHost: false }
              })
            })
          })
        } else if (payload.kind === 'e2ee.frame' && responderChannel) {
          const opened = responderChannel.open(payload.seq as number, payload.data as string)
          if (!opened.ok) throw new Error(opened.error.message)
          const frames = decoder.push(opened.value)
          if (!frames.ok) throw new Error(frames.error.message)
          for (const frame of frames.value) {
            if (frame.kind !== FRAME_KIND.CTRL_RPC_REQ) continue
            const req = decodeJsonPayload<RpcRequest>(frame.payload)
            if (!req.ok || req.value.method !== RPC_METHOD.HELLO) continue
            const encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, {
              id: req.value.id,
              result: {
                compatTag: 'harbor.compat.v1', wireVersion: 1, capabilities: ['chat-attachments'],
                protocolVersion: PROTOCOL_VERSION,
                authenticated: true,
                clientKind: 'remote',
                deviceId: clientActorId,
                bootId: 'boot_test',
                chatAttachments: true,
                serverTimeMs: Date.now(),
                ...extraHelloFields
              }
            })
            if (!encoded.ok) throw new Error(encoded.error.message)
            const sealed = responderChannel.seal(encoded.value)
            queueMicrotask(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: 'hub.relay',
                  fromId: targetNodeId,
                  toId: clientActorId,
                  channelId,
                  payload: { kind: 'e2ee.frame', seq: sealed.seq, data: sealed.data }
                })
              })
            })
          }
        }
      }

      close(code = 1000, reason = '') {
        if (this.closed) return
        this.closed = true
        this.closeCode = code
        this.readyState = 3
        this.onclose?.({ code, reason })
      }
    }

    vi.stubGlobal('WebSocket', FakeE2eeDaemonHubWs)

    const client = createProtocolClient()
    try {
      const result = await client.connect()
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.state).toBe('connected')
        expect(result.value.serverInfo).toMatchObject({
          authenticated: true,
          clientKind: 'remote'
        })
      }
    } finally {
      client.disconnect()
    }
  }

  // 1. New Daemon (no frontendIntegrity) + Hub without /integrity-manifest.json -> connects cleanly
  await runHandshakeCase({})

  // 2. Legacy Daemon (still includes frontendIntegrity with arbitrary unsigned rootHash) -> tolerated & connects cleanly
  await runHandshakeCase({
    frontendIntegrity: {
      version: 1,
      rootHash: 'a'.repeat(64),
      files: { 'index.html': 'b'.repeat(64) }
    }
  })

  // Frontend never attempts to fetch /integrity-manifest.json
  expect(fetchSpy).not.toHaveBeenCalled()
})

it('defaults to welcome mode on bare Hub visits, remembers multiple paired hosts without overwriting, and requires explicit selection when >=2 hosts exist', () => {
  const loc = new URL('https://relay.itharbors.com/')
  const localData = new Map<string, string>()
  const sessionData = new Map<string, string>()

  vi.stubGlobal('location', loc)
  vi.stubGlobal('window', { isSecureContext: true, location: loc })
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => localData.get(k) ?? null,
    setItem: (k: string, v: string) => localData.set(k, v),
    removeItem: (k: string) => localData.delete(k)
  })
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => sessionData.get(k) ?? null,
    setItem: (k: string, v: string) => sessionData.set(k, v),
    removeItem: (k: string) => sessionData.delete(k)
  })
  vi.stubGlobal('document', {
    querySelector: (sel: string) => (sel.includes('content="hub"') ? {} : null)
  })

  // 1. Bare visit (0 paired hosts, no #pair) -> welcome mode (no dead-end pairing target)
  expect(resolveHubEndpointConfig()).toEqual({
    mode: 'welcome',
    targetNodeId: null,
    hubWsUrl: 'wss://relay.itharbors.com/ws'
  })

  // 2. Migrate legacy single-slot storage seamlessly and auto-connect when only 1 host is paired
  const nodeA = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  localData.set(
    'harbor.hub.target.v1:https://relay.itharbors.com',
    JSON.stringify({
      nodeId: nodeA,
      hubWsUrl: 'wss://relay.itharbors.com/ws',
      pairedAtMs: 1_000
    })
  )
  expect(listStoredHubTargets()).toHaveLength(1)
  expect(resolveHubEndpointConfig()).toMatchObject({
    mode: 'connect',
    targetNodeId: nodeA
  })

  // 3. Pairing a second host preserves BOTH hosts instead of overwriting Host A
  const nodeB = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  saveStoredHubTarget({
    nodeId: nodeB,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
    pairedAtMs: 2_000,
    lastConnectedAtMs: 2_000,
    name: 'Cloud Linux'
  })
  saveStoredHubTarget({
    nodeId: nodeA,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
    pairedAtMs: 1_000,
    lastConnectedAtMs: 1_500,
    name: 'Home Mac'
  })
  expect(listStoredHubTargets().map((item) => ({ nodeId: item.nodeId, name: item.name }))).toEqual([
    { nodeId: nodeB, name: 'Cloud Linux' },
    { nodeId: nodeA, name: 'Home Mac' }
  ])

  // 4. Fresh tab with >=2 saved hosts (no sessionStorage selection yet) -> explicit 'pick' mode!
  sessionData.clear()
  resetHubClientMemoryForTests()
  expect(listStoredHubTargets()).toHaveLength(2)
  expect(readStoredHubTarget()).toBeNull()
  expect(resolveHubEndpointConfig()).toEqual({
    mode: 'pick',
    targetNodeId: null,
    hubWsUrl: 'wss://relay.itharbors.com/ws'
  })

  // 5. Selecting Host A connects to Host A and persists across refreshes in the same tab
  expect(selectHubTarget(nodeA)).toBe(true)
  expect(resolveHubEndpointConfig()).toEqual({
    mode: 'connect',
    targetNodeId: nodeA,
    targetName: 'Home Mac',
    hubWsUrl: 'wss://relay.itharbors.com/ws'
  })

  // 6. Requesting the host picker returns to 'pick' mode cleanly
  requestHubHostPicker()
  expect(resolveHubEndpointConfig().mode).toBe('pick')

  // 7. Removing the active host keeps the remaining host intact and stays in 'pick' mode (no silent jump)
  selectHubTarget(nodeA)
  removeStoredHubTarget(nodeA)
  expect(listStoredHubTargets().map((t) => t.nodeId)).toEqual([nodeB])
  expect(resolveHubEndpointConfig().mode).toBe('pick')

  // Selecting or removing the final host transitions cleanly
  selectHubTarget(nodeB)
  expect(resolveHubEndpointConfig().targetNodeId).toBe(nodeB)
  removeStoredHubTarget(nodeB)
  expect(listStoredHubTargets()).toEqual([])
  expect(resolveHubEndpointConfig().mode).toBe('welcome')
})

it('preserves an adopted live Hub E2EE session on hubBrowserAccess("status"), probes via hub.ping/pong, and times out on missed heartbeats', async () => {
  vi.useFakeTimers()
  const hostKey = generateEd25519KeyPair()
  const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
  const loc = new URL('https://relay.itharbors.com/')
  const localData = new Map<string, string>()
  const sessionData = new Map<string, string>()

  vi.stubGlobal('location', loc)
  vi.stubGlobal('window', { isSecureContext: true, location: loc })
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => localData.get(k) ?? null,
    setItem: (k: string, v: string) => localData.set(k, v),
    removeItem: (k: string) => localData.delete(k)
  })
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => sessionData.get(k) ?? null,
    setItem: (k: string, v: string) => sessionData.set(k, v),
    removeItem: (k: string) => sessionData.delete(k)
  })
  vi.stubGlobal('document', {
    querySelector: (sel: string) => (sel.includes('content="hub"') ? {} : null)
  })

  saveStoredHubTarget({
    nodeId: targetNodeId,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
    pairedAtMs: 1_000,
    name: 'Studio Mac'
  })

  let respondToPings = true
  const createdSockets: FakeHubWs[] = []

  class FakeHubWs {
    static OPEN = 1
    static CONNECTING = 0
    readyState = 1
    closed = false
    sent: Record<string, unknown>[] = []
    onmessage: ((ev: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: ((ev: { code: number; reason: string }) => void) | null = null

    constructor() {
      createdSockets.push(this)
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'hub.challenge',
            nonce: randomHex(16),
            serverTimeMs: Date.now(),
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: COMPAT_PROTOCOL_VERSION,
            capabilities: [...HUB_CAPABILITIES]
          })
        })
      })
    }

    send(raw: string) {
      const msg = JSON.parse(raw) as Record<string, unknown>
      this.sent.push(msg)
      if (msg.type === 'hub.auth_client') {
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.welcome',
              compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
              effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024,
              connectionId: 'hc_1',
              actorId: msg.clientId,
              role: 'client',
              serverTimeMs: Date.now()
            })
          })
        })
      } else if (msg.type === 'hub.relay') {
        const payload = msg.payload as Record<string, unknown>
        if (payload.kind === 'e2ee.init') {
          const respEph = generateX25519KeyPair()
          const respNonce = randomHex(32)
          const initiatorPublicKey = payload.initiatorPublicKey as string
          const initiatorId = nodeIdFromPublicKey(initiatorPublicKey)
          const effectiveCaps = canonicalizeE2eeCapabilities(
            SERVER_CAPABILITIES.filter((c) => CLIENT_CAPABILITIES.includes(c as (typeof CLIENT_CAPABILITIES)[number]))
          )
          const canonicalHubKey = 'wss://relay.itharbors.com/ws'
          const transcriptHash = computeE2eeTranscriptHash({
            version: 2,
            initiatorId,
            initiatorPublicKey,
            initiatorEphPublicKey: payload.ephPublicKey as string,
            initiatorNonce: payload.nonce as string,
            responderNodeId: targetNodeId,
            responderPublicKey: hostKey.publicKey,
            responderEphPublicKey: respEph.publicKey,
            responderNonce: respNonce,
            initiatorKind: 'device',
            channelId: msg.channelId as string,
            inviteId: typeof payload.inviteId === 'string' ? payload.inviteId : undefined,
            canonicalHubKey,
            compatTag: COMPAT_PROTOCOL_TAG,
            wireVersion: COMPAT_PROTOCOL_VERSION,
            effectiveCapabilities: effectiveCaps
          })
          const signature = signE2eeTranscript('responder', transcriptHash, hostKey.secretKey)
          const keys = deriveE2eeSessionKeys(
            'responder',
            respEph.secretKey,
            payload.ephPublicKey as string,
            transcriptHash
          )
          if (keys.ok) {
            createE2eeChannel({
              channelId: msg.channelId as string,
              role: 'responder',
              sendKey: keys.value.sendKey,
              recvKey: keys.value.recvKey
            })
          }
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: targetNodeId,
                toId: initiatorId,
                channelId: msg.channelId,
                payload: {
                  kind: 'e2ee.resp',
                  responderNodeId: targetNodeId,
                  responderName: 'Studio Mac',
                  responderPublicKey: hostKey.publicKey,
                  ephPublicKey: respEph.publicKey,
                  nonce: respNonce,
                  signature,
                  transcriptVersion: 2,
                  canonicalHubKey,
                  compatTag: COMPAT_PROTOCOL_TAG,
                  protocolVersion: COMPAT_PROTOCOL_VERSION,
                  wireVersion: COMPAT_PROTOCOL_VERSION,
                  capabilities: effectiveCaps
                }
              })
            })
          })
        } else if (payload.kind === 'e2ee.auth') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: targetNodeId,
                toId: 'client',
                channelId: msg.channelId,
                payload: { kind: 'e2ee.state', state: 'authorized', multiHost: false }
              })
            })
          })
        }
      } else if (msg.type === 'hub.ping' && respondToPings) {
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({ type: 'hub.pong', ts: msg.ts, serverTimeMs: Date.now() })
          })
        })
      }
    }

    close(code = 1000, reason = '') {
      if (this.closed) return
      this.closed = true
      this.readyState = 3
      this.onclose?.({ code, reason })
    }
  }

  vi.stubGlobal('WebSocket', FakeHubWs)

  try {
    // 1. Initial authorization establishes 1 Hub WebSocket
    const initialStatus = await hubBrowserAccess('status')
    expect(initialStatus).toEqual({ state: 'authorized' })
    expect(createdSockets).toHaveLength(1)
    const primaryWs = createdSockets[0]!

    // 2. Adopt into virtual E2EE socket
    const vSocket = createHubE2eeSocket()
    const onOpen = vi.fn()
    const onClose = vi.fn()
    vSocket.onopen = onOpen
    vSocket.onclose = onClose
    await vi.advanceTimersByTimeAsync(0)
    expect(onOpen).toHaveBeenCalledOnce()

    // 3. Returning to tab calls hubBrowserAccess('status'): MUST NOT open a new WS or close primaryWs!
    const resumeStatus = await hubBrowserAccess('status')
    expect(resumeStatus).toEqual({ state: 'authorized' })
    expect(createdSockets).toHaveLength(1)
    expect(primaryWs.closed).toBe(false)
    expect(onClose).not.toHaveBeenCalled()

    // 4. Lightweight probe sends hub.ping and resolves true on hub.pong
    const alive = await vSocket.probe!(5000)
    expect(alive).toBe(true)
    expect(primaryWs.sent.some((m) => m.type === 'hub.ping')).toBe(true)

    // 5. Probe times out cleanly (returns false) when Hub stops answering pongs
    respondToPings = false
    const probePromise = vSocket.probe!(2000)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await probePromise).toBe(false)
    expect(primaryWs.closed).toBe(false)

    // 6. Periodic heartbeat tolerates missed pongs until HUB_MAX_MISSED_PONGS (3), then closes with 1006
    // Advance 2 full cycles (25s + 10s each) -> still open
    await vi.advanceTimersByTimeAsync(25_000 + 10_000)
    expect(onClose).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(25_000 + 10_000)
    expect(onClose).not.toHaveBeenCalled()
    // 3rd missed pong triggers heartbeat timeout close
    await vi.advanceTimersByTimeAsync(25_000 + 10_000)
    expect(onClose).toHaveBeenCalledWith({ code: 1006, reason: 'Hub heartbeat timeout' })
  } finally {
    vi.useRealTimers()
  }
})

it('treats Hub 4001 invite_expired as explicit expired without degrading to unpaired/error, preserves #pair state on expired/denied, and lets paired devices bypass stale invites', async () => {
  const hostKey = generateEd25519KeyPair()
  const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
  const pairHref = buildPairUrl({
    baseUrl: 'https://relay.itharbors.com',
    nodeId: targetNodeId,
    inviteId: 'inv_stale_0001',
    oneTimeSecret: randomHex(32)
  })
  const loc = new URL(pairHref)
  const localData = new Map<string, string>()
  const sessionData = new Map<string, string>()

  vi.stubGlobal('location', loc)
  vi.stubGlobal('window', {
    isSecureContext: true,
    location: loc,
    history: {
      replaceState: (_s: unknown, _t: string, next: string) => {
        loc.hash = ''
        loc.pathname = next
      }
    }
  })
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => localData.get(k) ?? null,
    setItem: (k: string, v: string) => localData.set(k, v),
    removeItem: (k: string) => localData.delete(k)
  })
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => sessionData.get(k) ?? null,
    setItem: (k: string, v: string) => sessionData.set(k, v),
    removeItem: (k: string) => sessionData.delete(k)
  })
  vi.stubGlobal('document', {
    querySelector: (sel: string) => (sel.includes('content="hub"') ? {} : null)
  })

  // 1. Unpaired device with stale #pair link -> Hub closes 4001 invite_expired -> explicit expired state
  class ExpiredInviteHubWs {
    static OPEN = 1
    readyState = 1
    onmessage: ((ev: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: ((ev: { code: number; reason: string }) => void) | null = null

    constructor() {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'hub.challenge',
            nonce: randomHex(16),
            serverTimeMs: Date.now(),
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: COMPAT_PROTOCOL_VERSION,
            capabilities: [...HUB_CAPABILITIES]
          })
        })
      })
    }

    send(raw: string) {
      const msg = JSON.parse(raw) as Record<string, unknown>
      if (msg.type === 'hub.auth_client') {
        queueMicrotask(() => {
          this.readyState = 3
          this.onclose?.({ code: 4001, reason: 'invite_expired' })
        })
      }
    }

    close() {
      this.readyState = 3
    }
  }

  vi.stubGlobal('WebSocket', ExpiredInviteHubWs)
  expect(await hubBrowserAccess('status')).toEqual({ state: 'expired', reason: 'invite_expired' })
  expect(sessionData.has('harbor.hub.activePair.v1')).toBe(false)
  expect(await hubBrowserAccess('request', 'Phone')).toEqual({ state: 'expired', reason: 'invite_expired' })
  expect(sessionData.has('harbor.hub.activePair.v1')).toBe(false)
  // In-memory pair ticket remains in place so LanGate keeps rendering the expired notice until user leaves
  expect(resolveHubEndpointConfig().mode).toBe('pair')

  // 2. Host returning e2ee.state = 'denied' also preserves pair ticket until explicit cancelActiveHubPairing()
  class DeniedHostHubWs {
    static OPEN = 1
    readyState = 1
    onmessage: ((ev: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: ((ev: { code: number; reason: string }) => void) | null = null
    clientId = ''

    constructor() {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'hub.challenge',
            nonce: randomHex(16),
            serverTimeMs: Date.now(),
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: COMPAT_PROTOCOL_VERSION,
            capabilities: [...HUB_CAPABILITIES]
          })
        })
      })
    }

    send(raw: string) {
      const msg = JSON.parse(raw) as Record<string, unknown>
      if (msg.type === 'hub.auth_client') {
        this.clientId = String(msg.clientId)
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.welcome',
              compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
              effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024,
              connectionId: 'hc_deny',
              actorId: this.clientId,
              role: 'client',
              serverTimeMs: Date.now()
            })
          })
        })
        return
      }
      if (msg.type !== 'hub.relay') return
      const payload = msg.payload as Record<string, unknown>
      const channelId = String(msg.channelId)
      if (payload.kind === 'e2ee.init') {
        const respEph = generateX25519KeyPair()
        const respNonce = randomHex(32)
        const initiatorPublicKey = String(payload.initiatorPublicKey)
        const initiatorId = nodeIdFromPublicKey(initiatorPublicKey)
        const canonicalHubKey = 'wss://relay.itharbors.com/ws'
        const transcriptHash = computeE2eeTranscriptHash({
          version: 2,
          initiatorId,
          initiatorPublicKey,
          initiatorEphPublicKey: String(payload.ephPublicKey),
          initiatorNonce: String(payload.nonce),
          responderNodeId: targetNodeId,
          responderPublicKey: hostKey.publicKey,
          responderEphPublicKey: respEph.publicKey,
          responderNonce: respNonce,
          initiatorKind: 'device',
          channelId,
          inviteId: typeof payload.inviteId === 'string' ? payload.inviteId : undefined,
          canonicalHubKey,
          compatTag: COMPAT_PROTOCOL_TAG,
          wireVersion: COMPAT_PROTOCOL_VERSION,
          effectiveCapabilities: [...CLIENT_CAPABILITIES]
        })
        const signature = signE2eeTranscript('responder', transcriptHash, hostKey.secretKey)
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.relay',
              fromId: targetNodeId,
              toId: initiatorId,
              channelId,
              payload: {
                kind: 'e2ee.resp',
                responderNodeId: targetNodeId,
                responderPublicKey: hostKey.publicKey,
                ephPublicKey: respEph.publicKey,
                nonce: respNonce,
                signature,
                transcriptVersion: 2,
                canonicalHubKey,
                compatTag: COMPAT_PROTOCOL_TAG,
                protocolVersion: COMPAT_PROTOCOL_VERSION,
                wireVersion: COMPAT_PROTOCOL_VERSION,
                capabilities: [...CLIENT_CAPABILITIES]
              }
            })
          })
        })
      } else if (payload.kind === 'e2ee.auth') {
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.relay',
              fromId: targetNodeId,
              toId: this.clientId,
              channelId,
              payload: { kind: 'e2ee.state', state: 'denied', reason: 'Host denied' }
            })
          })
        })
      }
    }

    close() {
      this.readyState = 3
    }
  }

  vi.stubGlobal('WebSocket', DeniedHostHubWs)
  expect(await hubBrowserAccess('request', 'Phone')).toEqual({ state: 'denied', reason: 'Host denied' })
  // sessionStorage['harbor.hub.activePair.v1'] MUST be cleared immediately on denied!
  expect(sessionData.has('harbor.hub.activePair.v1')).toBe(false)
  expect(resolveHubEndpointConfig().mode).toBe('pair')

  cancelActiveHubPairing()
  expect(resolveHubEndpointConfig().mode).toBe('welcome')

  // 3. Already-paired device opening a stale #pair link omits inviteId on status check and auto-authorizes
  saveStoredHubTarget({
    nodeId: targetNodeId,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
    pairedAtMs: 1_000,
    name: 'Studio Mac'
  })
  loc.hash = new URL(pairHref).hash
  consumePairFragmentFromLocation()

  const authClientFrames: Record<string, unknown>[] = []
  class PairedAutoAuthWs {
    static OPEN = 1
    readyState = 1
    onmessage: ((ev: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: ((ev: { code: number; reason: string }) => void) | null = null
    clientId = ''

    constructor() {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'hub.challenge',
            nonce: randomHex(16),
            serverTimeMs: Date.now(),
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: COMPAT_PROTOCOL_VERSION,
            capabilities: [...HUB_CAPABILITIES]
          })
        })
      })
    }

    send(raw: string) {
      const msg = JSON.parse(raw) as Record<string, unknown>
      if (msg.type === 'hub.auth_client') {
        authClientFrames.push(msg)
        this.clientId = String(msg.clientId)
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.welcome',
              compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
              effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024,
              connectionId: 'hc_paired',
              actorId: this.clientId,
              role: 'client',
              serverTimeMs: Date.now()
            })
          })
        })
        return
      }
      if (msg.type !== 'hub.relay') return
      const payload = msg.payload as Record<string, unknown>
      const channelId = String(msg.channelId)
      if (payload.kind === 'e2ee.init') {
        const respEph = generateX25519KeyPair()
        const respNonce = randomHex(32)
        const initiatorPublicKey = String(payload.initiatorPublicKey)
        const initiatorId = nodeIdFromPublicKey(initiatorPublicKey)
        const canonicalHubKey = 'wss://relay.itharbors.com/ws'
        const transcriptHash = computeE2eeTranscriptHash({
          version: 2,
          initiatorId,
          initiatorPublicKey,
          initiatorEphPublicKey: String(payload.ephPublicKey),
          initiatorNonce: String(payload.nonce),
          responderNodeId: targetNodeId,
          responderPublicKey: hostKey.publicKey,
          responderEphPublicKey: respEph.publicKey,
          responderNonce: respNonce,
          initiatorKind: 'device',
          channelId,
          inviteId: typeof payload.inviteId === 'string' ? payload.inviteId : undefined,
          canonicalHubKey,
          compatTag: COMPAT_PROTOCOL_TAG,
          wireVersion: COMPAT_PROTOCOL_VERSION,
          effectiveCapabilities: [...CLIENT_CAPABILITIES]
        })
        const signature = signE2eeTranscript('responder', transcriptHash, hostKey.secretKey)
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.relay',
              fromId: targetNodeId,
              toId: initiatorId,
              channelId,
              payload: {
                kind: 'e2ee.resp',
                responderNodeId: targetNodeId,
                responderName: 'Studio Mac',
                responderPublicKey: hostKey.publicKey,
                ephPublicKey: respEph.publicKey,
                nonce: respNonce,
                signature,
                transcriptVersion: 2,
                canonicalHubKey,
                compatTag: COMPAT_PROTOCOL_TAG,
                protocolVersion: COMPAT_PROTOCOL_VERSION,
                wireVersion: COMPAT_PROTOCOL_VERSION,
                capabilities: [...CLIENT_CAPABILITIES]
              }
            })
          })
        })
      } else if (payload.kind === 'e2ee.auth') {
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.relay',
              fromId: targetNodeId,
              toId: this.clientId,
              channelId,
              payload: { kind: 'e2ee.state', state: 'authorized', multiHost: false }
            })
          })
        })
      }
    }

    close() {
      this.readyState = 3
    }
  }

  vi.stubGlobal('WebSocket', PairedAutoAuthWs)
  expect(await hubBrowserAccess('status')).toEqual({ state: 'authorized' })
  expect(authClientFrames[0]?.inviteId).toBeUndefined()
})
