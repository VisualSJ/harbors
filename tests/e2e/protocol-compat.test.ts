import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  decodeJsonPayload,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  generateEd25519KeyPair,
  HelloResultSchema,
  nodeIdFromPublicKey,
  PROTOCOL_VERSION,
  ProtocolCompatErrorSchema,
  randomHex,
  RPC_METHOD,
  signHubChallenge,
  type CompatStep,
  type HubEnvelopePayload,
  type HubServerMessage,
  type RpcResponse
} from '@harbor/contracts'
import { createHubServer } from '../../hub/server/index.js'
import { createHubConnector } from '../../server/nodes/internal/hub-connector.js'
import { createPeerHandshakeManager } from '../../server/nodes/internal/peer-e2ee.js'
import { createDefaultAuthzPort } from '../../server/auth/index.js'
import { createBrowserE2eeManager } from '../../server/nodes/internal/browser-e2ee.js'
import { startWsTransport } from '../../server/transport-ws/index.js'
import { startUnixTransport } from '../../server/transport-unix/index.js'

function waitMessages(ws: WebSocket, count: number): Promise<HubServerMessage[]> {
  return new Promise((resolve, reject) => {
    const out: HubServerMessage[] = []
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} messages (got ${out.length})`)), 3000)
    const onMsg = (raw: Buffer) => {
      out.push(JSON.parse(raw.toString('utf8')) as HubServerMessage)
      if (out.length >= count) {
        clearTimeout(timer)
        ws.off('message', onMsg)
        resolve(out)
      }
    }
    ws.on('message', onMsg)
  })
}

describe('ADR-0020 stage 2 protocol compatibility acceptance', () => {
  it('rejects pre-baseline Hub node without compatTag by sending structured hub.error before short 4002 close', async () => {
    const hub = await createHubServer({ host: '127.0.0.1', port: 0, publicMode: true })
    try {
      const ws = new WebSocket(hub.wsUrl)
      const [challenge] = await waitMessages(ws, 1)
      expect(challenge?.type).toBe('hub.challenge')
      if (challenge?.type !== 'hub.challenge') return
      expect(challenge.compatTag).toBe(COMPAT_PROTOCOL_TAG)
      expect(challenge.protocolVersion).toBe(COMPAT_PROTOCOL_VERSION)

      const key = generateEd25519KeyPair()
      const nodeId = nodeIdFromPublicKey(key.publicKey)
      const received: HubServerMessage[] = []
      ws.on('message', (raw) => received.push(JSON.parse(raw.toString('utf8')) as HubServerMessage))
      const closed = once(ws, 'close')
      ws.send(
        JSON.stringify({
          type: 'hub.auth',
          role: 'node',
          nodeId,
          publicKey: key.publicKey,
          signature: signHubChallenge('node', challenge.nonce, nodeId, nodeId, key.secretKey),
          protocolVersion: 1 // bare numeric 1 without compatTag!
        })
      )
      const [code, reasonBuf] = await closed
      expect(code).toBe(4002)
      const reason = String(reasonBuf)
      expect(reason).toBe('legacy pre-baseline')
      expect(reason.length).toBeLessThan(64)

      const errMsg = received.find((m) => m.type === 'hub.error')
      expect(errMsg?.type).toBe('hub.error')
      if (errMsg?.type === 'hub.error') {
        expect(ProtocolCompatErrorSchema.parse(errMsg.compatError)).toMatchObject({
          code: 'LEGACY_PRE_BASELINE',
          layer: 'hub',
          localVersion: COMPAT_PROTOCOL_VERSION,
          remoteVersion: 1,
          upgradeTarget: 'node'
        })
      }
    } finally {
      await hub.close()
    }
  })

  it('rejects oversized relay frames per path maxFrameBytes without disconnecting other sessions on the same Hub', async () => {
    const secret = 'relay-limit-test-secret-0123456789'
    const hub = await createHubServer({ host: '127.0.0.1', port: 0, secret })
    async function connectPrivate(maxFrameBytes: number, capabilities = ['e2ee-relay']) {
      const key = generateEd25519KeyPair()
      const nodeId = nodeIdFromPublicKey(key.publicKey)
      const ws = new WebSocket(hub.wsUrl)
      const [ch] = await waitMessages(ws, 1)
      if (!ch || ch.type !== 'hub.challenge') throw new Error('expected challenge')
      const { computeHubAuthHmac } = await import('@harbor/contracts')
      const messages: HubServerMessage[] = []
      ws.on('message', (raw) => messages.push(JSON.parse(raw.toString('utf8')) as HubServerMessage))
      ws.send(
        JSON.stringify({
          type: 'hub.auth',
          role: 'node',
          nodeId,
          publicKey: key.publicKey,
          signature: signHubChallenge('node', ch.nonce, nodeId, nodeId, key.secretKey),
          secretHmac: computeHubAuthHmac(secret, ch.nonce, nodeId),
          visibility: 'discoverable',
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: COMPAT_PROTOCOL_VERSION,
          capabilities,
          maxFrameBytes
        })
      )
      await vi.waitFor(() => expect(messages.some((m) => m.type === 'hub.welcome')).toBe(true))
      return { nodeId, ws, messages }
    }

    try {
      const sender = await connectPrivate(8192)
      const smallReceiver = await connectPrivate(1024)
      const healthyPeer = await connectPrivate(8192)

      // Oversized frame for sender -> smallReceiver (exceeds 1024, below Hub 4 MiB global limit)
      sender.ws.send(
        JSON.stringify({
          type: 'hub.relay',
          toId: smallReceiver.nodeId,
          channelId: 'ch_big',
          payload: { kind: 'e2ee.frame', seq: 1, data: 'A'.repeat(2048) }
        })
      )

      await vi.waitFor(() =>
        expect(sender.messages.some((m) => m.type === 'hub.error' && m.code === 'FRAME_LIMIT_EXCEEDED')).toBe(true)
      )
      const errMsg = sender.messages.find((m) => m.type === 'hub.error')
      if (errMsg?.type === 'hub.error') {
        expect(errMsg.compatError).toMatchObject({
          code: 'FRAME_LIMIT_EXCEEDED',
          layer: 'hub',
          upgradeTarget: 'remote'
        })
      }
      // Adding fromId on the outbound hop is enough to exceed the receiver's budget.
      const edge = JSON.stringify({
        type: 'hub.relay', toId: smallReceiver.nodeId, channelId: 'ch_edge',
        payload: { kind: 'e2ee.frame', seq: 1, data: 'A'.repeat(800) }
      })
      expect(Buffer.byteLength(edge)).toBeLessThan(1024)
      sender.ws.send(edge)
      await vi.waitFor(() => expect(sender.messages.filter(m =>
        m.type === 'hub.error' && m.code === 'FRAME_LIMIT_EXCEEDED')).toHaveLength(2))
      expect(smallReceiver.messages.some(m => m.type === 'hub.relay')).toBe(false)
      // Sender and other sessions stay open and healthy!
      expect(sender.ws.readyState).toBe(WebSocket.OPEN)
      expect(smallReceiver.ws.readyState).toBe(WebSocket.OPEN)
      expect(healthyPeer.ws.readyState).toBe(WebSocket.OPEN)

      sender.ws.send(
        JSON.stringify({
          type: 'hub.relay',
          toId: healthyPeer.nodeId,
          channelId: 'ch_ok',
          payload: { kind: 'e2ee.frame', seq: 1, data: 'b2s=' }
        })
      )
      await vi.waitFor(() =>
        expect(healthyPeer.messages.some((m) => m.type === 'hub.relay' && m.channelId === 'ch_ok')).toBe(true)
      )

      const limited = await connectPrivate(8192, [])
      limited.ws.send(JSON.stringify({ type: 'hub.query_directory' }))
      sender.ws.send(JSON.stringify({
        type: 'hub.relay', toId: limited.nodeId, channelId: 'ch_limited',
        payload: { kind: 'e2ee.frame', seq: 1, data: 'b2s=' }
      }))
      await vi.waitFor(() => {
        for (const endpoint of [sender, limited]) {
          expect(endpoint.messages.some(m => m.type === 'hub.error' && m.code === 'CAPABILITY_PATH_UNSUPPORTED')).toBe(true)
        }
      })
      expect(limited.messages.some(m => m.type === 'hub.relay' || m.type === 'hub.directory')).toBe(false)
      limited.ws.close()
      sender.ws.close()
      smallReceiver.ws.close()
      healthyPeer.ws.close()
    } finally {
      await hub.close()
    }
  })

  it('rejects pre-baseline WS hello with structured error and returns HelloResultSchema for valid connections', async () => {
    const token = 'ws-compat-test-token'
    const serverRes = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      token,
      buildId: 'daemon-build-v4',
      sameOriginDeployment: true,
      handler: {
        onRpcRequest: async (_conn, req) => ({ id: req.id, result: { ok: true } })
      }
    })
    expect(serverRes.ok).toBe(true)
    if (!serverRes.ok) return

    try {
      // Pre-baseline client: bare protocolVersion: 1 without compatTag
      const legacyWs = new WebSocket(serverRes.value.wsUrl)
      await once(legacyWs, 'open')
      const dec = new FrameDecoder()
      const legacyMsgs: RpcResponse[] = []
      legacyWs.on('message', (data: Buffer) => {
        const res = dec.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
        if (!res.ok) return
        for (const f of res.value) {
          if (f.kind === FRAME_KIND.CTRL_RPC_RES) {
            const j = decodeJsonPayload<RpcResponse>(f.payload)
            if (j.ok) legacyMsgs.push(j.value)
          }
        }
      })
      const closed = once(legacyWs, 'close')
      const legacyHello = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: 'h-legacy',
        method: RPC_METHOD.HELLO,
        params: { protocolVersion: PROTOCOL_VERSION, token, clientKind: 'frontend', capabilities: [] }
      })
      if (legacyHello.ok) legacyWs.send(legacyHello.value)
      const [code, reasonBuf] = await closed
      expect(code).toBe(4002)
      expect(String(reasonBuf)).toBe('legacy pre-baseline')
      expect(ProtocolCompatErrorSchema.parse(legacyMsgs[0]?.error?.details?.compatError)).toMatchObject({
        code: 'LEGACY_PRE_BASELINE',
        layer: 'rpc',
        upgradeTarget: 'frontend'
      })

      // Valid client with differing same-origin buildId -> connected + buildIdMismatch: true
      const validWs = new WebSocket(serverRes.value.wsUrl)
      await once(validWs, 'open')
      const dec2 = new FrameDecoder()
      const validMsgs: RpcResponse[] = []
      validWs.on('message', (data: Buffer) => {
        const res = dec2.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
        if (!res.ok) return
        for (const f of res.value) {
          if (f.kind === FRAME_KIND.CTRL_RPC_RES) {
            const j = decodeJsonPayload<RpcResponse>(f.payload)
            if (j.ok) validMsgs.push(j.value)
          }
        }
      })
      const validHello = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: 'h-ok',
        method: RPC_METHOD.HELLO,
        params: {
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: COMPAT_PROTOCOL_VERSION,
          token,
          clientKind: 'frontend',
          capabilities: ['binary-frames'],
          buildId: 'web-build-v3'
        }
      })
      if (validHello.ok) validWs.send(validHello.value)
      await vi.waitFor(() => expect(validMsgs).toHaveLength(1))
      const parsed = HelloResultSchema.parse(validMsgs[0]?.result)
      expect(parsed).toMatchObject({
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        wireVersion: COMPAT_PROTOCOL_VERSION,
        authenticated: true,
        buildId: 'daemon-build-v4',
        buildIdMismatch: true
      })
      validWs.close()
    } finally {
      await serverRes.value.close()
    }
  })

  it('rejects Unix Socket CLI/Daemon buildId mismatch with update/restart guidance', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'harbor-unix-build-'))
    const socketPath = join(dir, 'daemon.sock')
    const token = 'unix-build-token'
    const serverRes = await startUnixTransport({
      socketPath,
      token,
      buildId: 'daemon-v2',
      handler: { onRpcRequest: async (_conn, req) => ({ id: req.id, result: {} }) }
    })
    expect(serverRes.ok).toBe(true)
    if (!serverRes.ok) return

    async function sendUnixHello(buildId?: string, legacy = false) {
      const sock = connect(socketPath)
      await once(sock, 'connect')
      const dec = new FrameDecoder()
      const resPromise = new Promise<RpcResponse>((resolve) => {
        sock.on('data', (chunk: Buffer) => {
          const d = dec.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
          if (!d.ok) return
          for (const f of d.value) {
            if (f.kind === FRAME_KIND.CTRL_RPC_RES) {
              const j = decodeJsonPayload<RpcResponse>(f.payload)
              if (j.ok) resolve(j.value)
            }
          }
        })
      })
      const hello = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: 'u-hello',
        method: RPC_METHOD.HELLO,
        params: {
          ...(!legacy && { compatTag: COMPAT_PROTOCOL_TAG }),
          protocolVersion: PROTOCOL_VERSION,
          capabilities: ['binary-frames', 'unsupported'],
          token,
          clientKind: 'cli',
          ...(buildId ? { buildId } : {})
        }
      })
      if (hello.ok) sock.write(hello.value)
      const res = await resPromise
      sock.destroy()
      return res
    }

    try {
      const legacy = await sendUnixHello('daemon-v2', true)
      expect(legacy.error?.details).toMatchObject({ compatError: { code: 'LEGACY_PRE_BASELINE' } })
      const mismatch = await sendUnixHello('cli-v1')
      expect(mismatch.error?.code).toBe('CONFLICT')
      expect(mismatch.error?.message).toContain('本机 CLI 与 Daemon 构建不一致')
      expect(mismatch.error?.details).toMatchObject({ buildMismatch: true, upgradeTarget: 'local' })

      const okMatch = await sendUnixHello('daemon-v2')
      expect(okMatch.error).toBeUndefined()
      expect(okMatch.result).toMatchObject({ authenticated: true, buildId: 'daemon-v2', capabilities: ['binary-frames'] })
    } finally {
      await serverRes.value.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('blocks E2EE downgrade tampering on Hub without affecting healthy peer sessions, and supports cross-generation CompatStep hook', async () => {
    const keyA = generateEd25519KeyPair()
    const keyB = generateEd25519KeyPair()
    const keyC = generateEd25519KeyPair()
    const idA = nodeIdFromPublicKey(keyA.publicKey)
    const idB = nodeIdFromPublicKey(keyB.publicKey)
    const idC = nodeIdFromPublicKey(keyC.publicKey)

    const v1ToV2Spy = {
      up: vi.fn((msg: unknown) => {
        const m = msg as Record<string, unknown>
        return m.type === 'response' && m.result && typeof m.result === 'object'
          ? { ...m, result: { ...(m.result as Record<string, unknown>), v2Added: 'default' } }
          : msg
      }),
      down: vi.fn((msg: unknown) => {
        const m = msg as Record<string, unknown>
        if (m.type === 'response' && m.result && typeof m.result === 'object') {
          const copy = { ...(m.result as Record<string, unknown>) }
          delete copy.v2Added
          return { ...m, result: copy }
        }
        return msg
      })
    }
    const compatStep: CompatStep = { fromVersion: 1, toVersion: 2, up: v1ToV2Spy.up, down: v1ToV2Spy.down }

    let tamperNextInit = false
    const managers = new Map<string, ReturnType<typeof createPeerHandshakeManager>>()

    const makePeer = (
      id: string,
      key: typeof keyA,
      protocolVersion: number,
      compatSteps?: CompatStep[]
    ) => {
      const mgr = createPeerHandshakeManager({
        identity: { nodeId: id, publicKey: key.publicKey, secretKey: key.secretKey },
        protocolVersion,
        compatSteps,
        ...(id === idC ? { capabilities: ['workbench'], maxFrameBytes: 8192 } : {}),
        getRelayNegotiation: () => ({ maxFrameBytes: id === idA ? 4096 : 4 * 1024 * 1024 }),
        sendRelay(_hubId, toId, channelId, payload) {
          let forwarded: HubEnvelopePayload = payload
          if (tamperNextInit && payload.kind === 'e2ee.init') {
            tamperNextInit = false
            forwarded = { ...payload, capabilities: [] }
          }
          // Capture e2ee.resp tampering separately by test flag
          if (toId === idA && tamperNextResp && payload.kind === 'e2ee.resp') {
            tamperNextResp = false
            forwarded = { ...payload, capabilities: [] }
          }
          queueMicrotask(() => managers.get(toId)?.handleRelay('hub', id, channelId, forwarded))
          return true
        },
        getKnownPeer: () => ({ nodeId: id, allowWorkbench: true }),
        getLocalPermissions: () => ({
          name: id.slice(0, 6),
          pairingVersion: 2,
          grant: 'none',
          workbench: true,
          syncTasks: false
        }),
        verifyAndConsumeInvite: () => false,
        onAutoPairWithInvite: () => {},
        onQueueSasApproval: () => {},
        onRouteEstablished: () => {},
        onRouteUpdated: () => {},
        onRouteClosed: () => {},
        onExecuteRequest: async () => ({ v2Added: 'from-v2', ok: true }),
        onStreamPacket: () => {},
        onReleaseChannel: () => {}
      })
      managers.set(id, mgr)
      return mgr
    }

    let tamperNextResp = false
    const peerA_V2 = makePeer(idA, keyA, 2, [compatStep])
    const peerB_V1 = makePeer(idB, keyB, 1) // low version, NO compatSteps
    makePeer(idC, keyC, 2, [compatStep]) // same-generation peer

    // 1. Tampered e2ee.resp capability downgrade must fail verification!
    tamperNextResp = true
    await expect(
      peerA_V2.initiatePeerChannel({ hubId: 'hub', targetNodeId: idC, localName: 'A', timeoutMs: 2000 })
    ).rejects.toThrow(/篡改|降级|签名/)

    // 2. Healthy same-generation peer channel (V2 <-> V2) works with zero transform calls
    const sameGenRoute = await peerA_V2.initiatePeerChannel({
      hubId: 'hub',
      targetNodeId: idC,
      localName: 'A',
      timeoutMs: 2000
    })
    expect(sameGenRoute.negotiation).toMatchObject({
      wireVersion: 2, maxFrameBytes: 4096, effectiveCapabilities: ['workbench']
    })
    await expect(sameGenRoute.call({ op: 'taskSync', versionVector: {} })).rejects.toThrow(/协商/)
    await expect(sameGenRoute.call({ op: 'send', sessionId: 's', text: 'x'.repeat(5000) })).rejects.toThrow(/BACKPRESSURE/)
    await expect(sameGenRoute.call({ op: 'list' })).resolves.toMatchObject({ ok: true })
    expect(v1ToV2Spy.up).not.toHaveBeenCalled()
    expect(v1ToV2Spy.down).not.toHaveBeenCalled()

    // 3. Cross-generation peer channel (V2 <-> V1): wireVersion=1, high version runs compat chain!
    const crossRoute = await peerB_V1.initiatePeerChannel({
      hubId: 'hub',
      targetNodeId: idA,
      localName: 'B',
      timeoutMs: 2000
    })
    expect(crossRoute.negotiation?.wireVersion).toBe(1)
    const result = await crossRoute.call({ op: 'list' })
    expect(result).toEqual({ ok: true }) // v2Added stripped by high-version down()!
    expect(v1ToV2Spy.down).toHaveBeenCalled()
    expect(v1ToV2Spy.up).toHaveBeenCalled()

    sameGenRoute.close()
    crossRoute.close()

    // 4. Browser E2EE rejects pre-baseline e2ee.init lacking compatTag with structured 4002 close
    const sent: HubEnvelopePayload[] = []
    const browserMgr = createBrowserE2eeManager({
      identity: { nodeId: idA, publicKey: keyA.publicKey, secretKey: keyA.secretKey },
      devices: {
        listHubDevices: () => [],
        allowedDeviceIds: () => [],
        approvePublicKey: () => {
          throw new Error('unused')
        },
        authorizePublicKey: () => undefined,
        setDeviceExpiry: () => false,
        touchActiveDevice: () => false,
        revoke: () => false,
        sweep: () => {}
      },
      bridge: {
        bootId: 'boot_1',
        onConnect: () => {},
        onDisconnect: () => {},
        onRpcRequest: async (_c, r) => ({ id: r.id, result: {} }),
        onPtyWrite: () => {},
        onPtyFencedWrite: () => {},
        onPtyFlow: () => {}
      },
      authz: createDefaultAuthzPort(),
      getLocalName: () => 'Host',
      getHubName: () => 'Hub',
      verifyAndBindInvite: () => false,
      consumeInvite: () => {},
      sendRelay: (_h, _to, _ch, payload) => {
        sent.push(payload)
        return true
      },
      onQueueSasApproval: () => {},
      onAuthPolicyChanged: () => {}
    })
    const browserKey = generateEd25519KeyPair()
    const browserId = nodeIdFromPublicKey(browserKey.publicKey)
    browserMgr.handleRelay('hub', browserId, 'ch_legacy', {
      kind: 'e2ee.init',
      initiatorKind: 'device',
      initiatorPublicKey: browserKey.publicKey,
      ephPublicKey: randomHex(32),
      nonce: randomHex(32),
      transcriptVersion: 2,
      protocolVersion: 1 // bare numeric 1 without compatTag!
    })
    expect(sent[0]).toMatchObject({
      kind: 'e2ee.close',
      code: 4002,
      reason: 'legacy pre-baseline',
      compatError: {
        code: 'LEGACY_PRE_BASELINE',
        layer: 'e2ee',
        remoteVersion: 1,
        upgradeTarget: 'frontend'
      }
    })
  })

  it('fails fast during handshake with COMPAT_STEP_MISSING when V2 host or WS server lacks V1->V2 step', async () => {
    const hostKey = generateEd25519KeyPair()
    const hostId = nodeIdFromPublicKey(hostKey.publicKey)
    const sent: HubEnvelopePayload[] = []
    const v2NoStepsMgr = createBrowserE2eeManager({
      identity: { nodeId: hostId, publicKey: hostKey.publicKey, secretKey: hostKey.secretKey },
      protocolVersion: 2,
      compatSteps: [],
      devices: {
        listHubDevices: () => [],
        allowedDeviceIds: () => [],
        approvePublicKey: () => { throw new Error('unused') },
        authorizePublicKey: () => undefined,
        setDeviceExpiry: () => false,
        touchActiveDevice: () => false,
        revoke: () => false,
        sweep: () => {}
      },
      bridge: {
        bootId: 'boot_v2',
        onConnect: () => {},
        onDisconnect: () => {},
        onRpcRequest: async (_c, r) => ({ id: r.id, result: {} }),
        onPtyWrite: () => {},
        onPtyFencedWrite: () => {},
        onPtyFlow: () => {}
      },
      authz: createDefaultAuthzPort(),
      getLocalName: () => 'V2Host',
      getHubName: () => 'Hub',
      verifyAndBindInvite: () => false,
      consumeInvite: () => {},
      sendRelay: (_h, _to, _ch, payload) => {
        sent.push(payload)
        return true
      },
      onQueueSasApproval: () => {},
      onAuthPolicyChanged: () => {}
    })
    const browserKey = generateEd25519KeyPair()
    const browserId = nodeIdFromPublicKey(browserKey.publicKey)
    v2NoStepsMgr.handleRelay('hub', browserId, 'ch_missing_step', {
      kind: 'e2ee.init',
      initiatorKind: 'device',
      initiatorPublicKey: browserKey.publicKey,
      ephPublicKey: randomHex(32),
      nonce: randomHex(32),
      transcriptVersion: 2,
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: 1,
      capabilities: ['binary-frames']
    })
    expect(sent[0]).toMatchObject({
      kind: 'e2ee.close',
      code: 4002,
      reason: 'compat step missing',
      compatError: {
        code: 'COMPAT_STEP_MISSING',
        layer: 'e2ee',
        localVersion: 2,
        remoteVersion: 1,
        upgradeTarget: 'node'
      }
    })

    // Also verify WS transport fails fast at hello time when V2 lacks step
    const wsRes = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      token: 'tok-v2',
      protocolVersion: 2,
      compatSteps: [],
      handler: { onRpcRequest: async (_c, r) => ({ id: r.id, result: {} }) }
    })
    expect(wsRes.ok).toBe(true)
    if (!wsRes.ok) return
    try {
      const ws = new WebSocket(wsRes.value.wsUrl)
      await once(ws, 'open')
      const dec = new FrameDecoder()
      const replies: RpcResponse[] = []
      ws.on('message', (data: Buffer) => {
        const d = dec.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
        if (!d.ok) return
        for (const f of d.value) {
          if (f.kind === FRAME_KIND.CTRL_RPC_RES) {
            const j = decodeJsonPayload<RpcResponse>(f.payload)
            if (j.ok) replies.push(j.value)
          }
        }
      })
      const closed = once(ws, 'close')
      const hello = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: 'h-v1',
        method: RPC_METHOD.HELLO,
        params: { compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: 1, token: 'tok-v2', clientKind: 'frontend' }
      })
      if (hello.ok) ws.send(hello.value)
      const [code, reasonBuf] = await closed
      expect(code).toBe(4002)
      expect(String(reasonBuf)).toBe('compat step missing')
      expect(ProtocolCompatErrorSchema.parse(replies[0]?.error?.details?.compatError)).toMatchObject({
        code: 'COMPAT_STEP_MISSING',
        layer: 'rpc',
        localVersion: 2,
        remoteVersion: 1,
        upgradeTarget: 'local'
      })
    } finally {
      await wsRes.value.close()
    }
  })

  it('reconnects a V1 node connector when Hub restarts from V1 to V2 on the same port and keeps wireVersion=1', async () => {
    const hubV1 = await createHubServer({ host: '127.0.0.1', port: 0, publicMode: true, protocolVersion: 1 })
    const port = hubV1.port
    const key = generateEd25519KeyPair()
    const nodeId = nodeIdFromPublicKey(key.publicKey)
    const statusEvents: boolean[] = []
    const connector = createHubConnector({
      hubId: 'hub-rolling',
      name: 'Rolling Hub',
      url: hubV1.wsUrl,
      isLan: false,
      protocolVersion: 1,
      identity: { nodeId, publicKey: key.publicKey, secretKey: key.secretKey },
      getPolicy: () => ({ visibility: 'paired_only', allowedClients: [], activeInvites: [] }),
      callbacks: {
        onStatusChange: (_h, online) => statusEvents.push(online),
        onRttUpdate: () => {},
        onDirectory: () => {},
        onRelay: () => {},
        onPeerOffline: () => {}
      }
    })
    let hubV2: Awaited<ReturnType<typeof createHubServer>> | undefined
    try {
      expect(await connector.waitUntilConnected(3000)).toBe(true)
      expect(connector.getNegotiation()?.wireVersion).toBe(1)

      await hubV1.close()
      await vi.waitFor(() => expect(connector.isOnline()).toBe(false))

      expect(connector.getNegotiation()).toBeUndefined()
      hubV2 = await createHubServer({
        host: '127.0.0.1', port, publicMode: true, protocolVersion: 2,
        capabilities: ['e2ee-relay'], maxFrameBytes: 32768
      })
      await vi.waitFor(() => expect(connector.isOnline()).toBe(true), { timeout: 5000 })
      expect(connector.getNegotiation()).toMatchObject({
        wireVersion: 1, effectiveCapabilities: ['e2ee-relay'], maxFrameBytes: 32768
      })
      expect(statusEvents.filter(Boolean).length).toBeGreaterThanOrEqual(2)
    } finally {
      connector.close()
      await hubV2?.close()
    }
  })

  it('injects escaped harbor-build-id meta tag idempotently in hub web-host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'harbor-web-host-build-'))
    const { writeFile } = await import('node:fs/promises')
    const { createHubWebHost } = await import('../../hub/web-host/index.js')
    await writeFile(join(dir, 'index.html'), '<!doctype html><html><head><title>H</title></head><body></body></html>')
    try {
      const host = createHubWebHost(dir, { buildId: 'build-1"<>' })
      let body = ''
      const res = {
        setHeader: () => {},
        writeHead: () => res,
        end: (chunk?: string | Buffer) => {
          body = chunk ? String(chunk) : ''
        }
      }
      host.handleRequest({ method: 'GET', url: '/' } as never, res as never)
      expect(body).toContain('<meta name="harbor-build-id" content="build-1&quot;&lt;&gt;">')
      expect((body.match(/name="harbor-build-id"/g) ?? []).length).toBe(1)

      // Existing meta tag must not be duplicated
      await writeFile(
        join(dir, 'index.html'),
        '<!doctype html><html><head><meta name="harbor-build-id" content="preset"></head><body></body></html>'
      )
      host.handleRequest({ method: 'GET', url: '/' } as never, res as never)
      expect((body.match(/name="harbor-build-id"/g) ?? []).length).toBe(1)
      expect(body).toContain('content="preset"')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('hub-connector negotiates and exposes relay negotiation metadata over a real Hub', async () => {
    const hub = await createHubServer({ host: '127.0.0.1', port: 0, publicMode: true })
    const key = generateEd25519KeyPair()
    const nodeId = nodeIdFromPublicKey(key.publicKey)
    const connector = createHubConnector({
      hubId: 'hub-1',
      name: 'Hub 1',
      url: hub.wsUrl,
      isLan: false,
      identity: { nodeId, publicKey: key.publicKey, secretKey: key.secretKey },
      getPolicy: () => ({ visibility: 'paired_only', allowedClients: [], activeInvites: [] }),
      callbacks: {
        onStatusChange: () => {},
        onRttUpdate: () => {},
        onDirectory: () => {},
        onRelay: () => {},
        onPeerOffline: () => {}
      }
    })
    try {
      expect(await connector.waitUntilConnected(3000)).toBe(true)
      expect(connector.getNegotiation()).toMatchObject({
        wireVersion: COMPAT_PROTOCOL_VERSION,
        maxFrameBytes: 4 * 1024 * 1024
      })
    } finally {
      connector.close()
      await hub.close()
    }
  })
})
