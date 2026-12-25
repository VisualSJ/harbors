import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeE2eeTranscriptHash,
  createE2eeChannel,
  deriveE2eeSessionKeys,
  encodeJsonFrame,
  FRAME_KIND,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  NODE_CAPABILITIES,
  nodeIdFromPublicKey,
  PROTOCOL_VERSION,
  RPC_METHOD,
  signE2eeTranscript,
  type HubEnvelopePayload,
  type SecurityAuditPort,
  type ServerEvent
} from '@harbor/contracts'
import type { ChatAttachmentStore } from '@harbor/core'
import {
  createDefaultAuthzPort,
  createDeviceRegistry,
  createSecurityAuditLogger
} from '../../server/auth/index.js'
import { nodeResources } from '../../server/bootstrap/internal/node-resources.js'
import { openNodeWorkbench } from '../../server/bootstrap/internal/node-workbench.js'
import { createBrowserE2eeManager } from '../../server/nodes/internal/browser-e2ee.js'
import { loadOrCreateNodeIdentity } from '../../server/nodes/internal/identity.js'
import { createNodes } from '../../server/nodes/internal/nodes.js'
import {
  createPeerHandshakeManager,
  type PeerPermissionsPayload,
  type PeerRouteLink
} from '../../server/nodes/internal/peer-e2ee.js'
import { createRpcDispatcher, type DispatcherConnection, type DispatcherTransportHandler } from '../../server/rpc-dispatcher/index.js'
import { createAgentSubscriptions } from '../../server/rpc-dispatcher/internal/agent-history.js'
import { recheckAuthorization } from '../../server/rpc-dispatcher/internal/requests.js'
import { createTerminalControl } from '../../server/rpc-dispatcher/internal/terminal-control.js'
import { bindWsConnection } from '../../server/transport-ws/internal/ws-transport.js'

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

  return {
    e2ee,
    sendWire(msg: unknown) {
      const sealed = e2ee.seal(new TextEncoder().encode(JSON.stringify(msg)))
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
    }
  }
}

