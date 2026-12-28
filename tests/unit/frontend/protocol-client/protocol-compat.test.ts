import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  decodeBinaryRelay,
  encodeBinaryRelay,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  HUB_CAPABILITIES,
  createHarborError,
  createProtocolCompatError,
  decodeJsonPayload,
  deriveCanonicalHubKey,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  generateEd25519KeyPair,
  nodeIdFromPublicKey,
  randomHex,
  RPC_METHOD,
  type CompatStep,
  type HubEnvelopePayload,
  type RpcRequest
} from '@harbor/contracts'
import {
  consumePairFragmentFromLocation,
  createProtocolClient,
  extractStructuredCompatError,
  getLastHubBuildMismatch,
  getLastHubCompatError,
  isSameOriginDeploymentWs,
  isSameOriginHubWs,
  resetHubClientMemoryForTests,
  saveStoredHubTarget
} from '../../../../frontend/protocol-client/index.js'
import {
  createBrowserE2eeManager,
  type BrowserVirtualConnection
} from '../../../../server/nodes/internal/browser-e2ee.js'

class FakeDirectWs {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: FakeDirectWs[] = []
  readyState = 1
  binaryType: BinaryType = 'arraybuffer'
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((ev: { code: number; reason: string; wasClean?: boolean }) => void) | null = null
  private readonly onSend?: (raw: unknown, ws: FakeDirectWs) => void

  constructor(_url: string) {
    FakeDirectWs.instances.push(this)
    this.onSend = FakeDirectWs.handler
    queueMicrotask(() => this.onopen?.())
  }

  static handler?: (raw: unknown, ws: FakeDirectWs) => void

  send(data: Uint8Array | ArrayBuffer) {
    this.onSend?.(data, this)
  }

  close(code = 1000, reason = '') {
    this.readyState = 3
    this.onclose?.({ code, reason, wasClean: code === 1000 })
  }
}

