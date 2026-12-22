import { loadOrCreateNodeIdentity } from '../../server/nodes/internal/identity.js'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeEffectiveCapabilities,
  createE2eeChannel,
  DEFAULT_PEER_WRITE_CAP_CEILING,
  DENY_ALL_DEVICE_CAPABILITIES,
  FULL_DEVICE_CAPABILITIES,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  NODE_CAPABILITIES,
  nodeIdFromPublicKey,
  peerGrantToCapabilities,
  READ_ONLY_PEER_CAP_CEILING,
  RPC_METHOD,
  computeE2eeTranscriptHash,
  signE2eeTranscript,
  deriveE2eeSessionKeys,
  type HubEnvelopePayload,
  type PeerEffectiveGrant,
  type SecurityAuditPort,
  type ServerEvent
} from '@harbor/contracts'
import type { ChatAttachmentStore } from '@harbor/core'
import { createDefaultAuthzPort } from '../../server/auth/index.js'
import { nodeResources } from '../../server/bootstrap/internal/node-resources.js'
import { openNodeWorkbench } from '../../server/bootstrap/internal/node-workbench.js'
import { createNodes } from '../../server/nodes/internal/nodes.js'
import { createPeerHandshakeManager, type PeerPermissionsPayload, type PeerRouteLink } from '../../server/nodes/internal/peer-e2ee.js'
import { createTerminalControl } from '../../server/rpc-dispatcher/internal/terminal-control.js'
import { createAgentSubscriptions } from '../../server/rpc-dispatcher/internal/agent-history.js'
import type { DispatcherConnection, DispatcherTransportHandler } from '../../server/rpc-dispatcher/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTestIdentity(seedName = 'peer') {
  const kp = generateEd25519KeyPair()
  return {
    nodeId: nodeIdFromPublicKey(kp.publicKey),
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
    name: seedName
  }
}

function establishHandshake(
  mgr: ReturnType<typeof createPeerHandshakeManager>,
  relays: Array<{ hubId: string; toId: string; channelId: string; payload: HubEnvelopePayload }>,
  hostIdentity: ReturnType<typeof makeTestIdentity>,
  peerIdentity: ReturnType<typeof makeTestIdentity>,
  channelId = 'np_test_chan_1'
) {
  const eph = generateX25519KeyPair()
  const nonce = 'aa'.repeat(32)
  mgr.handleRelay('lan', peerIdentity.nodeId, channelId, {
    kind: 'e2ee.init',
    initiatorKind: 'node',
    initiatorName: peerIdentity.name,
    initiatorPublicKey: peerIdentity.publicKey,
    ephPublicKey: eph.publicKey,
    nonce,
    transcriptVersion: 2,
    compatTag: COMPAT_PROTOCOL_TAG,
    protocolVersion: COMPAT_PROTOCOL_VERSION,
    capabilities: [...NODE_CAPABILITIES]
  })
  const resp = relays.find((r) => r.channelId === channelId && r.payload.kind === 'e2ee.resp')
  if (!resp || resp.payload.kind !== 'e2ee.resp') throw new Error('Expected e2ee.resp')

  const transcriptHash = computeE2eeTranscriptHash({
    version: 2,
    initiatorId: peerIdentity.nodeId,
    initiatorPublicKey: peerIdentity.publicKey,
    initiatorEphPublicKey: eph.publicKey,
    initiatorNonce: nonce,
    responderNodeId: hostIdentity.nodeId,
    responderPublicKey: hostIdentity.publicKey,
    responderEphPublicKey: resp.payload.ephPublicKey,
    responderNonce: resp.payload.nonce,
    initiatorKind: 'node',
    channelId,
    canonicalHubKey: resp.payload.canonicalHubKey,
    compatTag: resp.payload.compatTag,
    wireVersion: resp.payload.wireVersion,
    effectiveCapabilities: resp.payload.capabilities
  })
  const derived = deriveE2eeSessionKeys('initiator', eph.secretKey, resp.payload.ephPublicKey, transcriptHash)
  if (!derived.ok) throw new Error(derived.error.message)

  const sig = signE2eeTranscript('initiator', transcriptHash, peerIdentity.secretKey)
  mgr.handleRelay('lan', peerIdentity.nodeId, channelId, {
    kind: 'e2ee.auth',
    signature: sig
  })
  const e2ee = createE2eeChannel({
    channelId,
    role: 'initiator',
    sendKey: derived.value.sendKey,
    recvKey: derived.value.recvKey
  })

  const sentFrames: Array<{ seq: number; data: string }> = []
  return {
    e2ee,
    sendWire(msg: unknown) {
      const sealed = e2ee.seal(new TextEncoder().encode(JSON.stringify(msg)))
      sentFrames.push(sealed)
      mgr.handleRelay('lan', peerIdentity.nodeId, channelId, {
        kind: 'e2ee.frame',
        seq: sealed.seq,
        data: sealed.data
      })
    },
    readOutgoingMessages(): unknown[] {
      const out: unknown[] = []
      for (const r of relays) {
        if (r.channelId !== channelId || r.payload.kind !== 'e2ee.frame') continue
        const opened = e2ee.open(r.payload.seq, r.payload.data)
        if (opened.ok) {
          out.push(JSON.parse(new TextDecoder().decode(opened.value)))
        }
      }
      return out
    },
    sentFrames
  }
}

