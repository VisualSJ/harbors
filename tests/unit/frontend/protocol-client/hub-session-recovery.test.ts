import { connectionService } from '../../../../frontend/state-connection/index.js'
import { authenticate } from '../../../../frontend/protocol-client/internal/boot-channel.js'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DIRECT, DIRECT_FULL, DIRECT_MDNS, DIRECT_ROAM, officialBrowserOrigin, buildPairUrl, canonicalizeE2eeCapabilities, CLIENT_CAPABILITIES, COMPAT_PROTOCOL_TAG, COMPAT_PROTOCOL_VERSION, computeE2eeTranscriptHash, createE2eeChannel, deriveE2eeSessionKeys, generateEd25519KeyPair, generateX25519KeyPair, HUB_CAPABILITIES, nodeIdFromPublicKey, randomHex, SERVER_CAPABILITIES, signE2eeTranscript } from '@harbor/contracts'
import { cancelActiveHubPairing, consumePairFragmentFromLocation, resetHubClientMemoryForTests, resolveHubEndpointConfig, saveStoredHubTarget } from '../../../../frontend/protocol-client/index.js'
import {
  selectHubTarget, removeStoredHubTarget, createHubE2eeSocket,
  getOrCreateBrowserDeviceSigner, hubBrowserAccess, listStoredHubTargets, onHubTargetsChanged
} from '../../../../frontend/protocol-client/internal/hub-e2ee.js'

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
})

afterEach(() => {
  resetHubClientMemoryForTests()
  vi.unstubAllGlobals()
})