describe('SEC-05: Personal peer E2EE permissions negotiation & untrusted peer rejection', () => {
  it('exchanges workbench + syncTasks cleanly on paired peers while ignoring legacy extra wire fields', () => {
    const hostId = makeTestIdentity('HostA')
    const peerId = makeTestIdentity('PeerB')
    const relays: Array<{ hubId: string; toId: string; channelId: string; payload: HubEnvelopePayload }> = []
    let latestRoute: PeerRouteLink | undefined
    const hostPerms: PeerPermissionsPayload = {
      name: 'HostA',
      workbench: true,
      syncTasks: false
    }

    const mgr = createPeerHandshakeManager({
      identity: hostId,
      sendRelay(hubId, toId, channelId, payload) {
        relays.push({ hubId, toId, channelId, payload })
        return true
      },
      getKnownPeer: (nodeId) =>
        nodeId === peerId.nodeId
          ? { nodeId, publicKey: peerId.publicKey, paused: false, fullTrust: true, allowWorkbench: true, syncTasks: false }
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
      name: 'HostA',
      workbench: true,
      syncTasks: false
    })

    // Peer sends hello (including legacy extra fields on the wire which are tolerated harmlessly)
    peer.sendWire({
      type: 'hello',
      name: 'PeerB',
      pairingVersion: 2,
      grant: 'write',
      workbench: true,
      syncTasks: true
    })

    expect(latestRoute).toBeDefined()
    expect(latestRoute!.workbench).toBe(true)
    expect(latestRoute!.syncTasks).toBe(true)

    expect(latestRoute!.sendPermissions('changed', { ...hostPerms, syncTasks: true })).toBe(true)
    const after = peer.readOutgoingMessages()
    expect(after.at(-1)).toMatchObject({
      type: 'changed',
      workbench: true,
      syncTasks: true
    })
    mgr.closeAll()
  })

  it('rejects unpaired or untrusted peers across node-workbench and node-resources', async () => {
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
      'peer-untrusted',
      () => {},
      { isActive: () => true, read: () => null, save: () => ({ id: 'a1' }) } as unknown as ChatAttachmentStore,
      { authz: createDefaultAuthzPort(), trusted: false }
    )

    for (const method of [
      'workspace.list',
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

    const runResources = nodeResources({
      tasks: { list: () => [{ id: 't1', title: 'Secret', status: 'todo', version: 1, archived: false, description: '' }], command: vi.fn() },
      workspaceService: { list: () => [] },
      botService: { list: () => [], get: () => undefined },
      sessionService: { listSessions: () => [], getSession: () => undefined },
      agentSupervisor: { sendTurn: vi.fn(), createStructuredAgent: vi.fn() }
    } as unknown as Parameters<typeof nodeResources>[0])

    const untrustedCaller = { nodeId: 'peer-untrusted', trusted: false, syncTasks: true }
    await expect(runResources({ op: 'list' }, untrustedCaller)).rejects.toThrow('未授权')
    await expect(runResources({ op: 'send', sessionId: 's1', text: 'hi' }, untrustedCaller)).rejects.toThrow('未授权')
    await expect(
      runResources({ op: 'task', command: { action: 'create', fields: { title: 'x' } } }, untrustedCaller)
    ).rejects.toThrow('未授权')
    await expect(
      runResources(
        {
          op: 'delegate',
          action: 'start',
          botId: 'b1',
          prompt: 'run',
          origin: { botId: 'b0', sessionId: 's0' }
        },
        untrustedCaller
      )
    ).rejects.toThrow('未授权')
  })
})

describe('SEC-06: Live pause / revocation on active open peer connection', () => {
  it('revokes terminal-control lock, clears subscriptions/uploads, and blocks all actions immediately when peer trust is revoked', async () => {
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
        return { id: req.id, result: { ok: true, method: req.method } }
      },
      onPtyWrite(conn, sessionId, data) {
        if (!control.canWrite(conn, sessionId)) return
        ptyWrites.push(data)
      },
      onPtyFencedWrite(conn, sessionId, _fg, data) {
        if (!control.canWrite(conn, sessionId)) return
        ptyWrites.push(data)
      },
      onPtyFlow() {},
      onPermissionsChanged(conn) {
        if (conn.trusted === false) {
          control.revoke(conn)
          subs.clear()
        }
      }
    }

    const saveMock = vi.fn(() => ({ id: 'att-1' }))
    const wb = openNodeWorkbench(
      handler,
      'peer-sec06',
      () => {},
      { isActive: () => true, read: () => null, save: saveMock } as unknown as ChatAttachmentStore,
      {
        authz: createDefaultAuthzPort(),
        trusted: true
      }
    )

    expect(peerConnRef).toBeDefined()
    control.attach(viewerConn, 'term-1')
    control.attach(peerConnRef!, 'term-1')
    expect(control.change(peerConnRef!, 'term-1', 'take').ok).toBe(true)
    expect(control.canWrite(peerConnRef!, 'term-1')).toBe(true)
    subs.handle('sub-1', RPC_METHOD.AGENT_SUBSCRIBE, { sessionId: 'sess-1', liveOnly: true }, true)
    expect(subs.includes('sess-1')).toBe(true)

    const uploadChunk0 = (await wb.call({
      op: 'workbench',
      method: 'attachment.upload',
      params: { sessionId: 'sess-1', id: 'up-1', offset: 0, data: Buffer.from('hello').toString('base64'), final: false }
    })) as { error?: unknown }
    expect(uploadChunk0.error).toBeUndefined()

    await wb.call({
      op: 'workbench',
      method: 'pty.write',
      params: { sessionId: 'term-1', data: Buffer.from('ls\n').toString('base64') }
    })
    expect(ptyWrites).toHaveLength(1)

    // Live pause/revoke on the same open connection
    wb.updateAuthz({ trusted: false })

    expect(control.canWrite(peerConnRef!, 'term-1')).toBe(false)
    expect(subs.includes('sess-1')).toBe(false)
    expect(
      controlEvents.some(
        (e) =>
          e.kind === 'terminal' &&
          e.payload.type === 'terminal.control' &&
          e.payload.remoteControlled === false
      )
    ).toBe(true)

    for (const deniedCall of [
      { method: 'workspace.list' as const, params: {} },
      { method: 'agent.sendTurn' as const, params: { sessionId: 'sess-1', content: 'should fail' } },
      { method: 'pty.write' as const, params: { sessionId: 'term-1', data: Buffer.from('rm -rf /\n').toString('base64') } },
      {
        method: 'attachment.upload' as const,
        params: {
          sessionId: 'sess-1',
          id: 'up-1',
          offset: 5,
          data: Buffer.from('world').toString('base64'),
          final: true,
          name: 'a.txt',
          mimeType: 'text/plain'
        }
      }
    ]) {
      const res = (await wb.call({ op: 'workbench', ...deniedCall })) as { error?: { code: string } }
      expect(res.error?.code).toBe('UNAUTHORIZED')
    }
    expect(saveMock).not.toHaveBeenCalled()
    expect(ptyWrites).toHaveLength(1)
    wb.close()
  })
})