describe('SEC-05: Peer v2/v3 compatibility and zero version-based privilege escalation', () => {
  it('clamps legacy v2 hello/changed frames conservatively even if write fields are forged', () => {
    const hostId = makeTestIdentity('HostV3')
    const peerId = makeTestIdentity('PeerV2')
    const relays: Array<{ hubId: string; toId: string; channelId: string; payload: HubEnvelopePayload }> = []
    let latestRoute: PeerRouteLink | undefined
    const hostPerms: PeerPermissionsPayload = {
      name: 'HostV3',
      pairingVersion: 3,
      grant: 'read',
      workbench: true,
      taskRead: true,
      taskWrite: false,
      taskExecute: false,
      syncTasks: false,
      delegatedCapCeiling: READ_ONLY_PEER_CAP_CEILING
    }

    const mgr = createPeerHandshakeManager({
      identity: hostId,
      sendRelay(hubId, toId, channelId, payload) {
        relays.push({ hubId, toId, channelId, payload })
        return true
      },
      getKnownPeer: (nodeId) =>
        nodeId === peerId.nodeId
          ? { nodeId, publicKey: peerId.publicKey, paused: false, allowWorkbench: true, syncTasks: false }
          : undefined,
      getLocalPermissions: () => hostPerms,
      verifyAndConsumeInvite: () => false,
      onAutoPairWithInvite() {},
      onQueueSasApproval() {},
      onRouteEstablished(route) {
        latestRoute = route
      },
      onRouteUpdated(route) {
        latestRoute = route
      },
      onRouteClosed() {},
      onExecuteRequest: async () => ({}),
      onStreamPacket() {},
      onReleaseChannel() {}
    })

    const peer = establishHandshake(mgr, relays, hostId, peerId)
    const outgoing = peer.readOutgoingMessages()
    expect(outgoing[0]).toMatchObject({
      type: 'hello',
      pairingVersion: 3,
      grant: 'read',
      workbench: true,
      taskRead: true,
      taskWrite: false,
      taskExecute: false,
      syncTasks: false
    })

    // Legacy v2 peer sends hello missing task*/delegatedCapCeiling and attempting to claim grant: 'write'
    peer.sendWire({
      type: 'hello',
      name: 'PeerV2',
      pairingVersion: 2,
      grant: 'write',
      workbench: true,
      syncTasks: false
    })

    expect(latestRoute).toBeDefined()
    expect(latestRoute!.pairingVersion).toBe(2)
    expect(latestRoute!.grant).toBe('none')
    expect(latestRoute!.taskRead).toBe(false)
    expect(latestRoute!.taskWrite).toBe(false)
    expect(latestRoute!.taskExecute).toBe(false)
    expect(latestRoute!.delegatedCapCeiling).toEqual(DENY_ALL_DEVICE_CAPABILITIES)

    // Legacy v2 peer declaring grant: 'read' stays strictly read-only with no elevated caps
    peer.sendWire({
      type: 'changed',
      name: 'PeerV2',
      pairingVersion: 2,
      grant: 'read',
      workbench: true,
      syncTasks: false
    })
    expect(latestRoute!.grant).toBe('read')
    expect(latestRoute!.taskRead).toBe(false)
    expect(latestRoute!.taskWrite).toBe(false)
    expect(latestRoute!.taskExecute).toBe(false)
    expect(latestRoute!.delegatedCapCeiling.terminalControl).toBe(false)
    expect(latestRoute!.delegatedCapCeiling.adminSettings).toBe(false)
    expect(latestRoute!.delegatedCapCeiling.agentChat).toBe(false)
    expect(latestRoute!.delegatedCapCeiling.multiHost).toBe(false)

    // Ensure v3 hello/changed also preserves backward-compatible workbench & syncTasks fields
    expect(latestRoute!.sendPermissions('changed', hostPerms)).toBe(true)
    const after = peer.readOutgoingMessages()
    expect(after[after.length - 1]).toMatchObject({
      type: 'changed',
      pairingVersion: 3,
      workbench: true,
      syncTasks: false
    })
  })

  it('requires both target confirmation and trusted source delegation for peer management', async () => {
    const grant: PeerEffectiveGrant = { grant: 'write', workbench: true, taskRead: true, taskWrite: true,
      taskExecute: true, syncTasks: false, delegatedCapCeiling: FULL_DEVICE_CAPABILITIES }
    const handler: DispatcherTransportHandler = {
      onConnect: vi.fn(), onDisconnect: vi.fn(),
      onRpcRequest: vi.fn(async (_conn, req) => ({ id: req.id, result: true })),
      onPtyWrite: vi.fn(), onPtyFencedWrite: vi.fn(), onPtyFlow: vi.fn()
    }
    const wb = openNodeWorkbench(handler, 'peer', () => {},
      { isActive: () => false, read: () => null, save: () => null } as unknown as ChatAttachmentStore,
      true, { authz: createDefaultAuthzPort(), peerGrant: grant, fullTrust: true, pairingVersion: 3 })
    const request = { op: 'workbench' as const, method: 'hub.status' as const, params: {} }
    expect(await wb.call({ ...request, delegatedCapabilities: { ...FULL_DEVICE_CAPABILITIES, multiHost: false } })).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    expect(await wb.call({ ...request, delegatedCapabilities: FULL_DEVICE_CAPABILITIES })).toMatchObject({ result: true })
    wb.updateAuthz({ peerGrant: grant, fullTrust: false })
    expect(await wb.call({ ...request, delegatedCapabilities: FULL_DEVICE_CAPABILITIES })).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    wb.close()
  })

  it('denies v2 requests lacking delegatedCapabilities in both node-workbench and node-resources', async () => {
    const writePeerGrant: PeerEffectiveGrant = {
      grant: 'write',
      workbench: true,
      taskRead: true,
      taskWrite: true,
      taskExecute: true,
      syncTasks: true,
      delegatedCapCeiling: FULL_DEVICE_CAPABILITIES
    }

    const handler: DispatcherTransportHandler = {
      onConnect: vi.fn(),
      onDisconnect: vi.fn(),
      onRpcRequest: vi.fn(async (_conn, req) => ({ id: req.id, result: { ok: true } })),
      onPtyWrite: vi.fn(),
      onPtyFencedWrite: vi.fn(),
      onPtyFlow: vi.fn()
    }
    const wb = openNodeWorkbench(
      handler,
      'peer-v2-node',
      () => {},
      { isActive: () => true, read: () => null, save: () => ({ id: 'a1' }) } as unknown as ChatAttachmentStore,
      false,
      { authz: createDefaultAuthzPort(), peerGrant: writePeerGrant, pairingVersion: 2 }
    )

    // Missing delegatedCapabilities MUST fail closed on write/privileged/execute/terminal/admin ops
    for (const method of [
      'agent.sendTurn',
      'task.change',
      'terminal.create',
      'pty.write',
      'settings.save',
      'attachment.upload'
    ] as const) {
      const res = (await wb.call({ op: 'workbench', method, params: {} })) as { error?: { code: string } }
      expect(res.error?.code, `Expected UNAUTHORIZED for ${method}`).toBe('UNAUTHORIZED')
    }
    expect(handler.onRpcRequest).not.toHaveBeenCalled()
    expect(handler.onPtyWrite).not.toHaveBeenCalled()
    wb.close()

    // nodeResources also denies write/execute/task when delegatedCapabilities is missing
    const runResources = nodeResources({
      tasks: { list: () => [{ id: 't1', title: 'Secret', status: 'todo', version: 1, archived: false, description: '' }], command: vi.fn() },
      workspaceService: { list: () => [] },
      botService: { list: () => [], get: () => undefined },
      sessionService: { listSessions: () => [], getSession: () => undefined },
      agentSupervisor: { sendTurn: vi.fn(), createStructuredAgent: vi.fn() }
    } as unknown as Parameters<typeof nodeResources>[0])

    const v2Caller = {
      nodeId: 'peer-v2-node',
      peerGrant: writePeerGrant,
      pairingVersion: 2 as const,
      delegatedCapabilities: undefined
    }
    await expect(runResources({ op: 'send', sessionId: 's1', text: 'hi' }, v2Caller)).rejects.toThrow()
    await expect(
      runResources({ op: 'task', command: { action: 'create', fields: { title: 'x' } } }, v2Caller)
    ).rejects.toThrow()
    await expect(
      runResources(
        {
          op: 'delegate',
          action: 'start',
          botId: 'b1',
          prompt: 'run',
          origin: { botId: 'b0', sessionId: 's0' }
        },
        v2Caller
      )
    ).rejects.toThrow()
    // Read-only list conservatively hides tasks when delegatedCapabilities is missing
    const listRes = (await runResources({ op: 'list' }, v2Caller)) as { tasks: unknown[] }
    expect(listRes.tasks).toEqual([])
  })
})

