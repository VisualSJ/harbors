import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeE2eeTranscriptHash,
  computeInviteProof,
  createE2eeChannel,
  deriveE2eeSessionKeys,
  encodeJsonFrame,
  FRAME_KIND,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  HUB_CAPABILITIES,
  INVITE_TTL_MS,
  NODE_CAPABILITIES,
  nodeIdFromPublicKey,
  parsePairUrl,
  PROTOCOL_VERSION,
  randomHex,
  RPC_METHOD,
  signE2eeTranscript,
  signHubChallenge,
  verifyE2eeTranscript,
  verifyInviteProof,
  type Ed25519KeyPair,
  type HubEnvelopePayload,
  type HubServerMessage,
  type NodeInviteResult
} from '@harbor/contracts'
import { createHubServer } from '../../../../hub/index.js'
import { createDefaultAuthzPort, createDeviceRegistry } from '../../../../server/auth/index.js'
import { createNodes, type RemoteBrowserDispatcherBridge } from '../../../../server/nodes/index.js'
import { createBrowserE2eeManager } from '../../../../server/nodes/internal/browser-e2ee.js'
import { createPeerHandshakeManager } from '../../../../server/nodes/internal/peer-e2ee.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function stubBridge(): RemoteBrowserDispatcherBridge {
  return {
    bootId: 'boot_test_1',
    onConnect() {},
    onDisconnect() {},
    async onRpcRequest(_conn, req) {
      return { id: req.id, result: { ok: true } }
    },
    onPtyWrite() {},
    onPtyFencedWrite() {},
    onPtyFlow() {}
  }
}

