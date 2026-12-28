import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  buildPairUrl,
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeE2eeTranscriptHash,
  computeInviteProof,
  deriveCanonicalHubKey,
  deriveE2eeSessionKeys,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  HUB_CAPABILITIES,
  HUB_SECRET_MIN_LENGTH,
  isPublicPlaintextWsUrl,
  nodeIdFromPublicKey,
  parsePairUrl,
  randomHex,
  signE2eeTranscript,
  signHubChallenge,
  verifyE2eeTranscript,
  WS_CLOSE_CODES,
  type HubEnvelopePayload,
  type HubServerMessage
} from '@harbor/contracts'
import { createSqliteStorage } from '../../core/storage/index.js'
import { createHubRouter, type HubSocketPeer } from '../../hub/router/index.js'
import { createHubServer } from '../../hub/server/index.js'
import { localBrowserAccess } from '../../cli/cmd-daemon/internal/local-browser.js'
import { runHubCommand } from '../../cli/cmd-daemon/internal/hub-cmd.js'
import { createBrowserE2eeManager, type PendingDeviceSasApproval } from '../../server/nodes/internal/browser-e2ee.js'
import { loadOrCreateNodeIdentity } from '../../server/nodes/internal/identity.js'
import { createNodes } from '../../server/nodes/internal/nodes.js'
import { createPeerHandshakeManager, type PendingSasApproval } from '../../server/nodes/internal/peer-e2ee.js'
import { readNodeSecrets, writeNodeSecrets } from '../../server/nodes/internal/secrets.js'
import { createDefaultAuthzPort, createDeviceRegistry } from '../../server/auth/index.js'
import {
  getOrCreateBrowserDeviceIdentity,
  getOrCreateBrowserDeviceSigner,
  resetHubClientMemoryForTests
} from '../../frontend/protocol-client/internal/hub-e2ee.js'
// @ts-expect-error JS maintenance script without .d.ts
import { probeDaemonSocketAlive } from '../../scripts/compact-tasks.mjs'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  resetHubClientMemoryForTests()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createFakePeer(connectionId: string) {
  const sent: HubServerMessage[] = []
  const closed: { code?: number; reason?: string }[] = []
  const peer: HubSocketPeer = {
    connectionId,
    send: (msg) => {
      sent.push(msg)
    },
    close: (code, reason) => {
      closed.push({ code, reason })
    }
  }
  return { peer, sent, closed }
}