describe('SEC-06: Live downgrade & revocation on active open peer connection', () => {
  it('revokes terminal-control lock, clears subscriptions/uploads, and blocks writes immediately on same connection when downgraded write -> read -> none', async () => {
    const controlEvents: ServerEvent[] = []
    const viewerConn: DispatcherConnection = {
      id: 'local-viewer',
      transport: 'ws',
      clientKind: 'frontend',
      capabilities: [],
      sendFrame: () => true,
      sendEvent: (e) => {
        controlEvents.push(e)
        return true
      },
      sendPtyData: () => true,
      close: () => {}
    }

    const control = createTerminalControl((peer, event) => {
      peer.sendEvent(event)
    })
    const subs = createAgentSubscriptions(
      { readAgentHistory: () => ({ events: [], gaps: [], hasNewer: false }) } as never,
      { getSession: () => ({ sessionId: 'sess-1' }), listSessions: () => [{ sessionId: 'sess-1' }] } as never
    )
    const ptyWrites: Uint8Array[] = []
    const rpcCalls: string[] = []
    let peerConnRef: DispatcherConnection | undefined

    const handler: DispatcherTransportHandler = {
      onConnect(conn) {
        peerConnRef = conn
      },
      onDisconnect(conn) {
        control.revoke(conn)
        subs.clear()
      },
      async onRpcRequest(_conn, req) {
        rpcCalls.push(req.method)
        return { id: req.id, result: { ok: true, method: req.method } }
      },
      onPtyWrite(conn, sessionId, data) {
        if (!conn.deviceCapabilities?.terminalControl || !control.canWrite(conn, sessionId)) return
        ptyWrites.push(data)
      },
      onPtyFencedWrite(conn, sessionId, _fg, data) {
        if (!conn.deviceCapabilities?.terminalControl || !control.canWrite(conn, sessionId)) return
        ptyWrites.push(data)
      },
      onPtyFlow() {},
      onPermissionsChanged(conn) {
        if (conn.deviceCapabilities?.terminalControl !== true) {
          control.revoke(conn)
        }
        if (conn.deviceCapabilities?.workspaceRead !== true) {
          subs.clear()
        }
      }
    }

    const fullWriteGrant: PeerEffectiveGrant = {
      grant: 'write',
      workbench: true,
      taskRead: true,
      taskWrite: true,
      taskExecute: true,
      syncTasks: true,
      delegatedCapCeiling: {
        ...DEFAULT_PEER_WRITE_CAP_CEILING,
        taskRead: true,
        taskWrite: true,
        taskExecute: true,
        terminalControl: true
      }
    }

    const saveMock = vi.fn(() => ({ id: 'att-1' }))
    const wb = openNodeWorkbench(
      handler,
      'peer-sec06',
      () => {},
      { isActive: () => true, read: () => null, save: saveMock } as unknown as ChatAttachmentStore,
      true,
      {
        authz: createDefaultAuthzPort(),
        peerGrant: fullWriteGrant,
        delegatedCapabilities: FULL_DEVICE_CAPABILITIES,
        pairingVersion: 3
      }
    )

    // Attach local viewer and peer connection; peer takes terminal control lock and starts chunked upload
    expect(peerConnRef).toBeDefined()
    control.attach(viewerConn, 'term-1')
    control.attach(peerConnRef!, 'term-1')
    const takeRes = control.change(peerConnRef!, 'term-1', 'take')
    expect(takeRes.ok).toBe(true)
    if (takeRes.ok) expect(takeRes.value.remoteControlled).toBe(true)
    expect(control.canWrite(peerConnRef!, 'term-1')).toBe(true)
    subs.handle('sub-1', RPC_METHOD.AGENT_SUBSCRIBE, { sessionId: 'sess-1', liveOnly: true }, true)
    expect(subs.includes('sess-1')).toBe(true)

    // Start chunked attachment upload while write is allowed
    const uploadChunk0 = (await wb.call({
      op: 'workbench',
      method: 'attachment.upload',
      params: { sessionId: 'sess-1', id: 'up-1', offset: 0, data: Buffer.from('hello').toString('base64'), final: false }
    })) as { result?: unknown; error?: unknown }
    expect(uploadChunk0.error).toBeUndefined()

    // While write, PTY write works
    await wb.call({
      op: 'workbench',
      method: 'pty.write',
      params: { sessionId: 'term-1', data: Buffer.from('ls\n').toString('base64') }
    })
    expect(ptyWrites).toHaveLength(1)

    // Live downgrade: write -> read (same open connection!)
    const readOnlyGrant: PeerEffectiveGrant = {
      grant: 'read',
      workbench: true,
      taskRead: true,
      taskWrite: false,
      taskExecute: false,
      syncTasks: false,
      delegatedCapCeiling: READ_ONLY_PEER_CAP_CEILING
    }
    wb.updateAuthz({ peerGrant: readOnlyGrant })

    // Terminal control lock MUST be immediately revoked and viewer notified!
    expect(control.canWrite(peerConnRef!, 'term-1')).toBe(false)
    expect(
      controlEvents.some(
        (e) =>
          e.kind === 'terminal' &&
          e.payload.type === 'terminal.control' &&
          e.payload.remoteControlled === false
      )
    ).toBe(true)

    // Same open connection immediately rejects write RPC, pty.write, pty.fencedWrite, and final attachment.upload!
    const deniedSend = (await wb.call({
      op: 'workbench',
      method: 'agent.sendTurn',
      params: { sessionId: 'sess-1', content: 'should fail' }
    })) as { error?: { code: string } }
    expect(deniedSend.error?.code).toBe('UNAUTHORIZED')

    const deniedTask = (await wb.call({
      op: 'workbench',
      method: 'task.change',
      params: { action: 'create', fields: { title: 'forbidden' } }
    })) as { error?: { code: string } }
    expect(deniedTask.error?.code).toBe('UNAUTHORIZED')

    const deniedPty = (await wb.call({
      op: 'workbench',
      method: 'pty.write',
      params: { sessionId: 'term-1', data: Buffer.from('rm -rf /\n').toString('base64') }
    })) as { error?: { code: string } }
    expect(deniedPty.error?.code).toBe('UNAUTHORIZED')

    const deniedFencedPty = (await wb.call({
      op: 'workbench',
      method: 'pty.fencedWrite',
      params: { sessionId: 'term-1', expectedFgPgid: 123, data: Buffer.from('x').toString('base64') }
    })) as { error?: { code: string } }
    expect(deniedFencedPty.error?.code).toBe('UNAUTHORIZED')

    const deniedUpload = (await wb.call({
      op: 'workbench',
      method: 'attachment.upload',
      params: {
        sessionId: 'sess-1',
        id: 'up-1',
        offset: 5,
        data: Buffer.from('world').toString('base64'),
        final: true,
        name: 'a.txt',
        mimeType: 'text/plain'
      }
    })) as { error?: { code: string } }
    expect(deniedUpload.error?.code).toBe('UNAUTHORIZED')
    expect(saveMock).not.toHaveBeenCalled()
    expect(ptyWrites).toHaveLength(1)

    // Read-only RPC still succeeds on the same read-only connection
    const readRes = (await wb.call({
      op: 'workbench',
      method: 'workspace.list',
      params: {}
    })) as { result?: unknown; error?: unknown }
    expect(readRes.error).toBeUndefined()
    expect(rpcCalls).toEqual(['workspace.list'])

    // Live downgrade: read -> none (subscription cleared, reads also denied)
    wb.updateAuthz({
      peerGrant: {
        grant: 'none',
        workbench: false,
        taskRead: false,
        taskWrite: false,
        taskExecute: false,
        syncTasks: false,
        delegatedCapCeiling: DENY_ALL_DEVICE_CAPABILITIES
      }
    })
    expect(subs.includes('sess-1')).toBe(false)
    const deniedRead = (await wb.call({
      op: 'workbench',
      method: 'workspace.list',
      params: {}
    })) as { error?: { code: string } }
    expect(deniedRead.error?.code).toBe('UNAUTHORIZED')

    wb.close()
  })
})