async function attemptClientAuth(
  hubWsUrl: string,
  targetNodeId: string,
  clientKey: Ed25519KeyPair,
  inviteId?: string
): Promise<{ readonly admitted: boolean; readonly code?: number; readonly reason?: string; readonly ws?: WebSocket }> {
  const clientId = nodeIdFromPublicKey(clientKey.publicKey)
  const ws = new WebSocket(hubWsUrl)
  const [chRaw] = await once(ws, 'message')
  const ch = JSON.parse(String(chRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
  ws.send(
    JSON.stringify({
      type: 'hub.auth_client',
      clientId,
      publicKey: clientKey.publicKey,
      signature: signHubChallenge('client', ch.nonce, clientId, targetNodeId, clientKey.secretKey),
      targetNodeId,
      ...(inviteId ? { inviteId } : {}),
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: COMPAT_PROTOCOL_VERSION,
      capabilities: [...HUB_CAPABILITIES]
    })
  )
  return await new Promise((resolve) => {
    ws.once('message', (raw) => {
      const msg = JSON.parse(String(raw)) as HubServerMessage
      if (msg.type === 'hub.welcome') {
        resolve({ admitted: true, ws })
      }
    })
    ws.once('close', (code, reasonBuf) => {
      resolve({ admitted: false, code, reason: String(reasonBuf) })
    })
  })
}

describe('Invite timeliness, capacity bounds, and security guarantees', () => {
  it('expires invites after 2 minutes, sweeps via 2s timer and withdraws from Hub, revokes old auto-invite on refresh, caps active invites <= 64, and returns NodeInviteResult metadata', async () => {
    const dir = makeTempDir('harbor-nodes-ttl-')
    let clock = 1_700_000_000_000
    const devices = createDeviceRegistry(':memory:', vi.fn(), vi.fn(), () => clock)
    const externalHub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      publicMode: true,
      staticDir: null
    })
    const nodes = createNodes({
      dataDir: dir,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      devices,
      authz: createDefaultAuthzPort(),
      getBrowserBridge: () => stubBridge(),
      execute: async () => ({}),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close() {} }),
      now: () => clock
    })

    const socketsToClose: WebSocket[] = []
    try {
      // 1. Enable LAN Hub & verify 2-minute TTL + serverTimeMs (redacted hub.status)
      const lanStatusRes = await nodes.manageHub({ action: 'setLan', enabled: true })
      expect(lanStatusRes.ok).toBe(true)
      if (!lanStatusRes.ok) throw new Error(lanStatusRes.error.message)
      const lanStatus = lanStatusRes.value
      expect(lanStatus.lanSecret).toBeUndefined()
      expect(lanStatus.lanInviteUrl).toBeUndefined()
      expect(lanStatus.lanInviteExpiresAtMs).toBe(clock + INVITE_TTL_MS)
      expect(lanStatus.serverTimeMs).toBe(clock)

      const firstLanRes = await nodes.manageHub({ action: 'createInvite', hubId: 'lan', kind: 'device' })
      expect(firstLanRes.ok).toBe(true)
      if (!firstLanRes.ok) throw new Error(firstLanRes.error.message)
      const firstLanParsed = parsePairUrl(firstLanRes.value.invite!.url)
      expect(firstLanParsed.ok).toBe(true)
      if (!firstLanParsed.ok) throw new Error('bad lan pair url')
      const lanWsUrl = lanStatus.lanWsUrl!
      const hostNodeId = lanStatus.nodeId

      // 2. Manual refresh immediately invalidates the previous auto LAN invite on Hub!
      const refreshedRes = await nodes.manageHub({ action: 'createInvite', hubId: 'lan', kind: 'device' })
      expect(refreshedRes.ok).toBe(true)
      if (!refreshedRes.ok) throw new Error(refreshedRes.error.message)
      const secondLanParsed = parsePairUrl(refreshedRes.value.invite!.url)
      expect(secondLanParsed.ok).toBe(true)
      if (!secondLanParsed.ok) throw new Error('bad refreshed url')
      expect(secondLanParsed.value.inviteId).not.toBe(firstLanParsed.value.inviteId)

      const stranger = generateEd25519KeyPair()
      await vi.waitFor(async () => {
        const oldAttempt = await attemptClientAuth(lanWsUrl, hostNodeId, stranger, firstLanParsed.value.inviteId)
        expect(oldAttempt.admitted).toBe(false)
        expect(oldAttempt.code).toBe(4001)
        // Without a valid private Hub secret HMAC, stranger probes MUST receive generic 'Unauthorized' (no oracle!)
        expect(oldAttempt.reason).toBe('Unauthorized')
      })
      const newAttempt = await attemptClientAuth(lanWsUrl, hostNodeId, stranger, secondLanParsed.value.inviteId)
      expect(newAttempt.admitted).toBe(true)
      if (newAttempt.ws) socketsToClose.push(newAttempt.ws)

      // 3. node.manage({ action: 'invite' }) returns structured NodeInviteResult with expiresAtMs, ttlMs, serverTimeMs
      const localConn = {
        id: 'local-1',
        sendEvent: () => true,
        sendPtyData: () => true
      }
      const nodeInvite = (await nodes.request(
        'node.manage',
        { action: 'invite', host: '127.0.0.1' },
        localConn
      )) as NodeInviteResult
      expect(nodeInvite).toMatchObject({
        url: expect.stringContaining('#pair='),
        link: nodeInvite.url,
        hubId: 'lan',
        ttlMs: INVITE_TTL_MS,
        expiresAtMs: clock + INVITE_TTL_MS,
        serverTimeMs: clock
      })
      const nodeInviteParsed = parsePairUrl(nodeInvite.url)
      expect(nodeInviteParsed.ok).toBe(true)
      if (!nodeInviteParsed.ok) throw new Error('bad node invite url')

      // Changing browser address must revoke the browser invitation without rotating the node one.
      expect((await nodes.manageHub({ action: 'setInviteHost', kind: 'device', host: '127.0.0.1' })).ok).toBe(true)
      const other = generateEd25519KeyPair()
      await vi.waitFor(async () => {
        const attempt = await attemptClientAuth(lanWsUrl, hostNodeId, other, secondLanParsed.value.inviteId)
        if (attempt.ws) attempt.ws.close()
        expect(attempt.admitted).toBe(false)
      })
      const stillValid = await attemptClientAuth(lanWsUrl, hostNodeId, other, nodeInviteParsed.value.inviteId)
      if (stillValid.ws) socketsToClose.push(stillValid.ws)
      expect(stillValid.admitted).toBe(true)

      // 4. Advance clock past 120s -> 2s sweepTimer cleans expired invites and withdraws them from Hub
      clock += INVITE_TTL_MS + 1
      await vi.waitFor(
        async () => {
          const expiredAttempt = await attemptClientAuth(
            lanWsUrl,
            hostNodeId,
            stranger,
            nodeInviteParsed.value.inviteId
          )
          expect(expiredAttempt.admitted).toBe(false)
          expect(expiredAttempt.code).toBe(4001)
          expect(expiredAttempt.reason).toBe('Unauthorized')
        },
        { timeout: 5000 }
      )

      // 4b. Official relay manual refresh also invalidates the previous autoOfficialInvite on the official Hub
      const prevOfficialEnv = process.env.HARBOR_OFFICIAL_HUB_URL
      process.env.HARBOR_OFFICIAL_HUB_URL = externalHub.wsUrl
      try {
        const offEnabled = await nodes.manageHub({ action: 'setOfficial', enabled: true })
        expect(offEnabled.ok).toBe(true)
        await vi.waitFor(() => expect(nodes.hubStatus().officialOnline).toBe(true))
        const firstOfficialRes = await nodes.manageHub({ action: 'createInvite', hubId: 'official', kind: 'device' })
        expect(firstOfficialRes.ok).toBe(true)
        if (!firstOfficialRes.ok) throw new Error(firstOfficialRes.error.message)
        const firstOfficialUrl = firstOfficialRes.value.invite!.url
        const firstOfficial = parsePairUrl(firstOfficialUrl)
        expect(firstOfficial.ok).toBe(true)
        if (!firstOfficial.ok) throw new Error('bad official url')

        const refreshedOff = await nodes.manageHub({ action: 'createInvite', hubId: 'official', kind: 'device' })
        expect(refreshedOff.ok).toBe(true)
        if (!refreshedOff.ok) throw new Error(refreshedOff.error.message)
        const secondOfficial = parsePairUrl(refreshedOff.value.invite!.url)
        expect(secondOfficial.ok).toBe(true)
        if (!secondOfficial.ok) throw new Error('bad refreshed official url')
        expect(secondOfficial.value.inviteId).not.toBe(firstOfficial.value.inviteId)

        await vi.waitFor(async () => {
          const oldOff = await attemptClientAuth(externalHub.wsUrl, hostNodeId, stranger, firstOfficial.value.inviteId)
          expect(oldOff.admitted).toBe(false)
          expect(oldOff.code).toBe(4001)
          expect(oldOff.reason).toBe('Unauthorized')
        })
        const newOff = await attemptClientAuth(externalHub.wsUrl, hostNodeId, stranger, secondOfficial.value.inviteId)
        expect(newOff.admitted).toBe(true)
        if (newOff.ws) socketsToClose.push(newOff.ws)

        await nodes.manageHub({ action: 'setOfficial', enabled: false })
      } finally {
        if (prevOfficialEnv === undefined) delete process.env.HARBOR_OFFICIAL_HUB_URL
        else process.env.HARBOR_OFFICIAL_HUB_URL = prevOfficialEnv
      }

      // 5. Add external Hub and generate 140 invites (> Zod max(128)) -> capped to 64, Hub never disconnects with 4002!
      const addedRes = await nodes.manageHub({
        action: 'addUpstream',
        name: 'Stress Hub',
        url: externalHub.wsUrl
      })
      expect(addedRes.ok).toBe(true)
      if (!addedRes.ok) throw new Error(addedRes.error.message)
      const upstreamHubId = addedRes.value.upstreams[0]!.hubId
      await vi.waitFor(() => {
        expect(nodes.hubStatus().upstreams.find((u) => u.hubId === upstreamHubId)?.online).toBe(true)
      })

      const issuedIds: string[] = []
      for (let i = 0; i < 140; i += 1) {
        const inv = await nodes.manageHub({ action: 'createInvite', hubId: upstreamHubId })
        expect(inv.ok).toBe(true)
        if (!inv.ok) throw new Error(inv.error.message)
        issuedIds.push(inv.value.invite!.inviteId)
      }

      // Node stays online (no 4002 schema disconnect); oldest invite evicted, newest invite admitted
      expect(nodes.hubStatus().upstreams.find((u) => u.hubId === upstreamHubId)?.online).toBe(true)
      const evictedAttempt = await attemptClientAuth(externalHub.wsUrl, hostNodeId, stranger, issuedIds[0])
      expect(evictedAttempt.admitted).toBe(false)
      expect(evictedAttempt.code).toBe(4001)
      expect(evictedAttempt.reason).toBe('Unauthorized')

      const latestAttempt = await attemptClientAuth(
        externalHub.wsUrl,
        hostNodeId,
        stranger,
        issuedIds[issuedIds.length - 1]
      )
      expect(latestAttempt.admitted).toBe(true)
      if (latestAttempt.ws) socketsToClose.push(latestAttempt.ws)
    } finally {
      for (const ws of socketsToClose) {
        try {
          ws.terminate()
        } catch {
          // Ignore
        }
      }
      await nodes.close()
      await externalHub.close()
      devices.close()
    }
  })

  it('enforces invite proof verification & hubId matching BEFORE binding/consuming on both Browser and Peer paths, rejects second device hijacking, and prevents replay', () => {
    const hostKeyPair = generateEd25519KeyPair()
    const hostIdentity = {
      ...hostKeyPair,
      nodeId: nodeIdFromPublicKey(hostKeyPair.publicKey)
    }
    const clock = 1_700_000_000_000
    const devices = createDeviceRegistry(':memory:', vi.fn(), vi.fn(), () => clock)

    // In-memory invite store mirroring nodes.ts strict verification rules
    interface Ticket {
      readonly inviteId: string
      readonly hubId: string
      readonly oneTimeSecret: string
      readonly expiresAtMs: number
      boundPeerId?: string
    }
    const tickets = new Map<string, Ticket>()
    const browserTicket: Ticket = {
      inviteId: 'inv_browser_sec_1',
      hubId: 'lan',
      oneTimeSecret: randomHex(32),
      expiresAtMs: clock + INVITE_TTL_MS
    }
    const peerTicket: Ticket = {
      inviteId: 'inv_peer_sec_1',
      hubId: 'hub_custom_1',
      oneTimeSecret: randomHex(32),
      expiresAtMs: clock + INVITE_TTL_MS
    }
    tickets.set(browserTicket.inviteId, browserTicket)
    tickets.set(peerTicket.inviteId, peerTicket)

    const browserRelays: Array<{ hubId: string; toId: string; channelId: string; payload: HubEnvelopePayload }> = []
    let queuedApproval: Parameters<Parameters<typeof createBrowserE2eeManager>[0]['onQueueSasApproval']>[0] | undefined

    const browserMgr = createBrowserE2eeManager({
      identity: hostIdentity,
      devices,
      bridge: stubBridge(),
      authz: createDefaultAuthzPort(),
      getLocalName: () => 'Host',
      getHubName: (id) => id,
      now: () => clock,
      verifyAndBindInvite({ inviteId, hubId, deviceId, transcriptHash, inviteProof }) {
        const inv = tickets.get(inviteId)
        if (!inv || inv.expiresAtMs <= clock) return false
        if (inv.hubId !== hubId) return false
        if (inv.boundPeerId && inv.boundPeerId !== deviceId) return false
        if (!verifyInviteProof(inviteProof, inv.oneTimeSecret, transcriptHash)) return false
        inv.boundPeerId = deviceId
        return true
      },
      consumeInvite(inviteId) {
        tickets.delete(inviteId)
      },
      sendRelay(hubId, toId, channelId, payload) {
        browserRelays.push({ hubId, toId, channelId, payload })
        return true
      },
      onQueueSasApproval(pending) {
        queuedApproval = pending
      },
      onAuthPolicyChanged() {}
    })

    function runBrowserHandshake(input: {
      hubId: string
      deviceKey: Ed25519KeyPair
      inviteId: string
      secretForProof: string
    }) {
      const deviceId = nodeIdFromPublicKey(input.deviceKey.publicKey)
      const channelId = `ch_${randomHex(6)}`
      const eph = generateX25519KeyPair()
      const nonce = randomHex(32)
      browserRelays.length = 0

      browserMgr.handleRelay(input.hubId, deviceId, channelId, {
        kind: 'e2ee.init',
        initiatorKind: 'device',
        initiatorName: 'Phone',
        initiatorPublicKey: input.deviceKey.publicKey,
        ephPublicKey: eph.publicKey,
        nonce,
        transcriptVersion: 2,
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...CLIENT_CAPABILITIES],
        inviteId: input.inviteId,
        action: 'request'
      })
      const resp = browserRelays.find((r) => r.payload.kind === 'e2ee.resp')!
      if (resp.payload.kind !== 'e2ee.resp') throw new Error('expected e2ee.resp')
      const transcriptHash = computeE2eeTranscriptHash({
        version: 2,
        initiatorId: deviceId,
        initiatorPublicKey: input.deviceKey.publicKey,
        initiatorEphPublicKey: eph.publicKey,
        initiatorNonce: nonce,
        responderNodeId: hostIdentity.nodeId,
        responderPublicKey: hostIdentity.publicKey,
        responderEphPublicKey: resp.payload.ephPublicKey,
        responderNonce: resp.payload.nonce,
        initiatorKind: 'device',
        channelId,
        inviteId: input.inviteId,
        canonicalHubKey: resp.payload.canonicalHubKey,
        compatTag: resp.payload.compatTag,
        wireVersion: resp.payload.wireVersion,
        effectiveCapabilities: resp.payload.capabilities
      })
      expect(verifyE2eeTranscript('responder', transcriptHash, resp.payload.signature, hostIdentity.publicKey)).toBe(true)

      browserRelays.length = 0
      browserMgr.handleRelay(input.hubId, deviceId, channelId, {
        kind: 'e2ee.auth',
        signature: signE2eeTranscript('initiator', transcriptHash, input.deviceKey.secretKey),
        inviteProof: computeInviteProof(input.secretForProof, transcriptHash)
      })
      return browserRelays.find((r) => r.payload.kind === 'e2ee.state')?.payload
    }

    const attackerKey = generateEd25519KeyPair()
    const victimKey = generateEd25519KeyPair()
    const secondDeviceKey = generateEd25519KeyPair()

    // (Browser 1) Forged inviteProof must NOT lock or burn the invite
    const forgedBrowser = runBrowserHandshake({
      hubId: 'lan',
      deviceKey: attackerKey,
      inviteId: browserTicket.inviteId,
      secretForProof: randomHex(32)
    })
    expect(forgedBrowser).toMatchObject({ kind: 'e2ee.state', state: 'expired' })
    expect(browserTicket.boundPeerId).toBeUndefined()
    expect(tickets.has(browserTicket.inviteId)).toBe(true)

    // (Browser 2) Wrong hubId even with valid secret must NOT lock or burn the invite
    const wrongHubBrowser = runBrowserHandshake({
      hubId: 'official',
      deviceKey: attackerKey,
      inviteId: browserTicket.inviteId,
      secretForProof: browserTicket.oneTimeSecret
    })
    expect(wrongHubBrowser).toMatchObject({ kind: 'e2ee.state', state: 'expired' })
    expect(browserTicket.boundPeerId).toBeUndefined()

    // (Browser 3) Legitimate device succeeds and binds the invite to victimKey
    const legitBrowser = runBrowserHandshake({
      hubId: 'lan',
      deviceKey: victimKey,
      inviteId: browserTicket.inviteId,
      secretForProof: browserTicket.oneTimeSecret
    })
    expect(legitBrowser).toMatchObject({ kind: 'e2ee.state', state: 'pending' })
    expect(browserTicket.boundPeerId).toBe(nodeIdFromPublicKey(victimKey.publicKey))

    // (Browser 4) Second device trying to hijack the bound invite is rejected
    const hijackBrowser = runBrowserHandshake({
      hubId: 'lan',
      deviceKey: secondDeviceKey,
      inviteId: browserTicket.inviteId,
      secretForProof: browserTicket.oneTimeSecret
    })
    expect(hijackBrowser).toMatchObject({ kind: 'e2ee.state', state: 'expired' })

    // (Browser 5) Approving consumes the invite so replay is permanently rejected
    expect(queuedApproval).toBeDefined()
    queuedApproval!.approve()
    expect(tickets.has(browserTicket.inviteId)).toBe(false)
    const replayBrowser = runBrowserHandshake({
      hubId: 'lan',
      deviceKey: secondDeviceKey,
      inviteId: browserTicket.inviteId,
      secretForProof: browserTicket.oneTimeSecret
    })
    expect(replayBrowser).toMatchObject({ kind: 'e2ee.state', state: 'expired' })

    // --- Peer path security checks ---
    const peerRelays: Array<{ hubId: string; toId: string; channelId: string; payload: HubEnvelopePayload }> = []
    const peerMgr = createPeerHandshakeManager({
      identity: hostIdentity,
      sendRelay(hubId, toId, channelId, payload) {
        peerRelays.push({ hubId, toId, channelId, payload })
        return true
      },
      getKnownPeer: () => undefined,
      getLocalPermissions: () => ({ name: 'Host', workbench: false, syncTasks: false }),
      verifyAndConsumeInvite({ inviteId, hubId, transcriptHash, inviteProof }) {
        const inv = tickets.get(inviteId)
        if (!inv || inv.expiresAtMs <= clock) return false
        if (inv.hubId !== hubId) return false
        if (inv.boundPeerId) return false
        if (!verifyInviteProof(inviteProof, inv.oneTimeSecret, transcriptHash)) return false
        tickets.delete(inviteId)
        return true
      },
      onAutoPairWithInvite() {},
      onQueueSasApproval() {},
      onRouteEstablished() {},
      onRouteUpdated() {},
      onRouteClosed() {},
      onExecuteRequest: async () => ({}),
      onStreamPacket() {},
      onReleaseChannel() {}
    })

    function runPeerHandshake(input: {
      hubId: string
      peerKey: Ed25519KeyPair
      inviteId: string
      secretForProof: string
    }) {
      const peerId = nodeIdFromPublicKey(input.peerKey.publicKey)
      const channelId = `pch_${randomHex(6)}`
      const eph = generateX25519KeyPair()
      const nonce = randomHex(32)
      peerRelays.length = 0

      peerMgr.handleRelay(input.hubId, peerId, channelId, {
        kind: 'e2ee.init',
        initiatorKind: 'node',
        initiatorName: 'Peer',
        initiatorPublicKey: input.peerKey.publicKey,
        ephPublicKey: eph.publicKey,
        nonce,
        transcriptVersion: 2,
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...NODE_CAPABILITIES],
        inviteId: input.inviteId
      })
      const resp = peerRelays.find((r) => r.payload.kind === 'e2ee.resp')!
      if (resp.payload.kind !== 'e2ee.resp') throw new Error('expected peer e2ee.resp')
      const transcriptHash = computeE2eeTranscriptHash({
        version: 2,
        initiatorId: peerId,
        initiatorPublicKey: input.peerKey.publicKey,
        initiatorEphPublicKey: eph.publicKey,
        initiatorNonce: nonce,
        responderNodeId: hostIdentity.nodeId,
        responderPublicKey: hostIdentity.publicKey,
        responderEphPublicKey: resp.payload.ephPublicKey,
        responderNonce: resp.payload.nonce,
        initiatorKind: 'node',
        channelId,
        inviteId: input.inviteId,
        canonicalHubKey: resp.payload.canonicalHubKey,
        compatTag: resp.payload.compatTag,
        wireVersion: resp.payload.wireVersion,
        effectiveCapabilities: resp.payload.capabilities
      })

      peerRelays.length = 0
      peerMgr.handleRelay(input.hubId, peerId, channelId, {
        kind: 'e2ee.auth',
        signature: signE2eeTranscript('initiator', transcriptHash, input.peerKey.secretKey),
        inviteProof: computeInviteProof(input.secretForProof, transcriptHash)
      })
      return peerRelays.find((r) => r.payload.kind === 'e2ee.state')?.payload
    }

    const peerAttacker = generateEd25519KeyPair()
    const peerLegit = generateEd25519KeyPair()

    // (Peer 1) Forged proof does NOT burn the peer invite
    expect(
      runPeerHandshake({
        hubId: 'hub_custom_1',
        peerKey: peerAttacker,
        inviteId: peerTicket.inviteId,
        secretForProof: randomHex(32)
      })
    ).toMatchObject({ kind: 'e2ee.state', state: 'expired' })
    expect(tickets.has(peerTicket.inviteId)).toBe(true)

    // (Peer 2) Wrong hubId does NOT burn the peer invite
    expect(
      runPeerHandshake({
        hubId: 'lan',
        peerKey: peerAttacker,
        inviteId: peerTicket.inviteId,
        secretForProof: peerTicket.oneTimeSecret
      })
    ).toMatchObject({ kind: 'e2ee.state', state: 'expired' })
    expect(tickets.has(peerTicket.inviteId)).toBe(true)

    // (Peer 3) Legitimate peer consumes the invite once -> requires bidirectional SAS (no skip-SAS!)
    const peerSasQueued: Array<{ approve: () => boolean }> = []
    void peerSasQueued
    expect(
      runPeerHandshake({
        hubId: 'hub_custom_1',
        peerKey: peerLegit,
        inviteId: peerTicket.inviteId,
        secretForProof: peerTicket.oneTimeSecret
      })
    ).toMatchObject({ kind: 'e2ee.state', state: 'pending' })
    expect(tickets.has(peerTicket.inviteId)).toBe(false)

    // (Peer 4) Replay of consumed invite is rejected
    expect(
      runPeerHandshake({
        hubId: 'hub_custom_1',
        peerKey: peerLegit,
        inviteId: peerTicket.inviteId,
        secretForProof: peerTicket.oneTimeSecret
      })
    ).toMatchObject({ kind: 'e2ee.state', state: 'expired' })

    peerMgr.closeAll()
    browserMgr.closeAll()
    devices.close()
  })

  it.each(['revocation after 35 days', 'natural expiry'] as const)('drops outstanding and late replies on %s', async mode => {
    const finite = mode === 'natural expiry'
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let dispatched = 0
    let trustedAfterAwait: boolean | undefined
    let clock = 1_700_000_000_000
    const hostKeyPair = generateEd25519KeyPair()
    const hostIdentity = {
      ...hostKeyPair,
      nodeId: nodeIdFromPublicKey(hostKeyPair.publicKey)
    }
    const disconnectedIds: string[] = []
    const relays: Array<{ hubId: string; toId: string; channelId: string; payload: HubEnvelopePayload }> = []
    let mgrRef: ReturnType<typeof createBrowserE2eeManager> | undefined

    const devices = createDeviceRegistry(
      ':memory:',
      vi.fn(),
      (id) => {
        disconnectedIds.push(id)
        mgrRef?.disconnectDevice(id, 4003)
      },
      () => clock
    )

    const mgr = createBrowserE2eeManager({
      identity: hostIdentity,
      devices,
      bridge: {
        ...stubBridge(),
        async onRpcRequest(conn, req) {
          dispatched++
          await pending
          trustedAfterAwait = conn.trusted
          return { id: req.id, result: 'late private response' }
        }
      },
      authz: createDefaultAuthzPort(),
      getLocalName: () => 'Host',
      getHubName: (id) => id,
      now: () => clock,
      verifyAndBindInvite: () => false,
      consumeInvite: () => {},
      sendRelay(hubId, toId, channelId, payload) {
        relays.push({ hubId, toId, channelId, payload })
        return true
      },
      onQueueSasApproval: () => {},
      onAuthPolicyChanged: () => {}
    })
    mgrRef = mgr

    try {
      const browserKey = generateEd25519KeyPair()
      const deviceId = nodeIdFromPublicKey(browserKey.publicKey)
      devices.approvePublicKey({
        publicKey: browserKey.publicKey,
        name: 'Long-Lived Phone',
        ...(finite ? { expiresInDays: 36 } : {}),
        hubId: 'lan',
        hubName: 'LAN'
      })

      // Complete handshake & HELLO to open an active session
      const channelId = 'bc_long_lived'
      const eph = generateX25519KeyPair()
      const nonce = randomHex(32)
      mgr.handleRelay('lan', deviceId, channelId, {
        kind: 'e2ee.init',
        initiatorKind: 'device',
        initiatorPublicKey: browserKey.publicKey,
        ephPublicKey: eph.publicKey,
        nonce,
        transcriptVersion: 2,
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...CLIENT_CAPABILITIES],
        action: 'status'
      })
      const resp = relays.find((r) => r.payload.kind === 'e2ee.resp')!
      if (resp.payload.kind !== 'e2ee.resp') throw new Error('expected resp')
      const transcriptHash = computeE2eeTranscriptHash({
        version: 2,
        initiatorId: deviceId,
        initiatorPublicKey: browserKey.publicKey,
        initiatorEphPublicKey: eph.publicKey,
        initiatorNonce: nonce,
        responderNodeId: hostIdentity.nodeId,
        responderPublicKey: hostIdentity.publicKey,
        responderEphPublicKey: resp.payload.ephPublicKey,
        responderNonce: resp.payload.nonce,
        initiatorKind: 'device',
        channelId,
        canonicalHubKey: resp.payload.canonicalHubKey,
        compatTag: resp.payload.compatTag,
        wireVersion: resp.payload.wireVersion,
        effectiveCapabilities: resp.payload.capabilities
      })
      const keys = deriveE2eeSessionKeys('initiator', eph.secretKey, resp.payload.ephPublicKey, transcriptHash)
      if (!keys.ok) throw new Error('key derivation failed')
      const clientChannel = createE2eeChannel({
        channelId,
        role: 'initiator',
        sendKey: keys.value.sendKey,
        recvKey: keys.value.recvKey
      })

      mgr.handleRelay('lan', deviceId, channelId, {
        kind: 'e2ee.auth',
        signature: signE2eeTranscript('initiator', transcriptHash, browserKey.secretKey)
      })
      const helloFrame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: '1',
        method: RPC_METHOD.HELLO,
        params: {
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: PROTOCOL_VERSION,
          token: 'e2ee-paired-browser',
          clientKind: 'frontend',
          capabilities: [...CLIENT_CAPABILITIES]
        }
      })
      if (!helloFrame.ok) throw new Error('encode hello failed')
      const sealedHello = clientChannel.seal(helloFrame.value)
      mgr.handleRelay('lan', deviceId, channelId, {
        kind: 'e2ee.frame',
        seq: sealedHello.seq,
        data: sealedHello.data
      })
      await Promise.resolve()

      // Simulate staying continuously connected for 35 days (past 30-day window) with daily sweep cycles
      for (let day = 1; day <= 35; day += 1) {
        clock += 24 * 3_600_000
        mgr.renewActiveDevices()
        devices.sweep()
      }
      expect(disconnectedIds).toEqual([])
      expect(devices.listHubDevices().map((d) => d.deviceId)).toEqual([deviceId])

      const idle = devices.approvePublicKey({
        publicKey: generateEd25519KeyPair().publicKey, name: 'Idle', hubId: 'lan', hubName: 'LAN', expiresInDays: 1
      })
      const call = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id: 'pending', method: 'session.list', params: {} })
      if (!call.ok) throw Error('encode')
      function send(bytes: Uint8Array) {
        mgr.handleRelay('lan', deviceId, channelId, { kind: 'e2ee.frame', ...clientChannel.seal(bytes) })
      }
      send(call.value)
      await Promise.resolve()
      expect(dispatched).toBe(1)
      relays.length = 0
      if (!finite) {
        expect(devices.revoke(deviceId)).toBe(true)
        expect(disconnectedIds).toEqual([deviceId])
      }
      clock += 86_400_000
      mgr.renewActiveDevices()
      devices.sweep()
      release()
      await new Promise(resolve => setImmediate(resolve))
      send(call.value)
      await Promise.resolve()
      expect(dispatched).toBe(1)
      expect(trustedAfterAwait).toBe(false)
      expect(relays.some(r => r.payload.kind === 'e2ee.frame')).toBe(false)
      expect(disconnectedIds.sort()).toEqual([deviceId, idle.deviceId].sort())
      expect(relays.some((r) => r.payload.kind === 'e2ee.close' && r.payload.code === 4003)).toBe(true)
      expect(devices.listHubDevices()).toEqual([])
    } finally {
      mgr.closeAll()
      devices.close()
    }
  })
})