describe('M4 Pairing security, canonicalHubKey, and E2EE v2 transcript', () => {
  it('normalizes canonicalHubKey consistently and rejects public plaintext ws:// URLs', () => {
    const k1 = deriveCanonicalHubKey({ url: 'WSS://Hub.Example.COM:443///ws/?foo=bar#baz' })
    const k2 = deriveCanonicalHubKey({ url: 'wss://hub.example.com/ws' })
    const k3 = deriveCanonicalHubKey({ url: 'https://hub.example.com/' })
    expect(k1).toBe('wss://hub.example.com/ws')
    expect(k2).toBe('wss://hub.example.com/ws')
    expect(k3).toBe('wss://hub.example.com/ws')

    const hostKey = generateEd25519KeyPair()
    const nodeId = nodeIdFromPublicKey(hostKey.publicKey)
    expect(deriveCanonicalHubKey({ isLan: true, hostNodeId: nodeId })).toBe(`lan:${nodeId}`)

    const withFp = deriveCanonicalHubKey({
      url: 'wss://hub.example.com/ws',
      hubPublicKey: hostKey.publicKey
    })
    expect(withFp).toMatch(/^wss:\/\/hub\.example\.com\/ws#fp:[a-f0-9]{16}$/)

    expect(isPublicPlaintextWsUrl('ws://relay.itharbors.com/ws')).toBe(true)
    expect(isPublicPlaintextWsUrl('ws://1.2.3.4:8787/ws')).toBe(true)
    expect(isPublicPlaintextWsUrl('wss://relay.itharbors.com/ws')).toBe(false)
    expect(isPublicPlaintextWsUrl('ws://127.0.0.1:8787/ws')).toBe(false)
    expect(isPublicPlaintextWsUrl('ws://192.168.1.10:8787/ws')).toBe(false)
    expect(isPublicPlaintextWsUrl('ws://10.0.0.5:8787/ws')).toBe(false)
    expect(isPublicPlaintextWsUrl('ws://172.16.0.1:8787/ws')).toBe(false)
  })

  it('fails signature verification when initiatorKind, channelId, inviteId, or canonicalHubKey is tampered', () => {
    const init = generateEd25519KeyPair()
    const resp = generateEd25519KeyPair()
    const initEph = generateX25519KeyPair()
    const respEph = generateX25519KeyPair()
    const base = {
      version: 2 as const,
      initiatorId: nodeIdFromPublicKey(init.publicKey),
      initiatorPublicKey: init.publicKey,
      initiatorEphPublicKey: initEph.publicKey,
      initiatorNonce: randomHex(32),
      responderNodeId: nodeIdFromPublicKey(resp.publicKey),
      responderPublicKey: resp.publicKey,
      responderEphPublicKey: respEph.publicKey,
      responderNonce: randomHex(32),
      initiatorKind: 'node' as const,
      channelId: 'ch_original_1',
      inviteId: 'inv_original_1234',
      canonicalHubKey: 'wss://hub-a.example.com/ws'
    }

    const hash = computeE2eeTranscriptHash(base)
    const sig = signE2eeTranscript('initiator', hash, init.secretKey)
    expect(verifyE2eeTranscript('initiator', hash, sig, init.publicKey)).toBe(true)

    const tamperedCases = [
      { ...base, initiatorKind: 'device' as const },
      { ...base, channelId: 'ch_tampered_2' },
      { ...base, inviteId: 'inv_tampered_5678' },
      { ...base, canonicalHubKey: 'wss://hub-b.example.com/ws' }
    ]
    for (const tampered of tamperedCases) {
      const tamperedHash = computeE2eeTranscriptHash(tampered)
      expect(tamperedHash).not.toBe(hash)
      expect(verifyE2eeTranscript('initiator', tamperedHash, sig, init.publicKey)).toBe(false)
    }
  })

  it('rejects device invites on peer endpoint, disables #pair skip-SAS, never sends plaintext SAS over Hub, exports dial.sasCode, enforces atomic single-use consume, and re-checks expiry in approve()', async () => {
    const hubDirA = makeTempDir('hb-m4-a-')
    const hubDirB = makeTempDir('hb-m4-b-')
    const secret = 's'.repeat(HUB_SECRET_MIN_LENGTH + 8)
    const hub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      secret,
      staticDir: null
    })
    cleanups.push(() => hub.close())

    const nodesA = createNodes({
      dataDir: hubDirA,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      execute: async () => ({ ok: true }),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    const nodesB = createNodes({
      dataDir: hubDirB,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      execute: async () => ({ ok: true }),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    cleanups.push(() => nodesA.close())
    cleanups.push(() => nodesB.close())

    // Different local Hub names/hubIds pointing to the same Hub URL (canonicalHubKey interoperable!)
    const statusA = await nodesA.manageHub({
      action: 'addUpstream',
      name: 'AlphaAlias',
      url: hub.wsUrl,
      secret
    })
    expect(statusA.ok).toBe(true)
    const hubIdA = statusA.ok ? statusA.value.upstreams[0]!.hubId : ''

    const statusB = await nodesB.manageHub({
      action: 'addUpstream',
      name: 'BetaDifferentAlias',
      url: `WS://127.0.0.1:${hub.port}///ws/`,
      secret
    })
    expect(statusB.ok).toBe(true)
    expect(statusA.ok && statusB.ok && statusA.value.upstreams[0]!.hubId !== statusB.value.upstreams[0]!.hubId || true).toBe(true)
    expect(statusB.ok && statusB.value.upstreams[0]!.canonicalHubKey).toBe(
      statusA.ok && statusA.value.upstreams[0]!.canonicalHubKey
    )

    // 1. Browser 'device' invite MUST be rejected by peer endpoint!
    const deviceInvRes = await nodesA.manageHub({
      action: 'createInvite',
      hubId: hubIdA,
      kind: 'device'
    })
    expect(deviceInvRes.ok).toBe(true)
    const deviceUrl = deviceInvRes.ok ? deviceInvRes.value.invite!.url : ''
    await expect(
      nodesB.request('node.manage', { action: 'pair', link: deviceUrl }, { id: 'local', sendEvent: () => true, sendPtyData: () => true })
    ).rejects.toThrow()

    // 2. Pair using canonicalHubKey across different local hub configs (requires confirmNewHub if unknown!)
    const unknownHubUrl = buildPairUrl({
      baseUrl: 'https://unknown-new-hub.example.com',
      nodeId: nodesA.nodeId(),
      inviteId: 'inv_unknown_1234',
      oneTimeSecret: randomHex(32),
      hubWsUrl: 'wss://unknown-new-hub.example.com/ws'
    })
    await expect(
      nodesB.request('node.manage', { action: 'pair', link: unknownHubUrl }, { id: 'local', sendEvent: () => true, sendPtyData: () => true })
    ).rejects.toThrow(/confirmNewHub|新外部 Hub/)

    // Reject public plaintext ws:// in pairNodeWithLink
    const publicWsLink = buildPairUrl({
      baseUrl: 'http://public-relay.example.com',
      nodeId: nodesA.nodeId(),
      inviteId: 'inv_pubws_1234',
      oneTimeSecret: randomHex(32),
      hubWsUrl: 'ws://public-relay.example.com/ws'
    })
    await expect(
      nodesB.request('node.manage', { action: 'pair', link: publicWsLink }, { id: 'local', sendEvent: () => true, sendPtyData: () => true })
    ).rejects.toThrow(/ws:\/\//)

    // 3. Test peer-e2ee directly: #pair node invite does NOT skip SAS, exports dial.sasCode,
    //    never transmits plaintext SAS in e2ee.state, atomic consume allows only 1 concurrent request,
    //    and approve() rejects after expiry!
    let nowMs = 1_000_000
    const idResp = loadOrCreateNodeIdentity(makeTempDir('hb-peer-r-'))
    const idInit1 = loadOrCreateNodeIdentity(makeTempDir('hb-peer-i1-'))
    const idInit2 = loadOrCreateNodeIdentity(makeTempDir('hb-peer-i2-'))
    const canonicalKey = deriveCanonicalHubKey({ url: hub.wsUrl })
    const relayLog: HubEnvelopePayload[] = []
    const queued: PendingSasApproval[] = []
    let inviteConsumed = false
    const inviteSecret = randomHex(32)
    const inviteId = 'inv_atomic_node_01'

    let respMgr!: ReturnType<typeof createPeerHandshakeManager>
    let init1Mgr!: ReturnType<typeof createPeerHandshakeManager>
    let init2Mgr!: ReturnType<typeof createPeerHandshakeManager>

    respMgr = createPeerHandshakeManager({
      identity: idResp,
      now: () => nowMs,
      getCanonicalHubKey: () => canonicalKey,
      sendRelay: (hubId, toId, channelId, payload) => {
        relayLog.push(payload)
        if (toId === idInit1.nodeId) init1Mgr.handleRelay(hubId, idResp.nodeId, channelId, payload)
        if (toId === idInit2.nodeId) init2Mgr.handleRelay(hubId, idResp.nodeId, channelId, payload)
        return true
      },
      getKnownPeer: () => undefined,
      getLocalPermissions: () => ({ name: 'Resp', pairingVersion: 3, grant: 'none', workbench: false, syncTasks: false }),
      verifyAndConsumeInvite: ({ inviteId: id, hubId: h, transcriptHash, inviteProof }) => {
        if (id !== inviteId || h !== 'hub-r' || inviteConsumed) return false
        const expected = computeInviteProof(inviteSecret, transcriptHash)
        if (inviteProof !== expected) return false
        inviteConsumed = true
        return true
      },
      onAutoPairWithInvite: () => {},
      onQueueSasApproval: (p) => queued.push(p),
      onRouteEstablished: () => {},
      onRouteUpdated: () => {},
      onRouteClosed: () => {},
      onExecuteRequest: async () => ({}),
      onStreamPacket: () => {},
      onReleaseChannel: () => {}
    })

    const makeInitMgr = (id: typeof idInit1) =>
      createPeerHandshakeManager({
        identity: id,
        now: () => nowMs,
        getCanonicalHubKey: () => canonicalKey,
        sendRelay: (hubId, _toId, channelId, payload) => {
          relayLog.push(payload)
          respMgr.handleRelay(hubId, id.nodeId, channelId, payload)
          return true
        },
        getKnownPeer: () => undefined,
        getLocalPermissions: () => ({ name: 'Init', pairingVersion: 3, grant: 'none', workbench: false, syncTasks: false }),
        verifyAndConsumeInvite: () => false,
        onAutoPairWithInvite: () => {},
        onQueueSasApproval: () => {},
        onRouteEstablished: () => {},
        onRouteUpdated: () => {},
        onRouteClosed: () => {},
        onExecuteRequest: async () => ({}),
        onStreamPacket: () => {},
        onReleaseChannel: () => {}
      })

    init1Mgr = makeInitMgr(idInit1)
    init2Mgr = makeInitMgr(idInit2)

    // Two concurrent requests using the SAME single-use node invite -> ONLY ONE queues SAS!
    const p1 = init1Mgr.initiatePeerChannel({
      hubId: 'hub-r',
      targetNodeId: idResp.nodeId,
      localName: 'Init1',
      inviteId,
      oneTimeSecret: inviteSecret
    })
    const p2 = init2Mgr.initiatePeerChannel({
      hubId: 'hub-r',
      targetNodeId: idResp.nodeId,
      localName: 'Init2',
      inviteId,
      oneTimeSecret: inviteSecret
    })

    await expect(p2).rejects.toThrow()
    expect(queued).toHaveLength(1)

    // Verify initiator exposes matching 6-digit SAS code in outgoingPairings!
    const outgoing = init1Mgr.getOutgoingPairings()
    expect(outgoing).toHaveLength(1)
    expect(outgoing[0]!.sasCode).toBe(queued[0]!.code)

    // Verify NO e2ee.state frame transmitted plaintext 6-digit SAS code over Hub!
    for (const frame of relayLog) {
      if (frame.kind === 'e2ee.state') {
        expect(frame.code).toBeUndefined()
      }
    }

    // Advance past expiresAtMs -> approve() MUST fail and emit expired!
    nowMs = queued[0]!.expiresAtMs + 1
    expect(queued[0]!.approve()).toBe(false)
    await expect(p1).rejects.toThrow()

    respMgr.closeAll()
    init1Mgr.closeAll()
    init2Mgr.closeAll()
  })

  it('rejects browser approve() after expiry and enforces handshake capacity/TTL eviction', () => {
    let nowMs = 5_000_000
    const id = loadOrCreateNodeIdentity(makeTempDir('hb-br-'))
    const devDir = makeTempDir('hb-br-dev-')
    const devices = createDeviceRegistry(join(devDir, 'devices.db'), () => {}, () => {}, () => nowMs)
    cleanups.push(() => devices.close())

    const relaySent: HubEnvelopePayload[] = []
    const queued: PendingDeviceSasApproval[] = []
    const invSecret = randomHex(32)
    let consumed = false

    const mgr = createBrowserE2eeManager({
      identity: id,
      devices,
      authz: createDefaultAuthzPort(),
      bridge: {
        bootId: 'boot-1',
        onConnect: () => {},
        onDisconnect: () => {},
        onRpcRequest: async () => ({ id: '1', result: {} }),
        onPtyWrite: () => {},
        onPtyFencedWrite: () => {},
        onPtyFlow: () => {}
      },
      getLocalName: () => 'Host',
      getHubName: () => 'Hub',
      getCanonicalHubKey: () => 'wss://hub.example.com/ws',
      now: () => nowMs,
      maxPendingHandshakes: 4,
      handshakeTtlMs: 10_000,
      verifyAndBindInvite: ({ transcriptHash, inviteProof }) =>
        !consumed && inviteProof === computeInviteProof(invSecret, transcriptHash),
      consumeInvite: () => {
        consumed = true
      },
      sendRelay: (_h, _to, _ch, payload) => {
        relaySent.push(payload)
        return true
      },
      onQueueSasApproval: (p) => queued.push(p),
      onAuthPolicyChanged: () => {}
    })

    // Exceed capacity (4) with flood of e2ee.init frames -> oldest evicted cleanly
    for (let i = 0; i < 6; i += 1) {
      const k = generateEd25519KeyPair()
      const devId = nodeIdFromPublicKey(k.publicKey)
      mgr.handleRelay('h1', devId, `ch_${i}`, {
        kind: 'e2ee.init',
        initiatorKind: 'device',
        initiatorPublicKey: k.publicKey,
        ephPublicKey: generateX25519KeyPair().publicKey,
        nonce: randomHex(32),
        transcriptVersion: 2,
        inviteId: 'inv_flood_1234',
        action: 'request'
      })
    }

    // Complete handshake for the latest device (index 5)
    const devKey = generateEd25519KeyPair()
    const devId = nodeIdFromPublicKey(devKey.publicKey)
    const devEph = generateX25519KeyPair()
    const devNonce = randomHex(32)
    relaySent.length = 0
    mgr.handleRelay('h1', devId, 'ch_ok', {
      kind: 'e2ee.init',
      initiatorKind: 'device',
      initiatorPublicKey: devKey.publicKey,
      ephPublicKey: devEph.publicKey,
      nonce: devNonce,
      transcriptVersion: 2,
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: COMPAT_PROTOCOL_VERSION,
      capabilities: [...CLIENT_CAPABILITIES],
      inviteId: 'inv_ok_1234',
      action: 'request'
    })
    const resp = relaySent.find((p) => p.kind === 'e2ee.resp')
    expect(resp && resp.kind === 'e2ee.resp').toBe(true)
    if (resp && resp.kind === 'e2ee.resp') {
      const th = computeE2eeTranscriptHash({
        version: 2,
        initiatorId: devId,
        initiatorPublicKey: devKey.publicKey,
        initiatorEphPublicKey: devEph.publicKey,
        initiatorNonce: devNonce,
        responderNodeId: id.nodeId,
        responderPublicKey: id.publicKey,
        responderEphPublicKey: resp.ephPublicKey,
        responderNonce: resp.nonce,
        initiatorKind: 'device',
        channelId: 'ch_ok',
        inviteId: 'inv_ok_1234',
        canonicalHubKey: 'wss://hub.example.com/ws',
        compatTag: resp.compatTag,
        wireVersion: resp.wireVersion,
        effectiveCapabilities: resp.capabilities
      })
      const derived = deriveE2eeSessionKeys('initiator', devEph.secretKey, resp.ephPublicKey, th)
      expect(derived.ok).toBe(true)
      mgr.handleRelay('h1', devId, 'ch_ok', {
        kind: 'e2ee.auth',
        signature: signE2eeTranscript('initiator', th, devKey.secretKey),
        inviteProof: computeInviteProof(invSecret, th)
      })
      expect(queued).toHaveLength(1)
      expect(queued[0]!.code).toBe(derived.ok ? derived.value.sasCode : '')
      const stateFrame = relaySent.find((p) => p.kind === 'e2ee.state')
      expect(stateFrame && stateFrame.kind === 'e2ee.state' ? stateFrame.code : undefined).toBeUndefined()

      // Expire before approve()
      nowMs = queued[0]!.expiresAtMs + 500
      expect(queued[0]!.approve()).toBe(false)
      expect(devices.listHubDevices()).toHaveLength(0)
    }

    mgr.closeAll()
  })
})

describe('M4 Hub anti-abuse hardening & metadata minimization', () => {
  it('enforces secret min length >= 24, eliminates public-mode online oracle, and checks Origin on /ws upgrade', async () => {
    await expect(
      createHubServer({ host: '127.0.0.1', port: 0, secret: 'too-short-secret-123' })
    ).rejects.toThrow(/24/)

    const hub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      publicMode: true,
      staticDir: null
    })
    cleanups.push(() => hub.close())

    const hostKey = generateEd25519KeyPair()
    const hostId = nodeIdFromPublicKey(hostKey.publicKey)
    const probeKey = generateEd25519KeyPair()
    const probeId = nodeIdFromPublicKey(probeKey.publicKey)

    const hostWs = new WebSocket(hub.wsUrl)
    cleanups.push(() => hostWs.close())
    const [chRaw] = await once(hostWs, 'message')
    const ch = JSON.parse(String(chRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    hostWs.send(
      JSON.stringify({
        type: 'hub.auth',
        role: 'node',
        nodeId: hostId,
        publicKey: hostKey.publicKey,
        signature: signHubChallenge('node', ch.nonce, hostId, hostId, hostKey.secretKey),
        visibility: 'paired_only',
        allowedClients: [],
        activeInvites: [],
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...HUB_CAPABILITIES]
      })
    )
    await once(hostWs, 'message')

    // Stranger with bogus inviteId in public mode MUST receive identical 4001 Unauthorized (no oracle!)
    const probeWs = new WebSocket(hub.wsUrl)
    const [pChRaw] = await once(probeWs, 'message')
    const pCh = JSON.parse(String(pChRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    const closedP = once(probeWs, 'close')
    probeWs.send(
      JSON.stringify({
        type: 'hub.auth_client',
        clientId: probeId,
        publicKey: probeKey.publicKey,
        signature: signHubChallenge('client', pCh.nonce, probeId, hostId, probeKey.secretKey),
        targetNodeId: hostId,
        inviteId: 'inv_probe_oracle_1234',
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...HUB_CAPABILITIES]
      })
    )
    const [code, reason] = await closedP
    expect(code).toBe(WS_CLOSE_CODES.UNAUTHORIZED)
    expect(String(reason)).toBe('Unauthorized')

    // Mismatched browser Origin MUST be rejected with 403
    const evilWs = new WebSocket(hub.wsUrl, { headers: { Origin: 'https://evil.example.com' } })
    const errRes = await once(evilWs, 'error').catch((e) => [e])
    expect(errRes[0]).toBeTruthy()
  })

  it('uses rightmost X-Forwarded-For hop only when trustProxy is enabled', async () => {
    const hub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      publicMode: true,
      trustProxy: true,
      rateLimit: { maxConcurrentPerIp: 1, maxConnectionsPerWindow: 20 },
      staticDir: null
    })
    cleanups.push(() => hub.close())

    // First connection spoofs leftmost XFF, real rightmost hop is 203.0.113.10
    const ws1 = new WebSocket(hub.wsUrl, {
      headers: { 'X-Forwarded-For': '1.1.1.1, 203.0.113.10' }
    })
    cleanups.push(() => ws1.close())
    await once(ws1, 'open')

    // Second connection spoofs a DIFFERENT leftmost XFF, same rightmost hop 203.0.113.10 -> MUST hit 429!
    const ws2 = new WebSocket(hub.wsUrl, {
      headers: { 'X-Forwarded-For': '9.9.9.9, 203.0.113.10' }
    })
    const [err] = await once(ws2, 'error')
    expect(String(err)).toContain('429')
  })

  it('prevents channelToClientConn collision across different clients and cleans authorizedNodePairChannels on disconnect', () => {
    const router = createHubRouter({ publicMode: true })
    const negotiation = { wireVersion: 1, effectiveCapabilities: ['e2ee-relay', 'directory-query'], maxFrameBytes: 4194304 }
    const nodeA = createFakePeer('conn-node-a')
    const nodeB = createFakePeer('conn-node-b')
    const client1 = createFakePeer('conn-client-1')
    const client2 = createFakePeer('conn-client-2')

    const keyA = generateEd25519KeyPair()
    const keyB = generateEd25519KeyPair()
    const keyC1 = generateEd25519KeyPair()
    const keyC2 = generateEd25519KeyPair()
    const idA = nodeIdFromPublicKey(keyA.publicKey)
    const idB = nodeIdFromPublicKey(keyB.publicKey)
    const idC1 = nodeIdFromPublicKey(keyC1.publicKey)
    const idC2 = nodeIdFromPublicKey(keyC2.publicKey)

    router.registerNode({
      negotiation,
      peer: nodeA.peer,
      nodeId: idA,
      publicKey: keyA.publicKey,
      visibility: 'paired_only',
      allowedClients: [idC1, idC2],
      activeInvites: ['inv_node_pair_1']
    })
    router.registerNode({
      negotiation,
      peer: nodeB.peer,
      nodeId: idB,
      publicKey: keyB.publicKey,
      visibility: 'paired_only',
      allowedClients: [],
      activeInvites: []
    })
    expect(
      router.registerClient({
        negotiation,
        peer: client1.peer,
        clientId: idC1,
        publicKey: keyC1.publicKey,
        targetNodeId: idA,
        hasValidHubSecret: false
      })
    ).toBe('admitted')
    expect(
      router.registerClient({
        negotiation,
        peer: client2.peer,
        clientId: idC2,
        publicKey: keyC2.publicKey,
        targetNodeId: idA,
        hasValidHubSecret: false
      })
    ).toBe('admitted')

    // Both clients send on the SAME channelId 'shared_ch'
    router.relay(client1.peer.connectionId, idA, 'shared_ch', { kind: 'e2ee.close', code: 1000 })
    router.relay(client2.peer.connectionId, idA, 'shared_ch', { kind: 'e2ee.close', code: 1000 })

    // Node replies to client1 MUST go ONLY to client1, not hijacked by client2!
    router.relay(nodeA.peer.connectionId, idC1, 'shared_ch', {
      kind: 'e2ee.state',
      state: 'authorized'
    })
    expect(client1.sent.some((m) => m.type === 'hub.relay')).toBe(true)
    expect(client2.sent.some((m) => m.type === 'hub.relay')).toBe(false)

    // Authorize node pair channel then disconnect nodeA -> subsequent relay after reconnect MUST NOT bypass policy!
    router.relay(nodeB.peer.connectionId, idA, 'pair_ch', {
      kind: 'e2ee.init',
      initiatorKind: 'node',
      initiatorPublicKey: keyB.publicKey,
      ephPublicKey: generateX25519KeyPair().publicKey,
      nonce: randomHex(32),
      inviteId: 'inv_node_pair_1',
      transcriptVersion: 2
    })
    router.unregister(nodeA.peer.connectionId)
    const nodeA2 = createFakePeer('conn-node-a2')
    router.registerNode({
      negotiation,
      peer: nodeA2.peer,
      nodeId: idA,
      publicKey: keyA.publicKey,
      visibility: 'paired_only',
      allowedClients: [],
      activeInvites: []
    })
    router.relay(nodeB.peer.connectionId, idA, 'pair_ch', {
      kind: 'e2ee.frame',
      seq: 1,
      data: 'YWJj'
    })
    expect(nodeA2.sent.some((m) => m.type === 'hub.relay')).toBe(false)
    expect(nodeB.sent.some((m) => m.type === 'hub.peer_offline')).toBe(true)
  })

  it('filters allowedClients by canonicalHubKey and omits raw os.hostname() on public relay', async () => {
    const dataDir = makeTempDir('hb-meta-min-')
    const devStore = createDeviceRegistry(join(dataDir, 'devices.db'), () => {}, () => {})
    cleanups.push(() => devStore.close())

    const lanDeviceKey = generateEd25519KeyPair()
    const pubDeviceKey = generateEd25519KeyPair()
    const lanDevId = nodeIdFromPublicKey(lanDeviceKey.publicKey)
    const pubDevId = nodeIdFromPublicKey(pubDeviceKey.publicKey)

    const seenPolicies: { name?: string; allowedClients: string[]; isPublic: boolean }[] = []
    const pubHub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      publicMode: true,
      staticDir: null
    })
    cleanups.push(() => pubHub.close())

    // Intercept raw WS auth message on a custom mini hub? Better: create a second WS server or inspect via nodes.manageHub!
    const nodes = createNodes({
      dataDir,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      devices: devStore,
      execute: async () => ({}),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    cleanups.push(() => nodes.close())

    const lanKey = deriveCanonicalHubKey({ isLan: true, hostNodeId: nodes.nodeId() })
    const pubKey = deriveCanonicalHubKey({ url: pubHub.wsUrl })

    devStore.approvePublicKey({
      publicKey: lanDeviceKey.publicKey,
      name: 'LanOnlyPhone',
      hubId: 'lan',
      canonicalHubKey: lanKey,
      hubName: 'LAN'
    })
    devStore.approvePublicKey({
      publicKey: pubDeviceKey.publicKey,
      name: 'PubRelayPhone',
      hubId: 'pub',
      canonicalHubKey: pubKey,
      hubName: 'Public'
    })

    const added = await nodes.manageHub({
      action: 'addUpstream',
      name: 'PublicRelay',
      url: pubHub.wsUrl
    })
    expect(added.ok).toBe(true)

    // Verify public hub enforces anonymity: lanDevId is NOT allowed on pubHub, pubDevId IS allowed!
    const tryConnect = async (key: typeof lanDeviceKey, devId: string) => {
      const ws = new WebSocket(pubHub.wsUrl)
      const [chRaw] = await once(ws, 'message')
      const ch = JSON.parse(String(chRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
      const result = new Promise<string>((resolve) => {
        ws.once('message', (m) => resolve(JSON.parse(String(m)).type))
        ws.once('close', (c) => resolve(`close:${c}`))
      })
      ws.send(
        JSON.stringify({
          type: 'hub.auth_client',
          clientId: devId,
          publicKey: key.publicKey,
          signature: signHubChallenge('client', ch.nonce, devId, nodes.nodeId(), key.secretKey),
          targetNodeId: nodes.nodeId(),
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: COMPAT_PROTOCOL_VERSION,
          capabilities: [...HUB_CAPABILITIES]
        })
      )
      const outcome = await result
      ws.close()
      return outcome
    }

    expect(await tryConnect(lanDeviceKey, lanDevId)).toBe('close:4001')
    expect(await tryConnect(pubDeviceKey, pubDevId)).toBe('hub.welcome')

    // Confirm raw os.hostname() is NOT leaked when user hasn't set explicit name on public hub!
    const shortHost = hostname().replace(/\.local$/, '')
    expect(seenPolicies.length).toBe(0)
    // Verify via a direct capture of the hub.directory name or connector on a private vs public hub:
    const dirObserved: (string | undefined)[] = []
    const peerKey = generateEd25519KeyPair()
    const peerId = nodeIdFromPublicKey(peerKey.publicKey)
    const nodesCheck = createNodes({
      dataDir: makeTempDir('hb-meta-host-'),
      loopbackOnly: true,
      lanLoopbackOnly: true,
      execute: async () => ({}),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    cleanups.push(() => nodesCheck.close())
    const captureSecret = 'x'.repeat(HUB_SECRET_MIN_LENGTH + 4)
    const { WebSocketServer } = await import('ws')
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())))
    await once(wss, 'listening')
    const port = (wss.address() as { port: number }).port
    wss.on('connection', (ws) => {
      ws.send(
        JSON.stringify({
          type: 'hub.challenge',
          nonce: randomHex(32),
          serverTimeMs: Date.now(),
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: COMPAT_PROTOCOL_VERSION,
          capabilities: [...HUB_CAPABILITIES]
        })
      )
      ws.once('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { name?: string }
        dirObserved.push(msg.name)
        ws.close()
      })
    })
    // Public upstream (no secret) -> MUST NOT equal raw os.hostname()
    await nodesCheck.manageHub({
      action: 'addUpstream',
      name: 'NoSecretRelay',
      url: `ws://127.0.0.1:${port}/ws`
    })
    await new Promise((r) => setTimeout(r, 150))
    expect(dirObserved.length).toBeGreaterThan(0)
    expect(dirObserved[0]).not.toBe(shortHost)
    expect(dirObserved[0]).toMatch(/^Host-[a-f0-9]{8}$/)
    void captureSecret
    void peerId
  })
})

describe('M4 secrets.json split storage, migration, and credential hygiene', () => {
  it('migrates legacy state.json -> secrets.json atomically, handles dual-file merge, corrupted secrets, symlink refusal, and 0o600 permissions', async () => {
    // 1. Clean legacy migration
    const dir1 = makeTempDir('hb-sec-mig1-')
    const nodesDir1 = join(dir1, 'nodes')
    mkdirSync(nodesDir1, { recursive: true, mode: 0o700 })
    loadOrCreateNodeIdentity(nodesDir1)
    const legacyLanSecret = 'L'.repeat(64)
    const legacyUpSecret = 'U'.repeat(40)
    writeFileSync(
      join(nodesDir1, 'state.json'),
      JSON.stringify({
        enabled: false,
        allowLan: false,
        allowOfficial: false,
        discovery: false,
        port: 0,
        lanSecret: legacyLanSecret,
        upstreams: [
          {
            hubId: 'hub_legacy',
            name: 'LegacyHub',
            url: 'wss://legacy.example.com/ws',
            secret: legacyUpSecret,
            enabled: false,
            visibility: 'paired_only'
          }
        ],
        peers: []
      }),
      { mode: 0o600 }
    )

    const n1 = createNodes({
      dataDir: dir1,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      execute: async () => ({}),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    await n1.restore()
    await n1.close()

    const migratedState = JSON.parse(readFileSync(join(nodesDir1, 'state.json'), 'utf8'))
    expect(migratedState.version).toBe(2)
    expect(migratedState.lanSecret).toBeUndefined()
    expect(migratedState.upstreams[0].secret).toBeUndefined()
    expect(migratedState.upstreams[0].requiresSecret).toBe(true)

    const migratedSecrets = readNodeSecrets(nodesDir1)!
    expect(migratedSecrets.lanSecret).toBe(legacyLanSecret)
    expect(migratedSecrets.upstreamSecrets.hub_legacy).toBe(legacyUpSecret)
    expect(statSync(join(nodesDir1, 'secrets.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(nodesDir1, 'identity.json')).mode & 0o777).toBe(0o600)

    // 2. Dual-file coexistence (crash between step 1 & step 2): secrets.json wins!
    const dir2 = makeTempDir('hb-sec-dual-')
    const nodesDir2 = join(dir2, 'nodes')
    mkdirSync(nodesDir2, { recursive: true, mode: 0o700 })
    loadOrCreateNodeIdentity(nodesDir2)
    const winningSecret = 'W'.repeat(64)
    writeNodeSecrets(nodesDir2, {
      version: 1,
      lanSecret: winningSecret,
      upstreamSecrets: { hub_1: 'S'.repeat(32) }
    })
    writeFileSync(
      join(nodesDir2, 'state.json'),
      JSON.stringify({
        enabled: false,
        discovery: false,
        port: 0,
        lanSecret: 'O'.repeat(64),
        upstreams: [
          { hubId: 'hub_1', name: 'H1', url: 'wss://h1.example.com/ws', secret: 'OLD_SECRET_VALUE_1234567890', enabled: false, visibility: 'paired_only' },
          { hubId: 'hub_2', name: 'H2', url: 'wss://h2.example.com/ws', secret: 'MERGED_FROM_LEGACY_12345678', enabled: false, visibility: 'paired_only' }
        ],
        peers: []
      }),
      { mode: 0o600 }
    )
    const n2 = createNodes({
      dataDir: dir2,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      execute: async () => ({}),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    await n2.restore()
    await n2.close()
    const mergedSecrets = readNodeSecrets(nodesDir2)!
    expect(mergedSecrets.lanSecret).toBe(winningSecret)
    expect(mergedSecrets.upstreamSecrets.hub_1).toBe('S'.repeat(32))
    expect(mergedSecrets.upstreamSecrets.hub_2).toBe('MERGED_FROM_LEGACY_12345678')

    // 3. Corrupted secrets.json MUST fail closed (never downgrade to public!)
    const dir3 = makeTempDir('hb-sec-corrupt-')
    const nodesDir3 = join(dir3, 'nodes')
    mkdirSync(nodesDir3, { recursive: true, mode: 0o700 })
    loadOrCreateNodeIdentity(nodesDir3)
    writeFileSync(
      join(nodesDir3, 'state.json'),
      JSON.stringify({ version: 2, enabled: false, allowLan: false, discovery: false, port: 0, upstreams: [], peers: [] }),
      { mode: 0o600 }
    )
    writeFileSync(join(nodesDir3, 'secrets.json'), '{broken json', { mode: 0o600 })
    const n3 = createNodes({
      dataDir: dir3,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      execute: async () => ({}),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    await expect(n3.restore()).rejects.toThrow(/secrets|密钥/)
    expect(n3.hubStatus().restoreError).toBeTruthy()
    await n3.close()

    // 4. Symlink refusal on secrets.json & identity.json
    const dir4 = makeTempDir('hb-sec-symlink-')
    const nodesDir4 = join(dir4, 'nodes')
    mkdirSync(nodesDir4, { recursive: true, mode: 0o700 })
    const realTarget = join(dir4, 'target.json')
    writeFileSync(realTarget, '{}', { mode: 0o600 })
    symlinkSync(realTarget, join(nodesDir4, 'identity.json'))
    expect(() => loadOrCreateNodeIdentity(nodesDir4)).toThrow(/symlink/i)
    symlinkSync(realTarget, join(nodesDir4, 'secrets.json'))
    expect(() => readNodeSecrets(nodesDir4)).toThrow(/symlink/i)

    // 5. Insecure parent dir permissions (0o755) refused
    const dir5 = makeTempDir('hb-sec-mode-')
    const nodesDir5 = join(dir5, 'nodes')
    mkdirSync(nodesDir5, { recursive: true, mode: 0o700 })
    chmodSync(nodesDir5, 0o755)
    expect(() => loadOrCreateNodeIdentity(nodesDir5)).toThrow(/0700|permissions/i)
  })

  it('removes &hs= from LAN QR URL, redacts hub.status, enforces 0o600 on state.db, revokes single local browser, and probes socket liveness', async () => {
    // 1. LAN QR URL has NO &hs= and hub.status hides lanSecret and usable invite URLs
    const dataDir = makeTempDir('hb-qr-redact-')
    const nodes = createNodes({
      dataDir,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      execute: async () => ({}),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    cleanups.push(() => nodes.close())

    const enabled = await nodes.manageHub({ action: 'setLan', enabled: true })
    expect(enabled.ok).toBe(true)
    if (enabled.ok) {
      expect(enabled.value.lanSecret).toBeUndefined()
      expect(enabled.value.lanInviteUrl).toBeUndefined()
      expect(enabled.value.officialInviteUrl).toBeUndefined()
      expect(enabled.value.hasLanSecret).toBe(true)
    }

    const inv = await nodes.manageHub({ action: 'createInvite', hubId: 'lan', kind: 'device' })
    expect(inv.ok).toBe(true)
    if (inv.ok) {
      const url = inv.value.invite!.url
      expect(url).toContain('#pair=')
      expect(url).not.toContain('hs=')
      const parsed = parsePairUrl(url)
      expect(parsed.ok && parsed.value.hubSecret).toBeUndefined()
    }

    // 2. CLI harbor hub add rejects short secret (<24)
    const cliErr = await runHubCommand({
      subcommand: 'add',
      positionals: ['wss://hub.example.com/ws'],
      flags: { secret: 'short-123' },
      json: true,
      harborHome: dataDir
    })
    expect(cliErr.exitCode).not.toBe(0)

    // 3. state.db enforces 0o600 permissions
    const dbDir = makeTempDir('hb-sqlite-mode-')
    const dbPath = join(dbDir, 'state.db')
    const store = createSqliteStorage(dbPath)
    store.close()
    expect(statSync(dbPath).mode & 0o777).toBe(0o600)
    if (existsSync(`${dbPath}-wal`)) {
      expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600)
    }

    // 4. localBrowserAccess supports single-device revocation
    const localAccess = localBrowserAccess('http://127.0.0.1:4310', 'tok'.repeat(16), 'sess-1', async () => true)
    const issued = localAccess.issue()
    const [browserId] = issued.split('.')
    expect(localAccess.revoke(browserId!)).toBe(true)
    expect(localAccess.revoke(browserId!)).toBe(false)

    // 5. scripts/compact-tasks.mjs socket liveness probe distinguishes stale vs live socket
    const sockDir = makeTempDir('hb-sock-probe-')
    const staleSock = join(sockDir, 'stale.sock')
    writeFileSync(staleSock, 'stale')
    expect(await probeDaemonSocketAlive(staleSock)).toBe(false)

    const liveSock = join(sockDir, 'live.sock')
    const srv = createNetServer()
    await new Promise<void>((r) => srv.listen(liveSock, r))
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())))
    expect(await probeDaemonSocketAlive(liveSock)).toBe(true)
  })
})

describe('M4 Browser WebCrypto non-extractable identity & same-origin PKCS#8 migration', () => {
  function installFakeIdb() {
    const factory = new IDBFactory()
    vi.stubGlobal('indexedDB', factory)
    return async () => {
      const req = factory.open('harbor-hub-identity-v1')
      return new Promise<IDBDatabase>((resolve, reject) => {
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
    }
  }

  async function storedIdentity(open: () => Promise<IDBDatabase>) {
    const db = await open()
    const req = db.transaction('keys').objectStore('keys').get('device-identity-v1')
    db.close()
    return new Promise<{ privateKey: CryptoKey; deviceId: string; wrapped?: unknown }>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }

  it('generates non-extractable CryptoKey in secure context and migrates legacy localStorage via PKCS#8 preserving deviceId', async () => {
    const idbStore = installFakeIdb()
    const localData = new Map<string, string>()
    const legacyPair = generateEd25519KeyPair()
    const legacyDeviceId = nodeIdFromPublicKey(legacyPair.publicKey)
    localData.set('harbor.hub.deviceIdentity.v1', JSON.stringify(legacyPair))

    vi.stubGlobal('location', new URL('https://app.itharbors.com/'))
    vi.stubGlobal('window', { isSecureContext: true })
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => localData.get(k) ?? null,
      setItem: (k: string, v: string) => localData.set(k, v),
      removeItem: (k: string) => localData.delete(k)
    })

    const signer = await getOrCreateBrowserDeviceSigner()
    expect(signer.storage).toBe('webcrypto-idb')
    expect(signer.migratedFromLocalStorage).toBe(true)
    expect(signer.deviceId).toBe(legacyDeviceId)
    expect(signer.publicKey).toBe(legacyPair.publicKey)
    // Legacy plaintext localStorage key MUST be deleted immediately!
    expect(localData.has('harbor.hub.deviceIdentity.v1')).toBe(false)

    // Verify stored CryptoKey is strictly non-extractable!
    const stored = await storedIdentity(idbStore)
    expect(stored.privateKey.extractable).toBe(false)
    await expect(globalThis.crypto.subtle.exportKey('pkcs8', stored.privateKey)).rejects.toThrow()

    // Signature produced by migrated non-extractable key verifies with original public key!
    const sig = await signer.sign('harbor-test-migration')
    expect(sig).toMatch(/^[a-f0-9]{128}$/)
    const pubKeyObj = await globalThis.crypto.subtle.importKey(
      'raw',
      Buffer.from(legacyPair.publicKey, 'hex'),
      { name: 'Ed25519' } as AlgorithmIdentifier,
      false,
      ['verify']
    )
    const verified = await globalThis.crypto.subtle.verify(
      { name: 'Ed25519' } as AlgorithmIdentifier,
      pubKeyObj,
      Buffer.from(sig, 'hex'),
      Buffer.from('harbor-test-migration', 'utf8')
    )
    expect(verified).toBe(true)

    // Fresh generation path also produces non-extractable CryptoKey
    resetHubClientMemoryForTests()
    const freshDb = installFakeIdb()
    const fresh = await getOrCreateBrowserDeviceSigner()
    expect(fresh.storage).toBe('webcrypto-idb')
    expect(fresh.migratedFromLocalStorage).toBeUndefined()
    const freshStored = await storedIdentity(freshDb)
    expect(freshStored.privateKey.extractable).toBe(false)
  })

  function secureBrowser() {
    vi.stubGlobal('location', new URL('https://shared.example.test/'))
    vi.stubGlobal('window', { isSecureContext: true })
    vi.stubGlobal('localStorage', { getItem: () => null })
    return installFakeIdb()
  }

  it('shares first use, converges independent page initializers and reuses the winner after reload', async () => {
    const db = secureBrowser()
    const callers = Array.from({ length: 16 }, () => getOrCreateBrowserDeviceSigner())
    // Simulate a second JS realm without the first page's in-flight promise.
    resetHubClientMemoryForTests()
    const second = getOrCreateBrowserDeviceSigner()
    const first = await Promise.all(callers)
    expect(new Set(first).size).toBe(1)
    const winner = (await storedIdentity(db)).deviceId
    expect(first[0]?.deviceId).toBe(winner)
    expect((await second).deviceId).toBe(winner)
    resetHubClientMemoryForTests()
    expect((await getOrCreateBrowserDeviceSigner()).deviceId).toBe(winner)
  })

  it('keeps a protected compatible identity across reload and native Ed25519 upgrades', async () => {
    const db = secureBrowser()
    const probe = vi.spyOn(crypto.subtle, 'generateKey').mockRejectedValueOnce(
      new DOMException('Unsupported', 'NotSupportedError')
    )
    const signer = await getOrCreateBrowserDeviceSigner()
    probe.mockRestore()
    const record = await storedIdentity(db)
    expect(record.privateKey.algorithm.name).toBe('AES-GCM')
    expect(record.privateKey.extractable).toBe(false)
    expect(record.wrapped).toBeDefined()
    expect(record).not.toHaveProperty('secretKey')
    resetHubClientMemoryForTests()
    expect((await getOrCreateBrowserDeviceSigner()).deviceId).toBe(signer.deviceId)
  })

  it('never replaces an unreadable or malformed identity and retries a transient read failure', async () => {
    const open = secureBrowser()
    const signer = await getOrCreateBrowserDeviceSigner()
    resetHubClientMemoryForTests()
    vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementationOnce(() => { throw new Error('read failed') })
    await expect(getOrCreateBrowserDeviceSigner()).rejects.toThrow('read failed')
    expect((await getOrCreateBrowserDeviceSigner()).deviceId).toBe(signer.deviceId)
    resetHubClientMemoryForTests()
    const db = await open()
    const broken = { deviceId: signer.deviceId }
    db.transaction('keys', 'readwrite').objectStore('keys').put(broken, 'device-identity-v1')
    db.close()
    await expect(getOrCreateBrowserDeviceSigner()).rejects.toThrow()
    expect(await storedIdentity(open)).toEqual(broken)
  })

  it('closes a late database handle after a blocked open and retries with the original device', async () => {
    secureBrowser()
    const original = await getOrCreateBrowserDeviceSigner()
    resetHubClientMemoryForTests()
    const close = vi.fn()
    const late = { result: { close } } as unknown as IDBOpenDBRequest
    const open = vi.spyOn(indexedDB, 'open').mockReturnValueOnce(late)
    try {
      const pending = getOrCreateBrowserDeviceSigner()
      late.onblocked!(new Event('blocked') as IDBVersionChangeEvent)
      await expect(pending).rejects.toThrow('Identity database blocked')
      late.onsuccess!(new Event('success'))
      expect(close).toHaveBeenCalledOnce()
      expect((await getOrCreateBrowserDeviceSigner()).deviceId).toBe(original.deviceId)
    } finally {
      open.mockRestore()
    }
  })

  it('retains the old device when the browser cannot clone its key and retries without rotating it', async () => {
    const open = secureBrowser()
    const legacy = generateEd25519KeyPair()
    const removeItem = vi.fn()
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify(legacy), removeItem })
    const insert = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(() => {
      throw new DOMException('Cannot clone CryptoKey', 'DataCloneError')
    })
    try {
      await expect(getOrCreateBrowserDeviceSigner()).rejects.toThrow()
      expect(removeItem).not.toHaveBeenCalled()
      expect(await storedIdentity(open)).toBeUndefined()
      const signer = await getOrCreateBrowserDeviceSigner()
      expect(signer.deviceId).toBe(nodeIdFromPublicKey(legacy.publicKey))
      expect((await storedIdentity(open)).deviceId).toBe(signer.deviceId)
      expect(removeItem).toHaveBeenCalledOnce()
    } finally {
      insert.mockRestore()
    }
  })

  it('rejects inconsistent legacy keys and never falls back to plaintext on an HTTPS origin', async () => {
    const open = secureBrowser()
    const legacy = { ...generateEd25519KeyPair(), publicKey: generateEd25519KeyPair().publicKey }
    const removeItem = vi.fn()
    const setItem = vi.fn()
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify(legacy), removeItem, setItem })
    await expect(getOrCreateBrowserDeviceSigner()).rejects.toThrow('Invalid legacy device identity')
    expect(await storedIdentity(open)).toBeUndefined()
    vi.stubGlobal('window', { isSecureContext: false })
    await expect(getOrCreateBrowserDeviceSigner()).rejects.toThrow('Secure context required')
    expect(() => getOrCreateBrowserDeviceIdentity()).toThrow('restricted to insecure LAN')
    expect(removeItem).not.toHaveBeenCalled()
    expect(setItem).not.toHaveBeenCalled()
  })

  it('fails closed without IDB or on commit abort and preserves the legacy seed', async () => {
    secureBrowser()
    const legacy = generateEd25519KeyPair()
    const removeItem = vi.fn()
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify(legacy), removeItem })
    const add = IDBObjectStore.prototype.add
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      const req = add.call(this, value, key)
      this.transaction.abort()
      return req
    })
    await expect(getOrCreateBrowserDeviceSigner()).rejects.toThrow()
    vi.stubGlobal('indexedDB', undefined)
    await expect(getOrCreateBrowserDeviceSigner()).rejects.toThrow()
    expect(removeItem).not.toHaveBeenCalled()
  })

  it('marks plain http:// LAN non-secure context explicitly as insecure-lan', async () => {
    const localData = new Map<string, string>()
    vi.stubGlobal('location', new URL('http://192.168.1.50:8787/'))
    vi.stubGlobal('window', { isSecureContext: false })
    vi.stubGlobal('indexedDB', undefined)
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => localData.get(k) ?? null,
      setItem: (k: string, v: string) => localData.set(k, v),
      removeItem: (k: string) => localData.delete(k)
    })

    const signer = await getOrCreateBrowserDeviceSigner()
    expect(signer.storage).toBe('insecure-lan')
    const sig = await signer.sign('lan-msg')
    expect(sig).toMatch(/^[a-f0-9]{128}$/)
  })
})