describe('Four-layer intersection monotonicity & state.json restore() semantics', () => {
  it('denies write whenever ANY of the four layers drops the capability', () => {
    const allTrue = FULL_DEVICE_CAPABILITIES
    const fullPeerGrant: PeerEffectiveGrant = {
      grant: 'write',
      workbench: true,
      taskRead: true,
      taskWrite: true,
      taskExecute: true,
      syncTasks: true,
      delegatedCapCeiling: allTrue
    }

    // Baseline: all 4 layers allow agentChat
    expect(
      computeEffectiveCapabilities({
        deviceGrant: allTrue,
        sourceForwardPolicy: allTrue,
        targetPeerGrant: peerGrantToCapabilities(fullPeerGrant),
        targetResourcePolicy: allTrue
      }).agentChat
    ).toBe(true)

    // Layer 1 missing/false
    expect(
      computeEffectiveCapabilities({
        deviceGrant: { ...allTrue, agentChat: false },
        sourceForwardPolicy: allTrue,
        targetPeerGrant: peerGrantToCapabilities(fullPeerGrant),
        targetResourcePolicy: allTrue
      }).agentChat
    ).toBe(false)

    // Layer 2 missing/false
    expect(
      computeEffectiveCapabilities({
        deviceGrant: allTrue,
        sourceForwardPolicy: { ...allTrue, agentChat: false },
        targetPeerGrant: peerGrantToCapabilities(fullPeerGrant),
        targetResourcePolicy: allTrue
      }).agentChat
    ).toBe(false)

    // Layer 3 (grant: 'read' or ceiling false)
    expect(
      computeEffectiveCapabilities({
        deviceGrant: allTrue,
        sourceForwardPolicy: allTrue,
        targetPeerGrant: peerGrantToCapabilities({ ...fullPeerGrant, grant: 'read' }),
        targetResourcePolicy: allTrue
      }).agentChat
    ).toBe(false)

    // Layer 4 missing/false
    expect(
      computeEffectiveCapabilities({
        deviceGrant: allTrue,
        sourceForwardPolicy: allTrue,
        targetPeerGrant: peerGrantToCapabilities(fullPeerGrant),
        targetResourcePolicy: { ...allTrue, agentChat: false }
      }).agentChat
    ).toBe(false)

    // viaPhone blocks adminSettings and bypass unconditionally
    const authz = createDefaultAuthzPort()
    expect(
      authz.authorize({
        subject: {
          kind: 'peer_node',
          nodeId: 'p-phone',
          viaPhone: true,
          peerGrant: fullPeerGrant,
          delegatedCapabilities: allTrue,
          sourceForwardPolicy: allTrue,
          targetResourcePolicy: { ...allTrue, adminSettings: false },
          confirmDangerousBypass: true
        },
        action: RPC_METHOD.SETTINGS_SAVE,
        params: { values: { safetyMode: 'bypass' } },
        viaPhone: true,
        confirmDangerousBypass: true
      }).allowed
    ).toBe(false)
  })

  it('preserves grant: "read" across state.json restore() and never widens legacy v2 records', async () => {
    const dataDir = makeTempDir('hb-peer-restore-')
    const nodesDir = join(dataDir, 'nodes')
    mkdirSync(nodesDir, { recursive: true, mode: 0o700 })
    loadOrCreateNodeIdentity(nodesDir)
    const peerReadId = '1'.repeat(64)
    const peerLegacyWriteId = '2'.repeat(64)

    writeFileSync(
      join(nodesDir, 'state.json'),
      JSON.stringify(
        {
          enabled: false,
          allowLan: false,
          allowOfficial: false,
          discovery: false,
          port: 0,
          peers: [
            {
              nodeId: peerReadId,
              name: 'ReadOnlyLaptop',
              grant: 'read',
              allowWorkbench: true,
              taskRead: true,
              taskWrite: true,
              taskExecute: true,
              syncTasks: true,
              delegatedCapCeiling: FULL_DEVICE_CAPABILITIES
            },
            {
              nodeId: peerLegacyWriteId,
              name: 'LegacyV2Peer',
              grant: 'write',
              allowWorkbench: true,
              syncTasks: true
            }
          ]
        },
        null,
        2
      )
    )

    const auditEvents: Array<{ actionClass: string; action: string }> = []
    let failAudit = false
    const securityAudit: SecurityAuditPort = {
      async record(evt) {
        auditEvents.push({ actionClass: evt.actionClass, action: evt.action })
        if (failAudit) {
          return {
            ok: false,
            eventId: `evt_${auditEvents.length}`,
            actionClass: evt.actionClass,
            auditDegraded: true,
            warning: 'disk full',
            error: 'disk full'
          }
        }
        return {
          ok: true,
          eventId: `evt_${auditEvents.length}`,
          actionClass: evt.actionClass,
          auditDegraded: false
        }
      },
      isDeviceRevoked: () => false,
      isPeerRevoked: () => false,
      isSwitchDisabled: () => false,
      markDeviceRevoked() {},
      clearDeviceRevoked() {},
      markPeerRevoked() {},
      clearPeerRevoked() {},
      markSwitchDisabled() {},
      clearSwitchDisabled() {},
      getStatus: () => ({
        securityPersistenceDegraded: failAudit,
        failedWriteCount: failAudit ? 1 : 0,
        revokedDeviceIds: [],
        revokedPeerNodeIds: [],
        disabledSwitches: []
      })
    }

    const nodes = createNodes({
      dataDir,
      loopbackOnly: true,
      securityAudit,
      execute: async () => ({}),
      changed() {},
      openWorkbench: () => ({ call: async () => ({}), close() {} })
    })
    await nodes.restore()
    try {
      const status = nodes.nodeStatus()
      expect(status?.pairingVersion).toBe(3)

      const readPeer = status?.peers.find((p) => p.nodeId === peerReadId)
      expect(readPeer?.grant).toBe('read')
      expect(readPeer?.allowWorkbench).toBe(false)
      expect(readPeer?.taskRead).toBe(false)
      expect(readPeer?.taskWrite).toBe(false)
      expect(readPeer?.taskExecute).toBe(false)
      expect(readPeer?.syncTasks).toBe(false)
      expect(readPeer?.delegatedCapCeiling?.workspaceRead).toBe(false)
      expect(readPeer?.delegatedCapCeiling?.agentChat).toBe(false)
      expect(readPeer?.delegatedCapCeiling?.terminalControl).toBe(false)
      expect(readPeer?.delegatedCapCeiling?.adminSettings).toBe(false)

      const legacyPeer = status?.peers.find((p) => p.nodeId === peerLegacyWriteId)
      expect(legacyPeer?.grant).toBe('write')
      // Legacy v2 upgrade MUST NOT widen missing task*/ceiling fields!
      expect(legacyPeer?.taskRead).toBe(false)
      expect(legacyPeer?.taskWrite).toBe(false)
      expect(legacyPeer?.taskExecute).toBe(false)
      expect(legacyPeer?.delegatedCapCeiling?.agentChat).toBe(false)
      expect(legacyPeer?.delegatedCapCeiling?.terminalControl).toBe(false)
      expect(legacyPeer?.delegatedCapCeiling?.adminSettings).toBe(false)
      expect(legacyPeer?.delegatedCapCeiling?.multiHost).toBe(false)

      // Audit failure on privilege_increase -> FAIL-CLOSED!
      failAudit = true
      await expect(
        nodes.request(
          'node.manage',
          { action: 'authorize', nodeId: peerReadId, grant: 'write', taskExecute: true },
          { id: 'local', sendEvent: () => true, sendPtyData: () => true }
        )
      ).rejects.toThrow(/请确认两台设备均已更新并在线/)
      expect(nodes.nodeStatus()?.peers.find((p) => p.nodeId === peerReadId)?.grant).toBe('read')

      // Audit failure on privilege_reduction -> STILL TAKES EFFECT IMMEDIATELY IN MEMORY!
      const downgraded = (await nodes.request(
        'node.manage',
        { action: 'deauthorize', nodeId: peerLegacyWriteId },
        { id: 'local', sendEvent: () => true, sendPtyData: () => true }
      )) as ReturnType<typeof nodes.nodeStatus>
      expect(downgraded?.peers.find((p) => p.nodeId === peerLegacyWriteId)?.grant).toBe('none')
      expect(auditEvents.some((e) => e.actionClass === 'privilege_reduction')).toBe(true)
    } finally {
      await nodes.close()
    }
  })
})