describe('state.json restore() migration & audit triage', () => {
  it('purges legacy half-trusted peers without silent promotion and enforces audit triage on pause/revoke vs syncTasks', async () => {
    const dataDir = makeTempDir('hb-peer-restore-')
    const nodesDir = join(dataDir, 'nodes')
    mkdirSync(nodesDir, { recursive: true, mode: 0o700 })
    loadOrCreateNodeIdentity(nodesDir)
    const trustedPeerId = '1'.repeat(64)
    const legacyReadPeerId = '2'.repeat(64)
    const legacyV2PeerId = '3'.repeat(64)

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
              nodeId: trustedPeerId,
              name: 'PersonalDesktop',
              fullTrust: true,
              syncTasks: false
            },
            {
              nodeId: legacyReadPeerId,
              name: 'LegacyReadOnlyLaptop',
              fullTrust: false,
              grant: 'read',
              allowWorkbench: true
            },
            {
              nodeId: legacyV2PeerId,
              name: 'LegacyV2Peer',
              grant: 'write',
              allowWorkbench: true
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
      // Historical fullTrust !== true peers MUST NOT be promoted to personal hosts!
      const status = nodes.nodeStatus()
      expect(status.peers.map((p) => p.nodeId)).toEqual([trustedPeerId])
      expect(status.peers[0]).toMatchObject({
        nodeId: trustedPeerId,
        allowWorkbench: true,
        paused: false,
        syncTasks: false
      })

      // Audit failure on privilege_increase (syncTasks: true) -> FAIL-CLOSED!
      failAudit = true
      const fakeRoute: PeerRouteLink = {
        hubId: 'lan',
        channelId: 'ch-restore-1',
        peerNodeId: trustedPeerId,
        peerPublicKey: 'a'.repeat(64),
        workbench: true,
        supportsControl: true,
        syncTasks: false,
        isReady: () => true,
        sendPermissions: () => true,
        sendStream: () => true,
        sendRelease: () => true,
        call: async () => ({}),
        close() {}
      }
      void fakeRoute
      await expect(
        nodes.request(
          'node.manage',
          { action: 'pause', nodeId: trustedPeerId, paused: true },
          { id: 'local', sendEvent: () => true, sendPtyData: () => true }
        )
      ).resolves.toMatchObject({
        peers: [expect.objectContaining({ nodeId: trustedPeerId, paused: true })]
      })
      expect(auditEvents.some((e) => e.actionClass === 'privilege_reduction')).toBe(true)

      // Resuming a paused peer is a privilege_increase -> MUST fail closed while audit fails!
      await expect(
        nodes.request(
          'node.manage',
          { action: 'pause', nodeId: trustedPeerId, paused: false },
          { id: 'local', sendEvent: () => true, sendPtyData: () => true }
        )
      ).rejects.toThrow(/安全审计写入失败/)
      expect(nodes.nodeStatus().peers[0]?.paused).toBe(true)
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
  it('blocks peer workbench revocation/pause mid-audit before committing approval or bypass', async () => {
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
      ptyRuntime: {
        onData: () => () => {},
        onExit: () => () => {},
        attach: vi.fn(),
        detach: vi.fn(),
        write: vi.fn(),
        fencedWrite: vi.fn(),
        resize: vi.fn(),
        flow: vi.fn()
      },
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
        hasLiveSession: () => false
      }
    } as unknown as Parameters<typeof createRpcDispatcher>[0])

    const peerNodeId = 'd'.repeat(64)
    const wb = openNodeWorkbench(
      dispatcher.handler,
      peerNodeId,
      () => {},
      { isActive: () => false, read: () => null, save: () => null } as unknown as ChatAttachmentStore,
      { authz, trusted: true }
    )

    // 1) Tool approval enters async audit; peer is revoked mid-flight -> MUST NOT commit!
    let enteredResolve!: () => void
    const entered = new Promise<void>((r) => {
      enteredResolve = r
    })
    onAuditEntered = enteredResolve
    releaseAudit = () => {}

    const pendingApprove = wb.call({
      op: 'workbench',
      method: 'agent.approve',
      params: { sessionId: 'sess_peer_1', requestId: 'req_1', decision: 'allow' }
    })
    await entered
    audit.markPeerRevoked(peerNodeId)
    wb.updateAuthz({ trusted: false })
    releaseAudit()

    const approveRes = await pendingApprove
    expect(approveRes).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    expect(approveSpy).not.toHaveBeenCalled()

    // 2) Peer agent.setConfig(bypass) paused mid-audit -> MUST NOT apply!
    audit.clearPeerRevoked(peerNodeId)
    wb.updateAuthz({ trusted: true })
    let enteredBypassResolve!: () => void
    const enteredBypass = new Promise<void>((r) => {
      enteredBypassResolve = r
    })
    onAuditEntered = enteredBypassResolve
    releaseAudit = () => {}

    const pendingBypass = wb.call({
      op: 'workbench',
      method: 'agent.setConfig',
      params: {
        sessionId: 'sess_peer_1',
        configId: 'mode',
        value: 'bypass'
      }
    })
    await enteredBypass
    wb.updateAuthz({ trusted: false })
    releaseAudit()

    const bypassRes = await pendingBypass
    expect(bypassRes).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    expect(setConfigSpy).not.toHaveBeenCalled()
    expect(defaultsSaveSpy).not.toHaveBeenCalled()
    wb.close()
    dispatcher.dispose()
  })

  it('recheckAuthorization rejects expired browser-e2ee devices, rejects expired setDeviceExpiry, and enforces live LAN WS device checks', async () => {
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
      expiresInDays: 1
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
    devices.close()

    // 2) hub.manage(setDeviceExpiry) on an already-expired device returns CONFLICT cleanly.
    const nodesDir = makeTempDir('hb-nodes-expiry-')
    let nodeNow = Date.UTC(2026, 11, 20, 12)
    const nodesDevices = createDeviceRegistry(join(nodesDir, 'devices.db'), () => {}, () => {}, () => nodeNow)
    const dev2 = nodesDevices.approvePublicKey({
      publicKey: makeTestIdentity('Phone2').publicKey,
      name: 'Phone2',
      hubId: 'lan',
      hubName: 'LAN',
      expiresInDays: 5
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
      nodeNow += 10 * 86_400_000
      const expiryRes = await nodes.manageHub({
        action: 'setDeviceExpiry',
        deviceId: dev2.deviceId,
        expiresInDays: 1
      })
      expect(expiryRes.ok).toBe(false)
    } finally {
      await nodes.close()
      nodesDevices.close()
    }

    // 3) LAN WS bindWsConnection: device.authorized() becoming false fails recheckAuthorization and closes WS with 4003.
    const fakeWs = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
      ping: vi.fn()
    })
    let wsAuthorized = true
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

    expect(
      recheckAuthorization(wsConn!, RPC_METHOD.AGENT_APPROVE, {
        sessionId: 's1',
        requestId: 'r1',
        decision: 'allow'
      })
    ).toBeUndefined()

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