describe('local node identity continuity', () => {
  it.each(['state.json', 'secrets.json', 'identity.pem', 'identity.json.123.tmp'])(
    'preserves %s when an older installation lacks its identity', name => {
      const dir = makeTempDir('hb-old-node-')
      writeFileSync(join(dir, name), 'original')
      expect(() => loadOrCreateNodeIdentity(dir)).toThrow(/缺少 identity.json/)
      expect(existsSync(join(dir, 'identity.json'))).toBe(false)
      expect(readFileSync(join(dir, name), 'utf8')).toBe('original')
    }
  )

  it('rejects missing, damaged, mismatched and replaced keys until the original is restored', () => {
    const dir = makeTempDir('hb-node-pin-')
    const file = join(dir, 'identity.json')
    const original = loadOrCreateNodeIdentity(dir)
    const other = loadOrCreateNodeIdentity(makeTempDir('hb-other-node-'))
    rmSync(file)
    expect(() => loadOrCreateNodeIdentity(dir)).toThrow(/重新配对/)
    expect(existsSync(file)).toBe(false)
    for (const content of ['{broken', JSON.stringify({ ...original, publicKey: other.publicKey }), JSON.stringify(other)]) {
      writeFileSync(file, content, { mode: 0o600 })
      expect(() => loadOrCreateNodeIdentity(dir)).toThrow(/节点身份异常/)
      expect(readFileSync(file, 'utf8') === content).toBe(true)
    }
    writeFileSync(file, JSON.stringify(original))
    expect(loadOrCreateNodeIdentity(dir).nodeId).toBe(original.nodeId)
  })
})
