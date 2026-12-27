import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  parsePairUrl,
  decodeBinaryRelay,
  encodeBinaryRelay,
  officialBrowserOrigin,
  buildPairUrl,
  canonicalizeE2eeCapabilities,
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
import { getOrCreateBrowserDeviceSigner, buildLocalImagePreviewUrl, consumePairFragmentFromLocation, createProtocolClient, fetchLocalImageBlobUrl, isHubClient, isLanClient, listStoredHubTargets, readInitialConnectionConfig, readStoredHubTarget, removeStoredHubTarget, requestHubHostPicker, resetHubClientMemoryForTests, resolveHubEndpointConfig, saveStoredHubTarget, selectHubTarget } from '../../../../frontend/protocol-client/index.js'

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
})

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
  const loc = new URL(officialBrowserOrigin(targetNodeId))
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
    hubWsUrl: `wss://${loc.host}/ws`,
    pairedAtMs: 1_000,
    name: 'Home Mac'
  })

  async function runHandshakeCase(extraHelloFields: Record<string, unknown>, legacy?: 'hub' | 'server', wrongIdentity = false) {
    const relayCaps = HUB_CAPABILITIES.filter(c => legacy !== 'hub' || c !== 'binary-relay-v1')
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
      onmessage: ((ev: { data: string | ArrayBufferLike }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null

      constructor(url: string) {
        expect(url).toBe(`wss://${loc.host}/ws`)
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.challenge',
              nonce: randomHex(16),
              serverTimeMs: Date.now(),
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: COMPAT_PROTOCOL_VERSION,
              capabilities: [...relayCaps]
            })
          })
        })
      }

      send(raw: string | Uint8Array) {
        const msg = (typeof raw === 'string' ? JSON.parse(raw) : decodeBinaryRelay(raw, false, 4194304)) as Record<string, unknown>
        if (msg.type === 'hub.auth_client') {
          clientActorId = msg.clientId as string
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.welcome',
                compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
                effectiveCapabilities: [...relayCaps], maxFrameBytes: 4 * 1024 * 1024,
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
          const offered = payload.capabilities as string[]
          expect(offered.includes('binary-relay-v1')).toBe(legacy !== 'hub')
          const effectiveCaps = canonicalizeE2eeCapabilities(
            SERVER_CAPABILITIES.filter(c => offered.includes(c) && (legacy !== 'server' ||
              ['chat-attachments', 'agent-events-v1', 'binary-frames', 'fenced-write', 'agent-usage-v1'].includes(c)))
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
                  responderPublicKey: wrongIdentity ? generateEd25519KeyPair().publicKey : hostKey.publicKey,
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
                payload: { kind: 'e2ee.state', state: 'authorized' }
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
            expect(typeof raw === 'string').toBe(Boolean(legacy))
            const data = legacy ? JSON.stringify({
              type: 'hub.relay', fromId: targetNodeId, toId: clientActorId, channelId,
              payload: { kind: 'e2ee.frame', ...responderChannel.seal(encoded.value) }
            }) : encodeBinaryRelay(clientActorId, channelId,
              { kind: 'e2ee.frame', ...responderChannel.sealBytes(encoded.value) }, targetNodeId).buffer
            queueMicrotask(() => this.onmessage?.({ data }))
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
      expect(result.ok).toBe(!wrongIdentity)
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
  await runHandshakeCase({}, 'hub')
  await runHandshakeCase({}, undefined, true)

  // 2. Legacy Daemon (still includes frontendIntegrity with arbitrary unsigned rootHash) -> tolerated & connects cleanly
  await runHandshakeCase({
    frontendIntegrity: {
      version: 1,
      rootHash: 'a'.repeat(64),
      files: { 'index.html': 'b'.repeat(64) }
    }
  }, 'server')

  // Frontend never attempts to fetch /integrity-manifest.json
  expect(fetchSpy).not.toHaveBeenCalled()
})

it('defaults to welcome mode on bare Hub visits, remembers multiple paired hosts without overwriting, and requires explicit selection when >=2 hosts exist', () => {
  const loc = new URL('https://shared.example.test/')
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
    hubWsUrl: 'wss://shared.example.test/ws'
  })

  // 2. Migrate legacy single-slot storage seamlessly and auto-connect when only 1 host is paired
  const nodeA = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  localData.set(
    'harbor.hub.target.v1:https://shared.example.test',
    JSON.stringify({
      nodeId: nodeA,
      hubWsUrl: 'wss://shared.example.test/ws',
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
    hubWsUrl: 'wss://shared.example.test/ws',
    pairedAtMs: 2_000,
    lastConnectedAtMs: 2_000,
    name: 'Cloud Linux'
  })
  saveStoredHubTarget({
    nodeId: nodeA,
    hubWsUrl: 'wss://shared.example.test/ws',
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
    hubWsUrl: 'wss://shared.example.test/ws'
  })

  // 5. Selecting Host A connects to Host A and persists across refreshes in the same tab
  expect(selectHubTarget(nodeA)).toBe(true)
  expect(resolveHubEndpointConfig()).toEqual({
    mode: 'connect',
    targetNodeId: nodeA,
    targetName: 'Home Mac',
    hubWsUrl: 'wss://shared.example.test/ws'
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

it('binds invitations, cached targets and browser identities to a single official host', async () => {
  const a = 'a'.repeat(64)
  const b = 'b'.repeat(64)
  const loc = new URL(officialBrowserOrigin(a))
  const records = new Map<string, string>()
  const storage = {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key)
  }
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('sessionStorage', storage)
  vi.stubGlobal('location', loc)
  vi.stubGlobal('window', { location: loc, history: { replaceState() { loc.hash = '' } } })
  const legacy = generateEd25519KeyPair()
  storage.setItem('harbor.hub.deviceIdentity.v1', JSON.stringify(legacy))
  const signer = await getOrCreateBrowserDeviceSigner()
  expect(signer.publicKey).not.toBe(legacy.publicKey)
  const invite = { baseUrl: loc.origin, nodeId: a, inviteId: 'inv_example', oneTimeSecret: randomHex(32) }
  for (const conflict of [{ nodeId: b }, { hubWsUrl: 'wss://relay.itharbors.com/ws' },
    { hubWsUrl: 'wss://other.test/ws' }, { hubSecret: 'invalid' }]) {
    loc.href = buildPairUrl({ ...invite, ...conflict })
    expect(parsePairUrl(loc.href).ok).toBe(false)
    expect(resolveHubEndpointConfig()).toMatchObject({ invalidRelayInvite: true, targetNodeId: null })
    expect(loc.hash).toBe('')
  }
  loc.href = buildPairUrl(invite)
  expect(resolveHubEndpointConfig()).toMatchObject({ mode: 'pair', targetNodeId: a, hubWsUrl: 'wss://' + loc.host + '/ws' })
  saveStoredHubTarget({ nodeId: a, hubWsUrl: 'wss://' + loc.host + '/ws', pairedAtMs: 1 })
  saveStoredHubTarget({ nodeId: b, hubWsUrl: 'wss://' + loc.host + '/ws', pairedAtMs: 2 })
  expect(listStoredHubTargets().map(t => t.nodeId)).toEqual([a])
  vi.stubGlobal('indexedDB', new IDBFactory())
  loc.href = officialBrowserOrigin(b)
  expect(listStoredHubTargets()).toEqual([])
  expect(consumePairFragmentFromLocation()).toBeNull()
  expect(resolveHubEndpointConfig().targetNodeId).toBeNull()
  expect((await getOrCreateBrowserDeviceSigner()).publicKey).not.toBe(signer.publicKey)
  loc.href = buildPairUrl({ ...invite, baseUrl: 'https://relay.itharbors.com' })
  expect(resolveHubEndpointConfig().targetNodeId).toBeNull()
})