describe('frontend protocol-client compat & buildId behavior', () => {
  const origWs = globalThis.WebSocket
  const origLocation = globalThis.location
  const origBuildId = (globalThis as { __HARBOR_BUILD_ID__?: string }).__HARBOR_BUILD_ID__

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('localStorage', { getItem: () => null })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    FakeDirectWs.instances = []
    FakeDirectWs.handler = undefined
    globalThis.WebSocket = origWs
    Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true })
    ;(globalThis as { __HARBOR_BUILD_ID__?: string }).__HARBOR_BUILD_ID__ = origBuildId
    vi.restoreAllMocks()
  })

  it('never infers version mismatch from bare 4002 close code or error message regexes', async () => {
    expect(extractStructuredCompatError(createHarborError('INVALID_ARGUMENT', 'Unsupported protocolVersion 99'))).toBeNull()

    const compatError = createProtocolCompatError({
      code: 'LEGACY_PRE_BASELINE',
      layer: 'rpc',
      localVersion: 1,
      remoteVersion: 1,
      upgradeTarget: 'remote',
      message: 'upgrade required'
    })
    expect(extractStructuredCompatError(createHarborError('INVALID_ARGUMENT', 'x', { compatError }))).toEqual(
      compatError
    )

    globalThis.WebSocket = FakeDirectWs as unknown as typeof WebSocket
    FakeDirectWs.handler = (_raw, ws) => {
      // Bare 4002 with misleading text and NO structured compatError!
      queueMicrotask(() => ws.close(4002, 'unsupported protocol version mismatch'))
    }
    const client = createProtocolClient({ wsUrl: 'ws://127.0.0.1:4311/ws', token: 'tok' })
    const res = await client.connect()
    expect(res.ok).toBe(false)
    expect(client.getConnectionSnapshot().compatError).toBeNull()
    expect(client.getConnectionSnapshot().state).toBe('disconnected')
  })

  it('flags buildMismatch only for same-origin deployments and ignores differing buildIds on external endpoints', async () => {
    Object.defineProperty(globalThis, 'location', {
      value: { protocol: 'http:', host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310', search: '', hash: '' },
      configurable: true
    })
    ;(globalThis as { __HARBOR_BUILD_ID__?: string }).__HARBOR_BUILD_ID__ = 'web-build-v3'

    expect(isSameOriginDeploymentWs('ws://127.0.0.1:4310/ws', false)).toBe(true)
    expect(isSameOriginDeploymentWs('wss://hub.example.com/ws', false)).toBe(false)
    expect(isSameOriginDeploymentWs('ws://127.0.0.1:4310/ws', true)).toBe(false)

    globalThis.WebSocket = FakeDirectWs as unknown as typeof WebSocket
    const responder = (remoteBuildId: string) => (raw: unknown, ws: FakeDirectWs) => {
      const dec = new FrameDecoder()
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer)
      const frames = dec.push(bytes)
      if (!frames.ok) return
      for (const f of frames.value) {
        if (f.kind !== FRAME_KIND.CTRL_RPC_REQ) continue
        const req = decodeJsonPayload<RpcRequest>(f.payload)
        if (!req.ok || req.value.method !== RPC_METHOD.HELLO) continue
        const res = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, {
          id: req.value.id,
          result: {
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: COMPAT_PROTOCOL_VERSION,
            wireVersion: COMPAT_PROTOCOL_VERSION,
            capabilities: ['binary-frames'],
            authenticated: true,
            clientKind: 'frontend',
            buildId: remoteBuildId
          }
        })
        if (res.ok) queueMicrotask(() => ws.onmessage?.({ data: res.value }))
      }
    }

    // Same origin + different buildId -> buildMismatch: true
    FakeDirectWs.handler = responder('server-build-v4')
    const sameClient = createProtocolClient({ wsUrl: 'ws://127.0.0.1:4310/ws', token: 'tok' })
    const sameRes = await sameClient.connect()
    expect(sameRes.ok).toBe(true)
    expect(sameClient.getConnectionSnapshot().buildMismatch).toBe(true)
    expect(sameClient.getConnectionSnapshot().endpointKind).toBe('loopback')
    sameClient.disconnect()

    // External host + different buildId -> buildMismatch: false!
    FakeDirectWs.handler = responder('remote-host-build-v99')
    const extClient = createProtocolClient({ wsUrl: 'wss://other-hub.example.com/ws', token: 'tok' })
    const extRes = await extClient.connect()
    expect(extRes.ok).toBe(true)
    expect(extClient.getConnectionSnapshot().buildMismatch).toBe(false)
    expect(extClient.getConnectionSnapshot().endpointKind).toBe('ws')
    extClient.disconnect()
  })

  it('supports real field-rename V1<->V2 transforms across hub-e2ee <-> browser-e2ee in both upgrade orders and fails fast when missing', async () => {
    const renameV1ToV2: CompatStep = {
      fromVersion: 1,
      toVersion: 2,
      up(payload) {
        const msg = payload as Record<string, unknown>
        if (msg.method === 'item.update' && msg.params && typeof msg.params === 'object') {
          const params = { ...(msg.params as Record<string, unknown>) }
          if ('prompt' in params) {
            params.messageText = params.prompt
            delete params.prompt
          }
          return { ...msg, params }
        }
        if ('result' in msg && msg.result && typeof msg.result === 'object') {
          const result = { ...(msg.result as Record<string, unknown>) }
          if ('title' in result) {
            result.label = result.title
            delete result.title
          }
          return { ...msg, result }
        }
        if (msg.kind === 'notice' && msg.payload && typeof msg.payload === 'object') {
          const p = { ...(msg.payload as Record<string, unknown>) }
          if ('summary' in p) {
            p.note = p.summary
            delete p.summary
          }
          return { ...msg, payload: p }
        }
        return payload
      },
      down(payload) {
        const msg = payload as Record<string, unknown>
        if (msg.method === 'item.update' && msg.params && typeof msg.params === 'object') {
          const params = { ...(msg.params as Record<string, unknown>) }
          if ('messageText' in params) {
            params.prompt = params.messageText
            delete params.messageText
          }
          return { ...msg, params }
        }
        if ('result' in msg && msg.result && typeof msg.result === 'object') {
          const result = { ...(msg.result as Record<string, unknown>) }
          if ('label' in result) {
            result.title = result.label
            delete result.label
          }
          delete result.priority
          return { ...msg, result }
        }
        if (msg.kind === 'notice' && msg.payload && typeof msg.payload === 'object') {
          const p = { ...(msg.payload as Record<string, unknown>) }
          if ('note' in p) {
            p.summary = p.note
            delete p.note
          }
          return { ...msg, payload: p }
        }
        return payload
      }
    }

    async function runHubE2eeRenameScenario(config: {
      browserVersion: number
      browserSteps: CompatStep[]
      hostVersion: number
      hostSteps: CompatStep[]
      hostBuildId: string
      hubBuildId: string
      hubWsUrl: string
      localBuildId: string
      hubProtocolVersion?: number
      relayCapabilityRequirements?: Readonly<Record<string, readonly string[]>>
    }) {
      resetHubClientMemoryForTests()
      const origWin = (globalThis as { window?: unknown }).window
      const origDoc = globalThis.document
      const origCrypto = globalThis.crypto
      if (!origCrypto) throw new Error('crypto required')
      const fakeLocation = {
        protocol: 'https:',
        host: 'hub.local.test',
        origin: 'https://hub.local.test',
        search: '',
        hash: ''
      }
      Object.defineProperty(globalThis, 'location', {
        value: fakeLocation,
        configurable: true
      })
      Object.defineProperty(globalThis, 'window', {
        value: {
          location: fakeLocation,
          isSecureContext: true,
          history: { replaceState: () => {} }
        },
        configurable: true
      })
      Object.defineProperty(globalThis, 'document', {
        value: {
          querySelector: (sel: string) =>
            sel === 'meta[name="harbor-access"][content="hub"]'
              ? { getAttribute: () => 'hub' }
              : sel === 'meta[name="harbor-build-id"]'
                ? { getAttribute: () => config.localBuildId }
                : null
        },
        configurable: true
      })

      const hostKey = generateEd25519KeyPair()
      const hostId = nodeIdFromPublicKey(hostKey.publicKey)
      saveStoredHubTarget({
        nodeId: hostId,
        hubWsUrl: config.hubWsUrl,
        pairedAtMs: Date.now()
      })
      consumePairFragmentFromLocation()

      const receivedOnHost: Array<{ method: string; params: unknown }> = []
      const storedV2Item = { label: 'init', priority: 'high' }
      const history = Array.from({ length: 96 }, (_, seq) => ({
        seq, timestampMs: 10000 + seq, sessionId: 's', workspaceId: 'w',
        event: { type: 'message.delta', turnId: 't', messageId: 'm', role: 'assistant', delta: 'x' }
      }))
      const chunks: Uint8Array[] = []
      let approvedAtMs = 1000
      let hostConn: BrowserVirtualConnection | undefined
      let browserWsRef: BridgeHubWs | undefined

      const mgr = createBrowserE2eeManager({
        identity: { nodeId: hostId, publicKey: hostKey.publicKey, secretKey: hostKey.secretKey },
        protocolVersion: config.hostVersion,
        compatSteps: config.hostSteps,
        authz: { authorize: () => ({ allowed: true, code: 'ALLOWED', reason: 'test' }) },
        getCanonicalHubKey: () => deriveCanonicalHubKey({ url: config.hubWsUrl }),
        getRelayNegotiation: () => ({
          effectiveCapabilities: [...HUB_CAPABILITIES],
          maxFrameBytes: 4 * 1024 * 1024
        }),
        devices: {
          listHubDevices: () => [],
          allowedDeviceIds: () => [],
          approvePublicKey: () => { throw new Error('unused') },
          authorizePublicKey: (publicKey) => ({
            approvedAtMs,
            deviceId: nodeIdFromPublicKey(publicKey),
            publicKey,
            name: 'Browser',
            hubId: 'hub',
            hubName: 'Hub'
          }),
          revoke: () => false,
          sweep: () => {}
        },
        bridge: {
          bootId: config.hostBuildId,
          onConnect(conn) {
            hostConn = conn
          },
          onDisconnect() {},
          transferAttachment(_id, method, params, native) {
            expect(native).toBe(true)
            const meta = { id: 'file', size: 4, name: 'a.txt', mimeType: 'text/plain' }
            if (method === 'attachment.upload') {
              expect(params.data).toBeInstanceOf(Uint8Array)
              chunks.push(params.data as Uint8Array)
              return meta
            }
            return { meta, data: chunks[0] }
          },
          async onRpcRequest(_conn, req) {
            if (req.method === RPC_METHOD.HUB_STATUS) return { id: req.id, result: { directEnabled: true } }
            if (req.method === RPC_METHOD.AGENT_HISTORY) return { id: req.id, result: { events: history } }
            receivedOnHost.push({ method: req.method, params: req.params })
            if (req.method === 'item.update') {
              const p = req.params as Record<string, unknown>
              if (config.hostVersion === 2) {
                // Explicit patch merge keeps `priority` intact even when V1 edits!
                storedV2Item.label = String(p.messageText)
                return { id: req.id, result: { ...storedV2Item } }
              }
              return { id: req.id, result: { title: String(p.prompt) } }
            }
            return { id: req.id, result: {} }
          },
          onPtyWrite() {},
          onPtyFencedWrite() {},
          onPtyFlow() {}
        },
        getLocalName: () => 'Host',
        getHubName: () => 'Hub',
        verifyAndBindInvite: () => false,
        consumeInvite: () => {},
        sendRelay(_h, toId, channelId, payload: HubEnvelopePayload) {
          queueMicrotask(() => {
            browserWsRef?.onmessage?.({
              data: payload.kind === 'e2ee.frame' && typeof payload.data !== 'string'
                ? encodeBinaryRelay(toId, channelId, { ...payload, data: payload.data }, hostId).buffer
                : JSON.stringify({
                type: 'hub.relay',
                fromId: hostId,
                toId,
                channelId,
                payload
              })
            })
          })
          return true
        },
        onQueueSasApproval: () => {},
        onAuthPolicyChanged: () => {}
      })

      class BridgeHubWs {
        static readonly CONNECTING = 0
        static readonly OPEN = 1
        static readonly CLOSING = 2
        static readonly CLOSED = 3
        readyState = 1
        binaryType: BinaryType = 'arraybuffer'
        onopen: (() => void) | null = null
        onmessage: ((ev: { data: unknown }) => void) | null = null
        onerror: (() => void) | null = null
        onclose: ((ev: { code: number; reason: string }) => void) | null = null

        constructor() {
          browserWsRef = this
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.challenge',
                nonce: randomHex(16),
                serverTimeMs: Date.now(),
                compatTag: COMPAT_PROTOCOL_TAG,
                protocolVersion: config.hubProtocolVersion ?? 1,
                capabilities: [...HUB_CAPABILITIES],
                maxFrameBytes: 4 * 1024 * 1024
              })
            })
          })
        }

        send(raw: string | Uint8Array) {
          const msg = (typeof raw === 'string' ? JSON.parse(raw) : decodeBinaryRelay(raw, false, 4194304)) as Record<string, unknown>
          if (msg.type === 'hub.auth_client') {
            queueMicrotask(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: 'hub.welcome',
                  connectionId: 'hc_1',
                  actorId: msg.clientId,
                  role: 'client',
                  serverTimeMs: Date.now(),
                  compatTag: COMPAT_PROTOCOL_TAG,
                  protocolVersion: config.hubProtocolVersion ?? 1,
                  wireVersion: 1,
                  buildId: config.hubBuildId,
                  capabilities: [...HUB_CAPABILITIES],
                  effectiveCapabilities: [...HUB_CAPABILITIES],
                  maxFrameBytes: 4 * 1024 * 1024
                })
              })
            })
            return
          }
          if (msg.type === 'hub.relay') {
            const clientActorId = (msg.payload as Record<string, unknown>).initiatorPublicKey
              ? nodeIdFromPublicKey((msg.payload as Record<string, unknown>).initiatorPublicKey as string)
              : undefined
            if (clientActorId) (this as { actorId?: string }).actorId = clientActorId
            const fromId = (this as { actorId?: string }).actorId ?? ''
            queueMicrotask(() => {
              mgr.handleRelay('hub', fromId, msg.channelId as string, msg.payload as HubEnvelopePayload)
            })
          }
        }

        close(code = 1000, reason = '') {
          this.readyState = 3
          this.onclose?.({ code, reason })
        }
      }

      globalThis.WebSocket = BridgeHubWs as unknown as typeof WebSocket
      const client = createProtocolClient({
        wsUrl: config.hubWsUrl,
        token: 'e2ee',
        protocolVersion: config.browserVersion,
        compatSteps: config.browserSteps,
        localBuildId: config.localBuildId,
        relayCapabilityRequirements: config.relayCapabilityRequirements
      })

      try {
        const connected = await client.connect()
        const events: unknown[] = []
        client.onServerEvent((ev) => events.push(ev))
        if (!connected.ok) {
          return {
            connected,
            compatError: client.getConnectionSnapshot().compatError ?? getLastHubCompatError(),
            buildMismatch: client.getConnectionSnapshot().buildMismatch,
            receivedOnHost,
            storedV2Item,
            events
          }
        }
        expect(client.getConnectionSnapshot().endpointKind).toBeUndefined()
        expect(await client.call('hub.status', {})).toMatchObject({
          ok: true, value: { directEnabled: true, connectionPath: 'custom' }
        })
        const rpcParams =
          config.browserVersion === 2 ? { messageText: 'renamed-value' } : { prompt: 'renamed-value' }
        const rpcRes = await client.call<Record<string, unknown>>('item.update', rpcParams, 2000)
        hostConn?.sendEvent(
          (config.hostVersion === 2
            ? { kind: 'notice', payload: { note: 'evt-renamed' } }
            : { kind: 'notice', payload: { summary: 'evt-renamed' } }) as never
        )
        await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: 2000 })
        if (config.browserVersion === 1 && config.hostVersion === 1) {
          const uploaded = await client.uploadChatAttachment('s', new File(['test'], 'a.txt', { type: 'text/plain' }))
          expect(uploaded.ok).toBe(true)
          const read = await client.fetchChatAttachment('s', 'file')
          expect(read.ok && await read.value.blob.text()).toBe('test')
          const page = await client.call(RPC_METHOD.AGENT_HISTORY, { sessionId: 's' })
          expect(page.ok && page.value).toEqual({ events: history })
          for (const payload of history.slice(0, 5)) hostConn?.sendEvent({ kind: 'agent', payload } as never)
          const end = { kind: 'agent.historyGap', payload: { sessionId: 's', seq: 5 } }
          hostConn?.sendEvent(end as never)
          await vi.waitFor(() => expect(events.slice(1)).toEqual([
            ...history.slice(0, 5).map(payload => ({ kind: 'agent', payload })), end
          ]))
          // Same device after a fresh approval. Pending events still belong to the old session.
          const before = events.length
          approvedAtMs++
          hostConn?.sendEvent({ kind: 'hub', payload: { type: 'hub.changed' } })
          await vi.waitFor(() => expect(hostConn?.trusted).toBe(false))
          expect(events).toHaveLength(before)
        }
        return {
          connected,
          rpcRes,
          events,
          receivedOnHost,
          storedV2Item,
          buildMismatch: client.getConnectionSnapshot().buildMismatch,
          hubMismatch: getLastHubBuildMismatch()
        }
      } finally {
        client.disconnect()
        mgr.closeAll()
        Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true })
        Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true })
        resetHubClientMemoryForTests()
      }
    }

    // Order 1: Cloud/Frontend V2 first, Host V1 (real field rename + same-origin Hub buildMismatch)
    Object.defineProperty(globalThis, 'location', {
      value: {
        protocol: 'https:',
        host: 'hub.local.test',
        origin: 'https://hub.local.test',
        search: '',
        hash: ''
      },
      configurable: true
    })
    expect(isSameOriginHubWs('wss://hub.local.test/ws')).toBe(true)
    expect(isSameOriginHubWs('wss://external.hub.test/ws')).toBe(false)
    const cloudFirst = await runHubE2eeRenameScenario({
      browserVersion: 2,
      browserSteps: [renameV1ToV2],
      hostVersion: 1,
      hostSteps: [],
      hostBuildId: 'host-build-old',
      hubBuildId: 'hub-build-v2',
      hubWsUrl: 'wss://hub.local.test/ws',
      localBuildId: 'hub-build-v1'
    })
    expect(cloudFirst.connected.ok).toBe(true)
    expect(cloudFirst.receivedOnHost).toEqual([{ method: 'item.update', params: { prompt: 'renamed-value' } }])
    if ('rpcRes' in cloudFirst && cloudFirst.rpcRes?.ok) {
      expect(cloudFirst.rpcRes.value).toEqual({ label: 'renamed-value' })
    }
    expect(cloudFirst.events[0]).toEqual({ kind: 'notice', payload: { note: 'evt-renamed' } })
    expect(cloudFirst.buildMismatch).toBe(true) // same-origin Hub differs!

    // Order 2: Host V2 first, Browser V1 (real field rename + lossy field `priority` preserved by patch merge)
    // Also same-origin Hub matches while remote Host B buildId differs -> MUST NOT prompt reload!
    const hostFirst = await runHubE2eeRenameScenario({
      browserVersion: 1,
      browserSteps: [],
      hostVersion: 2,
      hostSteps: [renameV1ToV2],
      hostBuildId: 'remote-host-build-different',
      hubBuildId: 'hub-build-v1',
      hubWsUrl: 'wss://hub.local.test/ws',
      localBuildId: 'hub-build-v1'
    })
    expect(hostFirst.connected.ok).toBe(true)
    expect(hostFirst.receivedOnHost).toEqual([{ method: 'item.update', params: { messageText: 'renamed-value' } }])
    if ('rpcRes' in hostFirst && hostFirst.rpcRes?.ok) {
      expect(hostFirst.rpcRes.value).toEqual({ title: 'renamed-value' })
    }
    expect(hostFirst.storedV2Item).toEqual({ label: 'renamed-value', priority: 'high' })
    expect(hostFirst.events[0]).toEqual({ kind: 'notice', payload: { summary: 'evt-renamed' } })
    expect(hostFirst.buildMismatch).toBe(false) // refreshed same-origin Hub matches even though Host B differs!

    // Scenario 3: External Hub buildId differs -> MUST NOT prompt reload!
    const externalHub = await runHubE2eeRenameScenario({
      browserVersion: 1,
      browserSteps: [],
      hostVersion: 1,
      hostSteps: [],
      hostBuildId: 'host-b-999',
      hubBuildId: 'external-hub-999',
      hubWsUrl: 'wss://external.hub.test/ws',
      localBuildId: 'local-web-1'
    })
    expect(externalHub.connected.ok).toBe(true)
    expect(externalHub.buildMismatch).toBe(false)

    // Scenario 4: Host V2 missing V1->V2 step + V1 Browser -> immediate COMPAT_STEP_MISSING (no timeout!)
    const missingStep = await runHubE2eeRenameScenario({
      browserVersion: 1,
      browserSteps: [],
      hostVersion: 2,
      hostSteps: [],
      hostBuildId: 'host-v2',
      hubBuildId: 'hub-v1',
      hubWsUrl: 'wss://hub.local.test/ws',
      localBuildId: 'hub-v1'
    })
    expect(missingStep.connected.ok).toBe(false)
    expect(missingStep.compatError).toMatchObject({
      code: 'COMPAT_STEP_MISSING',
      layer: 'e2ee',
      localVersion: 2,
      remoteVersion: 1,
      upgradeTarget: 'node'
    })
  })

  it('does not let an external Hub welcome overwrite a latched same-origin buildMismatch flag', async () => {
    resetHubClientMemoryForTests()
    const origWin = (globalThis as { window?: unknown }).window
    const origDoc = globalThis.document
    const fakeLocation = {
      protocol: 'https:',
      host: 'hub.local.test',
      origin: 'https://hub.local.test',
      search: '',
      hash: ''
    }
    Object.defineProperty(globalThis, 'location', { value: fakeLocation, configurable: true })
    Object.defineProperty(globalThis, 'window', {
      value: { location: fakeLocation, isSecureContext: true, history: { replaceState: () => {} } },
      configurable: true
    })
    Object.defineProperty(globalThis, 'document', {
      value: {
        querySelector: (sel: string) =>
          sel === 'meta[name="harbor-access"][content="hub"]'
            ? { getAttribute: () => 'hub' }
            : sel === 'meta[name="harbor-build-id"]'
              ? { getAttribute: () => 'hub-build-v1' }
              : null
      },
      configurable: true
    })

    const hostKey = generateEd25519KeyPair()
    const hostId = nodeIdFromPublicKey(hostKey.publicKey)
    let nextHubBuildId = 'hub-build-v2'

    class StubHubWs {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSING = 2
      static readonly CLOSED = 3
      readyState = 1
      binaryType: BinaryType = 'arraybuffer'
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
              serverTimeMs: Date.now(),
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: 1,
              capabilities: [...HUB_CAPABILITIES],
              maxFrameBytes: 4 * 1024 * 1024
            })
          })
        })
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>
        if (msg.type === 'hub.auth_client') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.welcome',
                connectionId: 'hc_latch',
                actorId: msg.clientId,
                role: 'client',
                serverTimeMs: Date.now(),
                compatTag: COMPAT_PROTOCOL_TAG,
                protocolVersion: 1,
                wireVersion: 1,
                buildId: nextHubBuildId,
                capabilities: [...HUB_CAPABILITIES],
                effectiveCapabilities: [...HUB_CAPABILITIES],
                maxFrameBytes: 4 * 1024 * 1024
              })
            })
          })
          return
        }
        if (msg.type === 'hub.relay') {
          // Stop after welcome; we only need to observe the buildMismatch state.
          queueMicrotask(() => this.close(1000, 'done'))
        }
      }
      close(code = 1000, reason = '') {
        this.readyState = 3
        this.onclose?.({ code, reason })
      }
    }

    globalThis.WebSocket = StubHubWs as unknown as typeof WebSocket
    try {
      // 1) Same-origin Hub mismatch latches getLastHubBuildMismatch() === true
      saveStoredHubTarget({ nodeId: hostId, hubWsUrl: 'wss://hub.local.test/ws', pairedAtMs: Date.now() })
      const c1 = createProtocolClient({ wsUrl: 'wss://hub.local.test/ws', token: 'e2ee', localBuildId: 'hub-build-v1' })
      await c1.connect()
      expect(getLastHubBuildMismatch()).toBe(true)
      c1.disconnect()

      // 2) Subsequent external Hub welcome MUST NOT clear the latched same-origin mismatch
      nextHubBuildId = 'external-hub-build-99'
      saveStoredHubTarget({ nodeId: hostId, hubWsUrl: 'wss://external.hub.test/ws', pairedAtMs: Date.now() })
      const c2 = createProtocolClient({ wsUrl: 'wss://external.hub.test/ws', token: 'e2ee', localBuildId: 'hub-build-v1' })
      await c2.connect()
      expect(c2.getConnectionSnapshot().buildMismatch).toBe(false)
      expect(getLastHubBuildMismatch()).toBe(true)
      c2.disconnect()

      // 3) After reload/match with same-origin Hub, it clears cleanly to false
      nextHubBuildId = 'hub-build-v1'
      saveStoredHubTarget({ nodeId: hostId, hubWsUrl: 'wss://hub.local.test/ws', pairedAtMs: Date.now() })
      const c3 = createProtocolClient({ wsUrl: 'wss://hub.local.test/ws', token: 'e2ee', localBuildId: 'hub-build-v1' })
      await c3.connect()
      expect(getLastHubBuildMismatch()).toBe(false)
      c3.disconnect()
    } finally {
      Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true })
      Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true })
      resetHubClientMemoryForTests()
    }
  })
})
