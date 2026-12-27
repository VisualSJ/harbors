import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { connectRpcClient, type HarborRpcClient } from '../../cli/rpc-client/index.js'
import {
  BINARY_RELAY,
  HUB_CAPABILITIES,
  decodeBinaryRelay,
  encodeBinaryRelay,
  encodeRelayRpc,
  unpackAttachment,
  CLIENT_CAPABILITIES,
  computeE2eeTranscriptHash,
  computeInviteProof,
  createE2eeChannel,
  createTrace,
  decodeJsonPayload,
  deriveE2eeSessionKeys,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  nodeIdFromPublicKey,
  parsePairUrl,
  PROTOCOL_VERSION,
  randomHex,
  RPC_METHOD,
  signE2eeTranscript,
  signHubChallenge,
  verifyE2eeTranscript,
  type Ed25519KeyPair,
  type HubServerMessage,
  type HubStatus,
  type Result,
  type RpcResponse,
  type ServerEvent,
  type WorkspaceInfo
} from '../../contracts/index.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

async function openE2eeBrowser(input: {
  readonly hubWsUrl: string
  readonly targetNodeId: string
  readonly modern?: boolean
  readonly identity: Ed25519KeyPair
  readonly name: string
  readonly inviteId?: string
  readonly oneTimeSecret?: string
  readonly action?: 'status' | 'request'
}) {
  const clientId = nodeIdFromPublicKey(input.identity.publicKey)
  const channelId = `bc_${randomHex(10)}`
  const eph = generateX25519KeyPair()
  const nonce = randomHex(32)
  const ws = new WebSocket(input.hubWsUrl)
  const stateEvents: Array<{
    state: string
    code?: string
    expiresAtMs?: number
  }> = []
  const stateBus = new EventEmitter()
  const replies = new EventEmitter()
  const events: ServerEvent[] = []
  const decoder = new FrameDecoder()
  let e2ee: ReturnType<typeof createE2eeChannel> | undefined
  let sasCode = ''

  const offered = input.modern ? CLIENT_CAPABILITIES : ['chat-attachments', 'binary-frames', 'agent-events-v1']
  ws.on('message', (raw: Buffer, binary) => {
    const msg = binary ? decodeBinaryRelay(raw, true, 4194304) : JSON.parse(raw.toString('utf8')) as HubServerMessage
    if (msg.type === 'hub.challenge') {
      ws.send(
        JSON.stringify({
          type: 'hub.auth_client',
          clientId,
          publicKey: input.identity.publicKey,
          signature: signHubChallenge('client', msg.nonce, clientId, input.targetNodeId, input.identity.secretKey),
          targetNodeId: input.targetNodeId,
          ...(input.inviteId ? { inviteId: input.inviteId } : {}),
          compatTag: 'harbor.compat.v1',
          protocolVersion: 1,
          capabilities: input.modern ? HUB_CAPABILITIES : ['e2ee-relay', 'directory-query', 'policy-sync']
        })
      )
      return
    }
    if (msg.type === 'hub.welcome') {
      ws.send(
        JSON.stringify({
          type: 'hub.relay',
          toId: input.targetNodeId,
          channelId,
          payload: {
            kind: 'e2ee.init',
            initiatorKind: 'device',
            initiatorName: input.name,
            initiatorPublicKey: input.identity.publicKey,
            ephPublicKey: eph.publicKey,
            nonce,
            transcriptVersion: 2,
            ...(input.inviteId ? { inviteId: input.inviteId } : {}),
            action: input.action ?? 'request',
            compatTag: 'harbor.compat.v1',
            protocolVersion: 1,
            capabilities: offered
          }
        })
      )
      return
    }
    if (msg.type === 'hub.relay' && msg.fromId === input.targetNodeId && msg.channelId === channelId) {
      const p = msg.payload
      if (p.kind === 'e2ee.resp') {
        expect(p.capabilities?.includes(BINARY_RELAY)).toBe(Boolean(input.modern))
        expect(nodeIdFromPublicKey(p.responderPublicKey)).toBe(input.targetNodeId)
        const transcriptHash = computeE2eeTranscriptHash({
          version: 2,
          initiatorId: clientId,
          initiatorPublicKey: input.identity.publicKey,
          initiatorEphPublicKey: eph.publicKey,
          initiatorNonce: nonce,
          responderNodeId: input.targetNodeId,
          responderPublicKey: p.responderPublicKey,
          responderEphPublicKey: p.ephPublicKey,
          responderNonce: p.nonce,
          initiatorKind: 'device',
          channelId,
          inviteId: input.inviteId,
          canonicalHubKey: p.canonicalHubKey,
          compatTag: p.compatTag,
          wireVersion: p.wireVersion,
          effectiveCapabilities: p.capabilities
        })
        expect(verifyE2eeTranscript('responder', transcriptHash, p.signature, p.responderPublicKey)).toBe(true)
        const keys = unwrap(deriveE2eeSessionKeys('initiator', eph.secretKey, p.ephPublicKey, transcriptHash))
        sasCode = keys.sasCode
        e2ee = createE2eeChannel({
          channelId,
          role: 'initiator',
          sendKey: keys.sendKey,
          recvKey: keys.recvKey
        })
        ws.send(
          JSON.stringify({
            type: 'hub.relay',
            toId: input.targetNodeId,
            channelId,
            payload: {
              kind: 'e2ee.auth',
              signature: signE2eeTranscript('initiator', transcriptHash, input.identity.secretKey),
              ...(input.oneTimeSecret
                ? { inviteProof: computeInviteProof(input.oneTimeSecret, transcriptHash) }
                : {})
            }
          })
        )
        return
      }
      if (p.kind === 'e2ee.state') {
        stateEvents.push(p)
        stateBus.emit('state', p)
        return
      }
      if (p.kind === 'e2ee.frame' && e2ee) {
        expect(binary).toBe(Boolean(input.modern))
        const plain = unwrap(e2ee.open(p.seq, p.data))
        for (const frame of unwrap(decoder.push(plain))) {
          if (frame.kind === FRAME_KIND.CTRL_EVENT) {
            events.push(unwrap(decodeJsonPayload<ServerEvent>(frame.payload)))
          }
          if (frame.kind === FRAME_KIND.ATTACHMENT_RES) {
            const reply = unpackAttachment(frame.payload, true)
            replies.emit(String(reply.id), reply)
          }
          if (frame.kind === FRAME_KIND.CTRL_RPC_RES) {
            const reply = unwrap(decodeJsonPayload<RpcResponse>(frame.payload))
            replies.emit(reply.id, reply)
          }
        }
      }
    }
  })

  const [initialState] = (await once(stateBus, 'state', {
    signal: AbortSignal.timeout(5000)
  })) as [{ state: string; code?: string }]

  let rpcSeq = 0
  async function call(method: string, params?: unknown): Promise<RpcResponse> {
    if (!e2ee) throw new Error('E2EE channel not ready')
    const id = String(++rpcSeq)
    const waitReply = once(replies, id, { signal: AbortSignal.timeout(3000) })
    if (input.modern) {
      const bytes = unwrap(encodeRelayRpc({ id, method, params }, false, method === 'attachment.upload'))
      ws.send(encodeBinaryRelay(input.targetNodeId, channelId, { kind: 'e2ee.frame', ...e2ee.sealBytes(bytes) }))
      return (await waitReply)[0]
    }
    const frameBytes = unwrap(encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id, method, params }))
    const sealed = e2ee.seal(frameBytes)
    ws.send(
      JSON.stringify({
        type: 'hub.relay',
        toId: input.targetNodeId,
        channelId,
        payload: { kind: 'e2ee.frame', seq: sealed.seq, data: sealed.data }
      })
    )
    return (await waitReply)[0]
  }

  async function waitNextState() {
    const [next] = (await once(stateBus, 'state', {
      signal: AbortSignal.timeout(5000)
    })) as [{ state: string; code?: string }]
    return next
  }

  async function sendHello(capabilities: readonly string[] = offered) {
    const hello = await call(RPC_METHOD.HELLO, {
      compatTag: 'harbor.compat.v1',
      protocolVersion: PROTOCOL_VERSION,
      token: 'e2ee-paired-browser',
      clientKind: 'frontend',
      capabilities
    })
    expect(hello.result).toMatchObject({
      authenticated: true,
      ...(capabilities.includes('chat-attachments') ? { chatAttachments: true } : {}),
      clientKind: 'remote',
      deviceId: clientId
    })
    for (const field of ['socketPath', 'wsUrl', 'frontendIntegrity']) {
      expect(hello.result).not.toHaveProperty(field)
    }
    return hello.result as Record<string, unknown>
  }

  return {
    ws,
    clientId,
    getSasCode: () => sasCode,
    initialState,
    stateEvents,
    waitNextState,
    sendHello,
    call,
    events
  }
}