it.each([
  false, true, 'switch', 'pending', 'same', 'forget', 'abort', 'adopted',
  'handoff', 'official', 'transport', 'handoff-switch', 'before-open', 'after-open',
  'hidden', 'offline', 'standalone-wake', 'wake-switch', 'hidden-cancel'
] as const)('isolates handshake owners and releases stale sessions (scenario or RTC %s)', async (scenario) => {
  const rtc = scenario === true
  const official = scenario === 'official' || scenario === 'transport'
  const shared = typeof scenario === 'string' && !official
  const second = generateEd25519KeyPair()
  const b = nodeIdFromPublicKey(second.publicKey)
  let deliver!: (state: string) => void
  let waiting!: () => void
  const delayed = new Promise<void>(resolve => { waiting = resolve })
  vi.stubGlobal('RTCPeerConnection', rtc ? class {} : undefined)
  vi.stubGlobal('navigator', { userAgent: 'fixture', onLine: true })
  const add = vi.fn()
  const remove = vi.fn()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  const hostKey = generateEd25519KeyPair()
  const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
  const loc = new URL(shared ? 'https://shared.invalid/' : officialBrowserOrigin(targetNodeId))
  const localData = new Map<string, string>()
  const sessionData = new Map<string, string>()

  vi.stubGlobal('location', loc)
  vi.stubGlobal('window', { isSecureContext: true, location: loc, addEventListener: add, removeEventListener: remove })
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
    addEventListener: add, removeEventListener: remove,
    querySelector: (sel: string) => (sel.includes('content="hub"') ? {} : null)
  })

  saveStoredHubTarget({
    nodeId: targetNodeId,
    hubWsUrl: `wss://${loc.host}/ws`,
    pairedAtMs: 1_000,
    name: 'Studio Mac'
  })

  if (shared) {
    saveStoredHubTarget({ nodeId: b, hubWsUrl: 'wss://shared.invalid/ws', pairedAtMs: 1000 })
    selectHubTarget(targetNodeId)
  }
  const first = hostKey
  let respondToPings = true
  const createdSockets: FakeHubWs[] = []

  class FakeHubWs {
    static OPEN = 1
    static CONNECTING = 0
    readyState = 1
    closed = false
    sent: Record<string, unknown>[] = []
    onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null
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
      const hostKey = msg.toId === b ? second : first
      const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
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
            [
              ...SERVER_CAPABILITIES.filter((c) => CLIENT_CAPABILITIES.includes(c as (typeof CLIENT_CAPABILITIES)[number])),
              ...(rtc ? [DIRECT, DIRECT_FULL, DIRECT_ROAM] : [])
            ]
          )
          const canonicalHubKey = shared ? 'wss://shared.invalid/ws' : 'wss://relay.itharbors.com/ws'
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
          if ((shared || official) && this === createdSockets[0]) {
            const receive = this.onmessage!
            deliver = state => receive({ data: JSON.stringify({ type: 'hub.relay', fromId: targetNodeId,
              channelId: msg.channelId, payload: { kind: 'e2ee.state', state, expiresAtMs: Date.now() + 120000 } }) })
            waiting()
            return
          }
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: targetNodeId,
                toId: 'client',
                channelId: msg.channelId,
                payload: { kind: 'e2ee.state', state: 'authorized' }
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
    if (scenario === 'standalone-wake' || scenario === 'wake-switch' || scenario === 'hidden-cancel') {
      const events = new Map<string, () => void>()
      add.mockImplementation((name: string, fn: () => void) => events.set(name, fn))
      const opening = hubBrowserAccess('status')
      Object.assign(document, { hidden: true })
      await getOrCreateBrowserDeviceSigner()
      await vi.advanceTimersByTimeAsync(1000)
      expect(createdSockets).toHaveLength(0)
      if (scenario === 'hidden-cancel') {
        cancelActiveHubPairing()
        await expect(opening).rejects.toThrow('Access cancelled')
        expect(remove).toHaveBeenCalledWith('visibilitychange', events.get('visibilitychange'))
        expect(createdSockets).toHaveLength(0)
        return
      }
      Object.assign(document, { hidden: false })
      events.get('visibilitychange')!()
      if (scenario === 'wake-switch') {
        selectHubTarget(b)
        await expect(opening).rejects.toThrow('Access cancelled')
        expect(resolveHubEndpointConfig().targetNodeId).toBe(b)
        expect(createdSockets).toHaveLength(0)
        return
      }
      await delayed
      deliver('authorized')
      expect(await opening).toMatchObject({ state: 'authorized' })
      expect(createdSockets).toHaveLength(1)
      return
    }
    if (scenario === 'hidden' || scenario === 'offline') {
      const watcher = connectionService.watchAccess(vi.fn(), vi.fn())
      vi.advanceTimersByTime(0)
      Object.assign(document, { hidden: scenario === 'hidden' })
      Object.assign(navigator, { onLine: scenario !== 'offline' })
      await getOrCreateBrowserDeviceSigner()
      await vi.advanceTimersByTimeAsync(5000)
      expect(createdSockets).toHaveLength(0)
      Object.assign(document, { hidden: false })
      Object.assign(navigator, { onLine: true })
      watcher.wake()
      watcher.wake()
      await vi.advanceTimersByTimeAsync(1)
      expect(createdSockets).toHaveLength(1)
      watcher.dispose()
      return
    }
    if (official || scenario === 'handoff' || scenario === 'handoff-switch') {
      const key = 'harbor.boot.resume.v1'
      sessionData.set(key, 'draft')
      const result = official ? authenticate({} as HTMLElement).catch(e => e.message) : hubBrowserAccess('status')
      await delayed
      deliver('pending')
      await vi.advanceTimersByTimeAsync(1)
      deliver('authorized')
      const ws = createdSockets[0]!
      const channelId = ws.sent.find(frame => frame.type === 'hub.relay')!.channelId
      const end = (fromId: string, channel: unknown, toId?: string) => ws.onmessage?.({ data: JSON.stringify({
        type: 'hub.relay', fromId, toId, channelId: channel, payload: { kind: 'e2ee.close', code: 4003 }
      }) })
      ws.onmessage?.({ data: new ArrayBuffer(0) })
      ws.onmessage?.({ data: 'not JSON' })
      end(b, channelId)
      end(targetNodeId, 'wrong')
      end(targetNodeId, channelId, b)
      expect(ws.closed).toBe(false)
      expect(sessionData.get(key)).toBe('draft')
      if (scenario === 'handoff-switch') {
        // A picker can select B synchronously in response to losing the grant for A.
        const stop = onHubTargetsChanged(() => {
          stop()
          selectHubTarget(b)
        })
        end(targetNodeId, channelId)
        expect(ws.closed).toBe(true)
        expect(resolveHubEndpointConfig().targetNodeId).toBe(b)
        expect(await hubBrowserAccess('status')).toEqual({ state: 'authorized' })
        expect(listStoredHubTargets().map(t => t.nodeId)).toEqual([b])
        expect(createdSockets).toHaveLength(2)
        return
      }
      Object.assign(document, { hidden: true })
      if (scenario === 'transport') ws.close(4003)
      else end(targetNodeId, channelId)
      expect(ws.closed).toBe(true)
      expect(sessionData.has(key)).toBe(scenario !== 'official')
      expect(resolveHubEndpointConfig().targetNodeId === targetNodeId).toBe(scenario === 'transport')
      Object.assign(document, { hidden: false })
      await vi.advanceTimersByTimeAsync(800)
      if (official) expect(await result).toBe(scenario === 'transport' ? 'admission' : 'access')
      else expect(await hubBrowserAccess('status')).toMatchObject({ revoked: true })
      expect(createdSockets).toHaveLength(1)
      return
    }
    if (scenario === 'before-open' || scenario === 'after-open') {
      const opening = hubBrowserAccess('status')
      await delayed
      deliver('authorized')
      expect(await opening).toEqual({ state: 'authorized' })
      const socket = createHubE2eeSocket()
      const opened = vi.fn()
      const closed = vi.fn()
      socket.onopen = opened
      socket.onclose = closed
      const ws = createdSockets[0]!
      const channelId = ws.sent.find(frame => frame.type === 'hub.relay')!.channelId
      const send = (message: object) => ws.onmessage?.({ data: JSON.stringify(message) })
      const channel = { type: 'hub.relay', fromId: targetNodeId, channelId }
      const revoke = { ...channel, payload: { kind: 'e2ee.close', code: 4003 } }
      send({ type: 'hub.pong' })
      send({ ...channel, payload: { kind: 'e2ee.state', state: 'authorized' } })
      if (scenario === 'after-open') await vi.advanceTimersByTimeAsync(0)
      send({ ...revoke, toId: b })
      expect(closed).not.toHaveBeenCalled()
      expect(resolveHubEndpointConfig().targetNodeId).toBe(targetNodeId)
      send({ ...revoke, toId: socket.authenticatedDeviceId })
      send({ ...revoke, toId: socket.authenticatedDeviceId })
      await vi.advanceTimersByTimeAsync(0)
      expect(opened).toHaveBeenCalledTimes(scenario === 'after-open' ? 1 : 0)
      expect(closed).toHaveBeenCalledOnce()
      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ code: 4003 }))
      expect(socket.readyState).toBe(3)
      expect(listStoredHubTargets().map(t => t.nodeId)).toEqual([b])
      expect(createdSockets).toHaveLength(1)
      return
    }
    if (shared) {
      const controller = new AbortController()
      const old = hubBrowserAccess('status', undefined, { signal: controller.signal }).catch(() => null)
      await delayed
      const a = createdSockets[0]!
      if (scenario === 'pending') {
        deliver('pending')
        expect((await old)?.state).toBe('pending')
        for (let i = 0; i < 149; i++) {
          await vi.advanceTimersByTimeAsync(800)
          expect((await hubBrowserAccess('status')).state).toBe('pending')
        }
        expect(createdSockets).toHaveLength(1)
        a.close(1006)
        expect((await hubBrowserAccess('status')).state).toBe('expired')
        expect(createdSockets).toHaveLength(1)
      } else if (scenario === 'abort') {
        controller.abort()
        expect(a.closed).toBe(true)
        selectHubTarget(b)
      } else if (scenario === 'adopted') {
        deliver('authorized')
        expect((await old)?.state).toBe('authorized')
        const first = createHubE2eeSocket()
        await vi.advanceTimersByTimeAsync(0)
        expect(first.readyState).toBe(1)
        const late = a.onclose
        selectHubTarget(b)
        expect(first.readyState).toBe(3)
        late?.({ code: 4003, reason: 'revoked' })
      } else if (scenario === 'switch') selectHubTarget(b)
      else if (scenario === 'forget') {
        removeStoredHubTarget(targetNodeId)
        selectHubTarget(b)
      }
      const expected = scenario === 'same' || scenario === 'pending' ? targetNodeId : b
      expect((await hubBrowserAccess('status')).state).toBe('authorized')
      const current = createHubE2eeSocket()
      await vi.advanceTimersByTimeAsync(0)
      for (const state of ['authorized', 'denied', 'revoked', 'pending']) {
        deliver(state)
        expect(resolveHubEndpointConfig().targetNodeId).toBe(expected)
        expect(createdSockets[1]!.closed).toBe(false)
        expect((await hubBrowserAccess('status')).state).toBe('authorized')
      }
      expect(a.closed).toBe(true)
      expect(current.readyState).toBe(1)
      current.close()
      await old
      return
    }
    // 1. Initial authorization establishes 1 Hub WebSocket
    const initialStatus = await hubBrowserAccess('status')
    expect(initialStatus).toEqual({ state: 'authorized' })
    expect(createdSockets).toHaveLength(1)
    const primaryWs = createdSockets[0]!

    // A browser policy can disable WebRTC without preventing a Relay-only workbench.
    const init = primaryWs.sent
      .map(message => message.payload as { kind?: string; capabilities?: string[] } | undefined)
      .find(payload => payload?.kind === 'e2ee.init')
    expect(init?.capabilities).toContain('host-workbench-v1')
    for (const feature of [DIRECT, DIRECT_FULL, DIRECT_ROAM, DIRECT_MDNS]) {
      if (rtc && feature !== DIRECT_MDNS) expect(init?.capabilities).toContain(feature)
      else expect(init?.capabilities).not.toContain(feature)
    }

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
    expect(add.mock.calls.map(([key]) => key)).toEqual(rtc ? ['online', 'offline', 'pageshow', 'visibilitychange'] : [])
    expect(remove.mock.calls).toEqual(add.mock.calls)
    const sent = primaryWs.sent.length
    vSocket.close()
    await vi.advanceTimersByTimeAsync(30000)
    expect(onClose).toHaveBeenCalledOnce()
    expect(primaryWs.sent).toHaveLength(sent)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('treats Hub 4001 invite_expired as explicit expired without degrading to unpaired/error, preserves #pair state on expired/denied, and lets paired devices bypass stale invites', async () => {
  const hostKey = generateEd25519KeyPair()
  const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
  const pairHref = buildPairUrl({
    baseUrl: officialBrowserOrigin(targetNodeId),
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
    hubWsUrl: `wss://${loc.host}/ws`,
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
              payload: { kind: 'e2ee.state', state: 'authorized' }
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