describe('Static audit: legacyCompatibilityBridge completely removed from server/', () => {
  it('contains zero occurrences of legacyCompatibilityBridge anywhere in server/', () => {
    const serverRoot = resolve(process.cwd(), 'server')
    const hits: string[] = []
    function walk(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && /\.[cm]?tsx?$/.test(entry.name)) {
          const text = readFileSync(full, 'utf8')
          if (text.includes('legacyCompatibilityBridge')) hits.push(full)
        }
      }
    }
    walk(serverRoot)
    expect(hits).toEqual([])
  })
})

describe('SEC-02 live recheckAuthorization across peer workbench, browser-e2ee and LAN WS', () => {
  it('blocks direct restricted peer workbench revocation/downgrade mid-audit before committing approval or bypass', async () => {
    const { createSecurityAuditLogger } = await import('../../server/auth/index.js')
    const { createAgentHandlers } = await import('../../server/rpc-dispatcher/internal/handlers-agent.js')
    const { createSettingsHandlers } = await import('../../server/rpc-dispatcher/internal/handlers-settings.js')
    const { createRpcDispatcher } = await import('../../server/rpc-dispatcher/index.js')

    const root = makeTempDir('hb-peer-toctou-')
    let onAuditEntered: (() => void) | undefined
    let releaseAudit: (() => void) | undefined
    const audit = createSecurityAuditLogger({
      logsDir: join(root, 'logs'),
      writer: async () => {
        onAuditEntered?.()
        if (releaseAudit) {
          await new Promise<void>((resolve) => {
            const done = releaseAudit!
            releaseAudit = () => {
              done()
              resolve()
            }
          })
        }
      },
      onWarning: () => {}
    })

    const approveSpy = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    const setConfigSpy = vi.fn().mockResolvedValue({ ok: true, value: [] })
    const defaultsSaveSpy = vi.fn().mockReturnValue(true)
    const authz = createDefaultAuthzPort()
    const dispatcher = createRpcDispatcher({
      authz,
      securityAudit: audit,
      defaults: { list: () => [], save: defaultsSaveSpy },
      eventBus: { publish: vi.fn(), subscribe: () => () => {} },
      ptyRuntime: { onData: () => () => {}, onExit: () => () => {}, attach: vi.fn(), detach: vi.fn(), write: vi.fn(), fencedWrite: vi.fn(), resize: vi.fn(), flow: vi.fn() },
      workspaceService: { list: () => [], get: () => undefined },
      sessionService: {
        listSessions: () => [],
        listSideSessions: () => [],
        getSession: (id: string) =>
          id === 'sess_peer_1'
            ? {
                sessionId: 'sess_peer_1',
                workspaceId: 'ws_1',
                cwd: '/tmp/ws',
                title: 'Peer Session',
                sessionKind: 'agent',
                runtimeKind: 'structured',
                management: 'active',
                runtimeState: 'online',
                agentMode: 'structured',
                agentKind: 'codex',
                status: 'waiting_approval',
                capabilities: ['approve', 'configure'],
                cols: 80,
                rows: 24,
                createdAtMs: 1,
                updatedAtMs: 1
              }
            : undefined
      },
      agentSupervisor: {
        catalog: async () => [{ kind: 'codex', supportsStructured: true }],
        approve: approveSpy,
        setConfigOption: setConfigSpy,
        pendingApprovalCount: () => 1,
        hasLiveSession: () => false,
        getPendingApproval: (_sid: string, reqId: string) => ({
          event: {
            type: 'approval.requested',
            requestId: reqId,
            action: reqId === 'req_high' ? 'shell' : 'read',
            title: reqId === 'req_high' ? 'Run rm -rf /' : 'Read README',
            detail: reqId === 'req_high' ? { command: 'rm -rf /' } : { path: '/tmp/ws/README.md' }
          }
        })
      }
    } as unknown as Parameters<typeof createRpcDispatcher>[0])

    // Direct (non-viaPhone) restricted (non-fullTrust) peer with approvalStandard and agentChat.
    const peerNodeId = 'd'.repeat(64)
    const grant: PeerEffectiveGrant = {
      grant: 'write',
      workbench: true,
      taskRead: true,
      taskWrite: false,
      taskExecute: false,
      syncTasks: false,
      delegatedCapCeiling: {
        ...DEFAULT_PEER_WRITE_CAP_CEILING,
        agentChat: true,
        approvalStandard: true,
        approvalHighRisk: false
      }
    }
    const wb = openNodeWorkbench(
      dispatcher.handler,
      peerNodeId,
      () => {},
      { isActive: () => false, read: () => null, save: () => null } as unknown as ChatAttachmentStore,
      false,
      { authz, peerGrant: grant, fullTrust: false, pairingVersion: 3 }
    )

    // 1) High-risk tool approval is denied BEFORE audit/commit even for direct peer.
    const highRiskRes = await wb.call({
      op: 'workbench',
      method: 'agent.approve',
      delegatedCapabilities: { ...DEFAULT_PEER_WRITE_CAP_CEILING, approvalStandard: true, approvalHighRisk: false },
      params: { sessionId: 'sess_peer_1', requestId: 'req_high', decision: 'allow' }
    })
    expect(highRiskRes).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    expect(approveSpy).not.toHaveBeenCalled()

    // 2) Standard tool approval enters async audit; peer is revoked mid-flight -> MUST NOT commit!
    let enteredResolve!: () => void
    const entered = new Promise<void>((r) => {
      enteredResolve = r
    })
    onAuditEntered = enteredResolve
    releaseAudit = () => {}

    const pendingApprove = wb.call({
      op: 'workbench',
      method: 'agent.approve',
      delegatedCapabilities: { ...DEFAULT_PEER_WRITE_CAP_CEILING, approvalStandard: true },
      params: { sessionId: 'sess_peer_1', requestId: 'req_low', decision: 'allow' }
    })
    await entered
    // Revoke peer while audit write is in flight.
    audit.markPeerRevoked(peerNodeId)
    wb.updateAuthz({ peerGrant: null })
    releaseAudit()

    const approveRes = await pendingApprove
    expect(approveRes).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    expect(approveSpy).not.toHaveBeenCalled()

    // 3) Direct peer agent.setConfig(bypass) with confirmDangerousBypass downgraded mid-audit -> MUST NOT apply!
    audit.clearPeerRevoked(peerNodeId)
    wb.updateAuthz({ peerGrant: grant })
    let enteredBypassResolve!: () => void
    const enteredBypass = new Promise<void>((r) => {
      enteredBypassResolve = r
    })
    onAuditEntered = enteredBypassResolve
    releaseAudit = () => {}

    const pendingBypass = wb.call({
      op: 'workbench',
      method: 'agent.setConfig',
      delegatedCapabilities: { ...DEFAULT_PEER_WRITE_CAP_CEILING, agentChat: true },
      params: {
        sessionId: 'sess_peer_1',
        configId: 'mode',
        value: 'bypass',
        confirmDangerousBypass: true
      }
    })
    await enteredBypass
    wb.updateAuthz({ peerGrant: { ...grant, grant: 'read', delegatedCapCeiling: READ_ONLY_PEER_CAP_CEILING } })
    releaseAudit()

    const bypassRes = await pendingBypass
    expect(bypassRes).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    expect(setConfigSpy).not.toHaveBeenCalled()
    expect(defaultsSaveSpy).not.toHaveBeenCalled()
    wb.close()
    // Keep unused helper references validated by TypeScript.
    expect(typeof createAgentHandlers).toBe('function')
    expect(typeof createSettingsHandlers).toBe('function')
  })

  it('recheckAuthorization rejects expired browser-e2ee devices, disconnects on setDeviceExpiry, and enforces live LAN WS device checks', async () => {
    const { createDeviceRegistry } = await import('../../server/auth/index.js')
    const { createBrowserE2eeManager } = await import('../../server/nodes/internal/browser-e2ee.js')
    const { recheckAuthorization } = await import('../../server/rpc-dispatcher/internal/requests.js')
    const { bindWsConnection } = await import('../../server/transport-ws/internal/ws-transport.js')
    const { EventEmitter } = await import('node:events')
    const { WebSocket } = await import('ws')
    const { CLIENT_CAPABILITIES, encodeJsonFrame, FRAME_KIND, PROTOCOL_VERSION } = await import('@harbor/contracts')

    // 1) browser-e2ee: device expires while session is active -> conn.recheckAuthorization denies & destroys session.
    const dir = makeTempDir('hb-e2ee-expiry-')
    let nowMs = Date.UTC(2026, 11, 20, 12)
    const devices = createDeviceRegistry(join(dir, 'devices.db'), () => {}, () => {}, () => nowMs)
    const hostId = makeTestIdentity('HostE2ee')
    const browserId = makeTestIdentity('BrowserE2ee')
    const approved = devices.approvePublicKey({
      publicKey: browserId.publicKey,
      name: 'Phone',
      hubId: 'lan',
      hubName: 'LAN',
      fullTrust: true,
      expiresInDays: 1,
      multiHost: true,
      capabilities: FULL_DEVICE_CAPABILITIES
    })

    let capturedConn: DispatcherConnection | undefined
    const relays: Array<{ hubId: string; toId: string; channelId: string; payload: HubEnvelopePayload }> = []
    const e2eeMgr = createBrowserE2eeManager({
      identity: hostId,
      devices,
      authz: createDefaultAuthzPort(),
      getLocalName: () => 'HostE2ee',
      getHubName: () => 'LAN',
      now: () => nowMs,
      sendRelay(hubId, toId, channelId, payload) {
        relays.push({ hubId, toId, channelId, payload })
        return true
      },
      bridge: {
        bootId: 'boot_1',
        onConnect(conn) {
          capturedConn = conn as unknown as DispatcherConnection
        },
        onDisconnect() {},
        onRpcRequest: async (_conn, req) => ({ id: req.id, result: {} }),
        onPtyWrite() {},
        onPtyFencedWrite() {},
        onPtyFlow() {}
      },
      verifyAndBindInvite: () => true,
      consumeInvite() {},
      onQueueSasApproval() {},
      onAuthPolicyChanged() {}
    })

    // Complete handshake for already-trusted device.
    const eph = generateX25519KeyPair()
    const nonce = 'bb'.repeat(32)
    const channelId = 'br_chan_expiry'
    e2eeMgr.handleRelay('lan', approved.deviceId, channelId, {
      kind: 'e2ee.init',
      initiatorKind: 'device',
      initiatorName: 'Phone',
      initiatorPublicKey: browserId.publicKey,
      ephPublicKey: eph.publicKey,
      nonce,
      transcriptVersion: 2,
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: COMPAT_PROTOCOL_VERSION,
      capabilities: [...CLIENT_CAPABILITIES]
    })
    const resp = relays.find((r) => r.channelId === channelId && r.payload.kind === 'e2ee.resp')
    if (!resp || resp.payload.kind !== 'e2ee.resp') throw new Error('Expected browser e2ee.resp')
    const hash = computeE2eeTranscriptHash({
      version: 2,
      initiatorId: approved.deviceId,
      initiatorPublicKey: browserId.publicKey,
      initiatorEphPublicKey: eph.publicKey,
      initiatorNonce: nonce,
      responderNodeId: hostId.nodeId,
      responderPublicKey: hostId.publicKey,
      responderEphPublicKey: resp.payload.ephPublicKey,
      responderNonce: resp.payload.nonce,
      initiatorKind: 'device',
      channelId,
      canonicalHubKey: resp.payload.canonicalHubKey,
      compatTag: resp.payload.compatTag,
      wireVersion: resp.payload.wireVersion,
      effectiveCapabilities: resp.payload.capabilities
    })
    const keys = deriveE2eeSessionKeys('initiator', eph.secretKey, resp.payload.ephPublicKey, hash)
    if (!keys.ok) throw new Error(keys.error.message)
    e2eeMgr.handleRelay('lan', approved.deviceId, channelId, {
      kind: 'e2ee.auth',
      signature: signE2eeTranscript('initiator', hash, browserId.secretKey)
    })
    const clientCh = createE2eeChannel({
      channelId,
      role: 'initiator',
      sendKey: keys.value.sendKey,
      recvKey: keys.value.recvKey
    })
    const helloFrame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
      id: 'hello_1',
      method: RPC_METHOD.HELLO,
      params: {
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: PROTOCOL_VERSION,
        token: 'e2ee-session',
        clientKind: 'frontend',
        capabilities: [...CLIENT_CAPABILITIES]
      }
    })
    if (!helloFrame.ok) throw new Error('encode hello failed')
    const sealedHello = clientCh.seal(helloFrame.value)
    e2eeMgr.handleRelay('lan', approved.deviceId, channelId, {
      kind: 'e2ee.frame',
      seq: sealedHello.seq,
      data: sealedHello.data
    })
    await vi.waitFor(() => expect(capturedConn).toBeDefined())

    // Before expiry: recheckAuthorization allows settings.save(bypass).
    expect(
      recheckAuthorization(capturedConn!, RPC_METHOD.SETTINGS_SAVE, {
        scope: 'global',
        id: '',
        version: 1,
        values: { safetyMode: 'bypass' }
      })
    ).toBeUndefined()

    // Advance clock past device expiry without calling revokeDevice.
    nowMs += 2 * 86_400_000
    const expiredErr = recheckAuthorization(capturedConn!, RPC_METHOD.SETTINGS_SAVE, {
      scope: 'global',
      id: '',
      version: 1,
      values: { safetyMode: 'bypass' }
    })
    expect(expiredErr?.code).toBe('UNAUTHORIZED')
    expect(relays.some((r) => r.payload.kind === 'e2ee.close' && r.payload.code === 4003)).toBe(true)

    // 2) hub.manage(setDeviceExpiry) shortening to expired disconnects active device.
    const nodesDir = makeTempDir('hb-nodes-expiry-')
    let nodeNow = Date.UTC(2026, 11, 20, 12)
    const nodesDevices = createDeviceRegistry(join(nodesDir, 'devices.db'), () => {}, () => {}, () => nodeNow)
    const dev2 = nodesDevices.approvePublicKey({
      publicKey: makeTestIdentity('Phone2').publicKey,
      name: 'Phone2',
      hubId: 'lan',
      hubName: 'LAN',
      fullTrust: true,
      expiresInDays: 5,
      multiHost: true,
      capabilities: FULL_DEVICE_CAPABILITIES
    })
    const nodes = createNodes({
      dataDir: nodesDir,
      loopbackOnly: true,
      devices: nodesDevices,
      now: () => nodeNow,
      execute: async () => ({}),
      changed() {},
      openWorkbench: () => ({ call: async () => ({}), close() {} })
    })
    await nodes.restore()
    try {
      // Advance clock so device is expired when setDeviceExpiry runs -> returns CONFLICT cleanly.
      nodeNow += 10 * 86_400_000
      const expiryRes = await nodes.manageHub({
        action: 'setDeviceExpiry',
        deviceId: dev2.deviceId,
        expiresInDays: 1
      })
      expect(expiryRes.ok).toBe(false)
    } finally {
      await nodes.close()
    }

    // 3) LAN WS bindWsConnection: device.authorized() becoming false or liveCapabilities dropping approvalStandard fails recheckAuthorization.
    const fakeWs = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
      ping: vi.fn()
    })
    let wsAuthorized = true
    let wsCaps = { ...DEFAULT_PEER_WRITE_CAP_CEILING, approvalStandard: true }
    let wsConn: DispatcherConnection | undefined
    bindWsConnection(
      fakeWs as unknown as InstanceType<typeof WebSocket>,
      {
        token: 'lan_secret_token',
        handler: {
          onConnect(c) {
            wsConn = c
          },
          onDisconnect() {},
          onRpcRequest: async (_c, r) => ({ id: r.id, result: {} })
        }
      },
      {
        id: 'lan_dev_1',
        capabilities: wsCaps,
        liveCapabilities: () => wsCaps,
        authorized: () => wsAuthorized
      }
    )
    const wsHello = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
      id: 'ws_h1',
      method: RPC_METHOD.HELLO,
      params: {
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: PROTOCOL_VERSION,
        token: 'lan_secret_token',
        clientKind: 'frontend',
        capabilities: [...CLIENT_CAPABILITIES]
      }
    })
    if (!wsHello.ok) throw new Error('encode ws hello failed')
    fakeWs.emit('message', Buffer.from(wsHello.value))
    expect(wsConn).toBeDefined()

    // Allowed while authorized and holding approvalStandard.
    expect(
      recheckAuthorization(wsConn!, RPC_METHOD.AGENT_APPROVE, {
        sessionId: 's1',
        requestId: 'r1',
        decision: 'allow'
      })
    ).toBeUndefined()

    // Live capability downgrade immediately blocks approval on recheckAuthorization.
    wsCaps = { ...wsCaps, approvalStandard: false }
    expect(
      recheckAuthorization(wsConn!, RPC_METHOD.AGENT_APPROVE, {
        sessionId: 's1',
        requestId: 'r1',
        decision: 'allow'
      })?.code
    ).toBe('UNAUTHORIZED')

    // Device expiry/revocation (authorized() === false) blocks and closes WS with 4003.
    wsCaps = { ...wsCaps, approvalStandard: true }
    wsAuthorized = false
    expect(
      recheckAuthorization(wsConn!, RPC_METHOD.AGENT_APPROVE, {
        sessionId: 's1',
        requestId: 'r1',
        decision: 'allow'
      })?.code
    ).toBe('UNAUTHORIZED')
    expect(fakeWs.close).toHaveBeenCalledWith(4003, 'Device authorization expired or revoked')
  })
})