it('pairs zero-certificate browsers via #pair + 6-digit SAS E2EE, enforces local RPC boundaries, serves encrypted attachments, and revokes with 4003/4004', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-hub-e2ee-'))
  const frontendDistDir = join(harborHome, 'dist')
  const repoPath = join(harborHome, 'work')
  let daemon: HarborDaemonHandle | undefined
  let local: HarborRpcClient | undefined

  async function boot() {
    daemon = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      nodeLoopbackOnly: true,
      lanLoopbackOnly: true,
      frontendDistDir
    })
    local = unwrap(
      await connectRpcClient({
        harborHome,
        socketPath: daemon.metadata.socketPath,
        token: daemon.token,
        autoStart: false
      })
    )
    return local
  }

  try {
    await mkdir(repoPath)
    await mkdir(join(frontendDistDir, 'assets'), { recursive: true })
    await writeFile(join(frontendDistDir, 'index.html'), '<head><script src="/assets/app.js"></script></head>')
    await writeFile(join(frontendDistDir, 'assets', 'app.js'), 'void 0')

    const cli = await boot()
    const changes: ServerEvent[] = []
    cli.onFrame((frame) => {
      if (frame.kind === FRAME_KIND.CTRL_EVENT) {
        changes.push(unwrap(decodeJsonPayload<ServerEvent>(frame.payload)))
      }
    })

    const hubStatus = async () => unwrap(await cli.call<HubStatus>(RPC_METHOD.HUB_STATUS, {}))
    expect(await hubStatus()).toMatchObject({ allowLan: false, devices: [], pending: [], upstreams: [] })

    // Enable zero-certificate LAN Hub over plain HTTP / WS
    const enabled = unwrap(
      await cli.call<HubStatus>(RPC_METHOD.HUB_MANAGE, { action: 'setLan', enabled: true })
    )
    expect(enabled.allowLan).toBe(true)
    // hub.status MUST redact lanSecret & usable invite URLs (M4 credential hygiene)
    expect(enabled.lanSecret).toBeUndefined()
    expect(enabled.lanInviteUrl).toBeUndefined()
    expect(enabled.hasLanSecret).toBe(true)

    const invite0 = unwrap(
      await cli.call<HubStatus & { invite: { url: string } }>(RPC_METHOD.HUB_MANAGE, {
        action: 'createInvite',
        hubId: 'lan',
        kind: 'device'
      })
    )
    expect(invite0.invite.url).toContain('#pair=')
    expect(invite0.invite.url).not.toContain('hs=')

    // Verify Hub never exposes plaintext /api/local-image or /integrity-manifest.json
    const httpOrigin = enabled.lanUrls[0]!
    expect((await fetch(`${httpOrigin}/api/local-image?path=/etc/passwd`)).status).toBe(404)
    expect((await fetch(`${httpOrigin}/integrity-manifest.json`)).status).toBe(404)

    // 1. Unapproved browser sending encrypted RPC before SAS decision MUST be blocked immediately (4003)
    const impatientPhoneKey = generateEd25519KeyPair()
    const parsedInvite1 = unwrap(parsePairUrl(invite0.invite.url))
    const impatient = await openE2eeBrowser({
      hubWsUrl: parsedInvite1.hubWsUrl!,
      targetNodeId: parsedInvite1.nodeId,
      identity: impatientPhoneKey,
      name: 'ImpatientPhone',
      inviteId: parsedInvite1.inviteId,
      oneTimeSecret: parsedInvite1.oneTimeSecret
    })
    expect(impatient.initialState).toMatchObject({
      state: 'pending'
    })
    expect((impatient.initialState as { code?: string }).code).toBeUndefined()
    const impatientClosed = once(impatient.ws, 'close')
    void impatient.call(RPC_METHOD.WORKSPACE_LIST).catch(() => {})
    expect((await impatientClosed)[0]).toBe(4003)
    // Deny the stale pending entry
    const stalePending = (await hubStatus()).pending[0]!
    unwrap(
      await cli.call(RPC_METHOD.HUB_MANAGE, {
        action: 'decidePairing',
        requestId: stalePending.requestId,
        allow: false
      })
    )

    // 2. Pair a single-host phone via #pair + 6-digit SAS verification
    const inviteRes = unwrap(
      await cli.call<HubStatus & { invite: { url: string } }>(RPC_METHOD.HUB_MANAGE, {
        action: 'createInvite',
        hubId: 'lan'
      })
    )
    const parsedInvite2 = unwrap(parsePairUrl(inviteRes.invite.url))
    const phoneKey = generateEd25519KeyPair()
    changes.length = 0

    const phone = await openE2eeBrowser({
      hubWsUrl: parsedInvite2.hubWsUrl!,
      targetNodeId: parsedInvite2.nodeId,
      modern: true,
      identity: phoneKey,
      name: 'Phone',
      inviteId: parsedInvite2.inviteId,
      oneTimeSecret: parsedInvite2.oneTimeSecret
    })
    expect(phone.initialState.state).toBe('pending')
    const pendingReq = (await hubStatus()).pending[0]!
    expect(pendingReq).toMatchObject({
      kind: 'device',
      name: 'Phone',
      code: phone.getSasCode()
    })
    expect(changes).toContainEqual(expect.objectContaining({ kind: 'hub', payload: { type: 'hub.changed' } }))

    const waitAuth = phone.waitNextState()
    unwrap(
      await cli.call(RPC_METHOD.HUB_MANAGE, {
        action: 'decidePairing',
        requestId: pendingReq.requestId,
        allow: true
      })
    )
    expect(await waitAuth).toMatchObject({ state: 'authorized' })
    const helloInfo = await phone.sendHello()
    expect(helloInfo).not.toHaveProperty('frontendIntegrity')
    const deviceId = phone.clientId
    expect((await phone.call(RPC_METHOD.DAEMON_PLUGINS, { action: 'status', businessVersion: 1 })).result)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: 'task' })]))
    for (const action of ['assets', 'install', 'restart', 'rollback']) {
      expect((await phone.call(RPC_METHOD.DAEMON_PLUGINS, { action, id: 'bot' })).error?.code)
        .toBe('INVALID_ARGUMENT')
    }

    // The confirmed browser can manage the host; hook injection remains local-only.
    expect((await phone.call(RPC_METHOD.HUB_STATUS, {})).result).toBeDefined()
    expect((await phone.call(RPC_METHOD.NODE_STATUS, {})).result).toBeDefined()
    expect((await phone.call(RPC_METHOD.DIAGNOSTICS_READ, {})).result).toBeDefined()
    expect((await phone.call(RPC_METHOD.DAEMON_PLUGINS, { action: 'status', businessVersion: 1 })).result)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: 'task' })]))
    for (const action of ['assets', 'install', 'restart', 'rollback']) {
      expect((await phone.call(RPC_METHOD.DAEMON_PLUGINS, { action, id: 'bot' })).error?.code)
        .toBe('INVALID_ARGUMENT')
    }
    expect((await phone.call(RPC_METHOD.AGENT_HOOK, {})).error?.code).toBe('UNAUTHORIZED')

    // 4. Pair a second personal device (tablet), verify node.status works, then revoke and confirm 4003 disconnect!
    const inviteRes3 = unwrap(
      await cli.call<HubStatus & { invite: { url: string } }>(RPC_METHOD.HUB_MANAGE, {
        action: 'createInvite',
        hubId: 'lan'
      })
    )
    const parsedInvite3 = unwrap(parsePairUrl(inviteRes3.invite.url))
    const tabletKey = generateEd25519KeyPair()
    const tablet = await openE2eeBrowser({
      hubWsUrl: parsedInvite3.hubWsUrl!,
      targetNodeId: parsedInvite3.nodeId,
      identity: tabletKey,
      name: 'Tablet',
      inviteId: parsedInvite3.inviteId,
      oneTimeSecret: parsedInvite3.oneTimeSecret
    })
    const tabletReq = (await hubStatus()).pending[0]!
    const tabletWait = tablet.waitNextState()
    unwrap(
      await cli.call(RPC_METHOD.HUB_MANAGE, {
        action: 'decidePairing',
        requestId: tabletReq.requestId,
        allow: true,
        expiresInDays: 7
      })
    )
    await tabletWait
    const tabletHello = await tablet.sendHello([])
    expect(tabletHello).toMatchObject({ capabilities: [] })
    expect(tabletHello).not.toHaveProperty('chatAttachments')
    for (const method of ['daemon.plugins', 'attachment.upload', 'agent.subscribe', 'terminal.attach']) {
      expect((await tablet.call(method, { action: 'status' })).error?.code).toBe('UNAVAILABLE')
    }
    expect((await tablet.call(RPC_METHOD.NODE_STATUS)).error).toBeUndefined()

    const tabletClosed = once(tablet.ws, 'close')
    unwrap(
      await cli.call(RPC_METHOD.HUB_MANAGE, {
        action: 'revokeDevice',
        deviceId: tablet.clientId
      })
    )
    expect((await tabletClosed)[0]).toBe(4003)

    // Revoked tablet public key is immediately rejected by Hub admission on reconnect
    const revokedRetry = new WebSocket(parsedInvite3.hubWsUrl!)
    const [revChRaw] = await once(revokedRetry, 'message')
    const revCh = JSON.parse(String(revChRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    revokedRetry.send(
      JSON.stringify({
        type: 'hub.auth_client',
        clientId: tablet.clientId,
        publicKey: tabletKey.publicKey,
        signature: signHubChallenge('client', revCh.nonce, tablet.clientId, parsedInvite3.nodeId, tabletKey.secretKey),
        targetNodeId: parsedInvite3.nodeId,
        compatTag: 'harbor.compat.v1',
        protocolVersion: 1,
        capabilities: ['e2ee-relay', 'directory-query', 'policy-sync']
      })
    )
    expect((await once(revokedRetry, 'close'))[0]).toBe(4001)

    // 5. Workspace events, Bot creation, memory, and encrypted chunked attachments work over E2EE
    const parent = createTrace()
    const workspace = unwrap(
      await cli.call<WorkspaceInfo>(RPC_METHOD.WORKSPACE_REGISTER, { repoPath }, undefined, { parent })
    )
    expect((await phone.call(RPC_METHOD.WORKSPACE_LIST)).result).toEqual([workspace])
    expect(phone.events).toContainEqual(
      expect.objectContaining({
        kind: 'workspace',
        payload: { type: 'workspace.created', workspace },
        trace: expect.objectContaining({ traceId: parent.traceId })
      })
    )
    const createdBotReply = await phone.call(RPC_METHOD.BOT_CREATE, { name: 'MobileBot', agentKind: 'codex' })
    expect(createdBotReply.error).toBeUndefined()
    const phoneBotId = (createdBotReply.result as { botId: string }).botId
    const sessReply = await phone.call(RPC_METHOD.BOT_CREATE_SESSION, { botId: phoneBotId })
    const sessId = (sessReply.result as { sessionId: string }).sessionId

    const uploaded = await phone.call('attachment.upload', {
      sessionId: sessId,
      id: 'att_1',
      name: 'secret.txt',
      mimeType: 'text/plain',
      offset: 0,
      data: Buffer.from('zero-plaintext-hub').toString('base64'),
      final: true
    })
    expect(uploaded.error).toBeUndefined()
    const attId = (uploaded.result as { id: string }).id
    const readBack = await phone.call('attachment.read', { sessionId: sessId, id: attId, offset: 0 })
    expect(readBack.result).toMatchObject({
      data: Buffer.from('zero-plaintext-hub').toString('base64')
    })

    // 6. Returning paired phone reconnects via Ed25519 signature with ZERO inviteId / ZERO re-pairing!
    phone.ws.close()
    const reconnectedPhone = await openE2eeBrowser({
      hubWsUrl: parsedInvite2.hubWsUrl!,
      targetNodeId: parsedInvite2.nodeId,
      identity: phoneKey,
      name: 'Phone',
      action: 'status'
    })
    expect(reconnectedPhone.initialState).toMatchObject({ state: 'authorized' })
    await reconnectedPhone.sendHello()
    expect((await reconnectedPhone.call(RPC_METHOD.WORKSPACE_LIST)).result).toEqual([workspace])
    const legacyRead = await reconnectedPhone.call('attachment.read', { sessionId: sessId, id: attId, offset: 0 })
    expect(legacyRead.result).toEqual(readBack.result)

    // 7. Turning off LAN Hub closes connected LAN browser with 4004 while retaining device trust across daemon restarts
    const lanStoppedClose = once(reconnectedPhone.ws, 'close')
    unwrap(await cli.call(RPC_METHOD.HUB_MANAGE, { action: 'setLan', enabled: false }))
    expect((await lanStoppedClose)[0]).toBe(4004)

    await cli.close()
    await daemon!.shutdown()

    const restarted = await boot()
    expect(unwrap(await restarted.call<HubStatus>(RPC_METHOD.HUB_STATUS, {}))).toMatchObject({
      allowLan: false,
      pending: [],
      devices: [expect.objectContaining({ deviceId, name: 'Phone' })]
    })
  } finally {
    await local?.close().catch(() => {})
    await daemon?.shutdown().catch(() => {})
    await rm(harborHome, { recursive: true, force: true })
  }
}, 25_000)
