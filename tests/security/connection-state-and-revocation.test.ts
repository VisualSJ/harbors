import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  AUTOSTART_STATES,
  CLIENT_CONNECTION_STATES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  DEFAULT_DEVICE_CAPABILITIES,
  FULL_DEVICE_CAPABILITIES,
  HUB_CAPABILITIES,
  HUB_LINK_STATES,
  PEER_LINK_STATES,
  RPC_METHOD,
  WS_CLOSE_CODES,
  generateEd25519KeyPair,
  nodeIdFromPublicKey,
  type AgentEvent,
  type DeviceCapabilities,
  type HubServerMessage,
  type SecurityAuditPort,
  type SecurityAuditStatus
} from '@harbor/contracts'
import { createHubRouter, type HubSocketPeer } from '../../hub/router/index.js'
import { createHubServer } from '../../hub/server/index.js'
import { createAutostartManager } from '../../server/bootstrap/internal/autostart.js'
import { openNodeWorkbench } from '../../server/bootstrap/internal/node-workbench.js'
import { createHubConnector } from '../../server/nodes/internal/hub-connector.js'
import { loadOrCreateNodeIdentity } from '../../server/nodes/internal/identity.js'
import { createNodes } from '../../server/nodes/internal/nodes.js'
import { createRpcDispatcher } from '../../server/rpc-dispatcher/index.js'
import { recheckAuthorization } from '../../server/rpc-dispatcher/internal/requests.js'
import {
  HarborProtocolClient
} from '../../frontend/protocol-client/internal/client.js'
import {
  createHubE2eeSocket,
  listStoredHubTargets,
  resetHubClientMemoryForTests,
  saveStoredHubTarget,
  type SocketLike
} from '../../frontend/protocol-client/internal/hub-e2ee.js'
import { retainedOffline } from '../../frontend/app-shell/internal/NodeWorkbench.js'
import { connectionTone } from '../../frontend/app-shell/internal/shell-status.js'
import { describeHubLinkState } from '../../frontend/feature-settings/internal/LanManager.js'
import { useTerminalsStore } from '../../frontend/state-terminals/internal/store.js'
import type { SessionRecord } from '@harbor/contracts'

function createMinimalSession(id: string): SessionRecord {
  return {
    sessionId: id,
    workspaceId: 'ws-1',
    cwd: '/tmp/repo',
    title: 'Shared Session',
    agentMode: 'structured',
    agentKind: 'codex',
    status: 'waiting_approval',
    capabilities: ['approve', 'send', 'interrupt', 'configure', 'archive', 'rename'],
    cols: 80,
    rows: 24,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now()
  }
}

function createMinimalDispatcherDeps(input: {
  session: SessionRecord
  approvalQueue: Map<string, { event: AgentEvent }>
  approveSpy: (sid: string, rid: string, decision: 'allow' | 'deny', reason?: string) => Promise<{ ok: true; value: string }>
  securityAudit: SecurityAuditPort
}): Parameters<typeof createRpcDispatcher>[0] {
  return {
    securityAudit: input.securityAudit,
    getMetadata: () => ({ bootId: 'boot-1', startedAtMs: Date.now(), protocolVersion: 1, pid: process.pid, wsUrl: 'ws://127.0.0.1:0', socketPath: '/tmp/d.sock' }),
    onShutdown: () => {},
    eventBus: {
      publish: () => {},
      subscribe: () => () => {}
    } as never,
    ptyRuntime: {
      onData: () => () => {},
      onExit: () => () => {},
      write: () => {},
      fencedWrite: () => {},
      pause: () => ({ ok: true, value: undefined }),
      resume: () => {},
      resize: () => {}
    } as never,
    workspaceService: {
      listWorkspaces: () => [],
      getWorkspace: () => ({ workspaceId: 'ws-1', name: 'repo', path: '/tmp/repo', repoPath: '/tmp/repo', branch: 'main', isMainWorktree: true, createdAtMs: 0 })
    } as never,
    sessionService: {
      listSessions: () => [input.session],
      listSideSessions: () => [],
      getSession: (sid: string) => (sid === input.session.sessionId ? input.session : undefined),
      acceptsRuntimeInput: () => false,
      detachTerminal: () => {},
      touchSession: () => {}
    } as never,
    agentSupervisor: {
      getPendingApproval: (_sid: string, rid: string) => input.approvalQueue.get(rid),
      pendingApprovalCount: () => input.approvalQueue.size,
      approve: input.approveSpy
    } as never
  }
}

function hexId(seed: string): string {
  return seed.padEnd(64, '0').slice(0, 64)
}

function createFakePeer(connectionId: string): HubSocketPeer & {
  sent: HubServerMessage[]
  closedWith: { code?: number; reason?: string } | null
} {
  const peer = {
    connectionId,
    sent: [] as HubServerMessage[],
    closedWith: null as { code?: number; reason?: string } | null,
    send(msg: HubServerMessage) {
      peer.sent.push(msg)
    },
    close(code?: number, reason?: string) {
      peer.closedWith = { code, reason }
    }
  }
  return peer
}

function createMemoryAudit(initial?: Partial<SecurityAuditStatus>): SecurityAuditPort & {
  setDegraded(val: boolean, err?: string): void
} {
  const revokedDevices = new Set<string>(initial?.revokedDeviceIds ?? [])
  const revokedPeers = new Set<string>(initial?.revokedPeerNodeIds ?? [])
  const disabledSwitches = new Set<string>(initial?.disabledSwitches ?? [])
  let degraded = Boolean(initial?.securityPersistenceDegraded)
  let lastError = initial?.lastError
  let failedWriteCount = initial?.failedWriteCount ?? 0

  return {
    setDegraded(val: boolean, err?: string) {
      degraded = val
      lastError = err
      if (val) failedWriteCount += 1
    },
    async record(input) {
      return {
        ok: true,
        eventId: `evt_${Date.now()}`,
        actionClass: input.actionClass,
        auditDegraded: degraded,
        ...(degraded ? { warning: lastError ?? 'audit degraded' } : {})
      }
    },
    getStatus() {
      return {
        securityPersistenceDegraded: degraded,
        ...(lastError ? { lastError } : {}),
        failedWriteCount,
        revokedDeviceIds: [...revokedDevices],
        revokedPeerNodeIds: [...revokedPeers],
        disabledSwitches: [...disabledSwitches]
      }
    },
    markDeviceRevoked: (id) => void revokedDevices.add(id),
    isDeviceRevoked: (id) => revokedDevices.has(id),
    clearDeviceRevoked: (id) => void revokedDevices.delete(id),
    markPeerRevoked: (id) => void revokedPeers.add(id),
    isPeerRevoked: (id) => revokedPeers.has(id),
    clearPeerRevoked: (id) => void revokedPeers.delete(id),
    markSwitchDisabled: (sw) => void disabledSwitches.add(sw),
    isSwitchDisabled: (sw) => disabledSwitches.has(sw),
    clearSwitchDisabled: (sw) => void disabledSwitches.delete(sw)
  }
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  resetHubClientMemoryForTests()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('M3 explicit connection state machine contracts', () => {
  it('freezes and exports all discriminated state enums', () => {
    expect(Object.isFrozen(HUB_LINK_STATES)).toBe(true)
    expect(Object.isFrozen(PEER_LINK_STATES)).toBe(true)
    expect(Object.isFrozen(CLIENT_CONNECTION_STATES)).toBe(true)
    expect(Object.isFrozen(AUTOSTART_STATES)).toBe(true)

    expect(HUB_LINK_STATES).toEqual([
      'disabled',
      'starting',
      'connecting',
      'authenticating',
      'connected',
      'reconnecting',
      'disconnected',
      'auth_failed',
      'config_invalid',
      'failed',
      'unknown'
    ])
    expect(PEER_LINK_STATES).toEqual([
      'paused',
      'handshaking',
      'pending_sas',
      'connected',
      'offline',
      'auth_failed',
      'unknown'
    ])
    expect(CLIENT_CONNECTION_STATES).toEqual([
      'connecting',
      'connected',
      'reconnecting',
      'disconnected',
      'host_offline',
      'revoked',
      'auth_failed',
      'error',
      'unknown'
    ])
    expect(AUTOSTART_STATES).toEqual(['disabled', 'enabled', 'error', 'unknown'])
  })
})

describe('SEC-02: in-flight re-authorization and live revocation', () => {
  it('aborts pending agent.approve with UNAUTHORIZED and zero side effects when device is revoked mid-await', async () => {
    const sess = createMinimalSession('sess-sec02')

    const approvalQueue = new Map<string, { event: AgentEvent; resolved?: string }>()
    approvalQueue.set('req_1', {
      event: {
        type: 'approval.requested',
        requestId: 'req_1',
        action: 'exec',
        title: 'Run command',
        detail: { command: 'ls' }
      }
    })
    const approveSpy = vi.fn(async (_sid: string, rid: string, decision: 'allow' | 'deny') => {
      approvalQueue.delete(rid)
      return { ok: true as const, value: decision }
    })

    let releaseAudit!: () => void
    const auditBlocked = new Promise<void>((resolve) => {
      releaseAudit = resolve
    })
    const baseAudit = createMemoryAudit()
    const delayedAudit: SecurityAuditPort = {
      ...baseAudit,
      async record(event) {
        if (event.action === 'agent.approve.allow') {
          await auditBlocked
        }
        return baseAudit.record(event)
      }
    }

    const dispatcher = createRpcDispatcher(
      createMinimalDispatcherDeps({
        session: sess,
        approvalQueue,
        approveSpy,
        securityAudit: delayedAudit
      })
    )

    const deviceCaps: DeviceCapabilities = {
      ...DEFAULT_DEVICE_CAPABILITIES,
      workspaceRead: true,
      agentChat: true,
      approvalStandard: true,
      approvalHighRisk: true
    }
    const connA = {
      id: 'conn-dev-a',
      transport: 'ws' as const,
      clientKind: 'remote' as const,
      deviceId: 'dev-a',
      deviceCapabilities: { ...deviceCaps },
      capabilities: [],
      sendFrame: () => true,
      sendEvent: () => true,
      sendPtyData: () => true,
      close: () => {}
    }
    dispatcher.handler.onConnect(connA)

    const inFlight = dispatcher.handler.onRpcRequest(connA, {
      id: 'rpc-approve-1',
      method: RPC_METHOD.AGENT_APPROVE,
      params: { sessionId: sess.sessionId, requestId: 'req_1', decision: 'allow' }
    })

    // Downgrade and revoke Device A while audit write is in flight.
    connA.deviceCapabilities = { ...DEFAULT_DEVICE_CAPABILITIES, approvalStandard: false, approvalHighRisk: false }
    baseAudit.markDeviceRevoked('dev-a')
    releaseAudit()

    const res = await inFlight
    expect(res.error?.code).toBe('UNAUTHORIZED')
    expect(approveSpy).not.toHaveBeenCalled()
    expect(approvalQueue.has('req_1')).toBe(true)
    dispatcher.dispose()
  })

  it('recheckAuthorization immediately rejects revoked device and downgraded peer', () => {
    const audit = createMemoryAudit()
    const conn = {
      id: 'conn-1',
      deviceId: 'dev-x',
      clientKind: 'remote',
      deviceCapabilities: { ...FULL_DEVICE_CAPABILITIES }
    }
    expect(recheckAuthorization(conn, RPC_METHOD.AGENT_APPROVE, { decision: 'allow' }, { securityAudit: audit })).toBeUndefined()

    audit.markDeviceRevoked('dev-x')
    expect(recheckAuthorization(conn, RPC_METHOD.AGENT_APPROVE, { decision: 'allow' }, { securityAudit: audit })?.code).toBe('UNAUTHORIZED')
  })

  it('node-workbench aborts in-flight RPC when peer grant is revoked mid-call', async () => {
    let releaseRpc!: () => void
    const rpcGate = new Promise<void>((resolve) => {
      releaseRpc = resolve
    })
    const handler = {
      onConnect: vi.fn(),
      onDisconnect: vi.fn(),
      onPermissionsChanged: vi.fn(),
      onPtyWrite: vi.fn(),
      onPtyFencedWrite: vi.fn(),
      onPtyFlow: vi.fn(),
      onRpcRequest: vi.fn(async () => {
        await rpcGate
        return { id: '1', result: { ok: true } }
      })
    }
    const wb = openNodeWorkbench(
      handler,
      hexId('a'),
      () => {},
      { isActive: () => false, read: () => undefined, save: () => undefined } as never,
      false,
      {
        pairingVersion: 3,
        peerGrant: {
          grant: 'write',
          workbench: true,
          taskRead: true,
          taskWrite: true,
          taskExecute: true,
          syncTasks: false,
          delegatedCapCeiling: { ...FULL_DEVICE_CAPABILITIES, multiHost: false }
        },
        delegatedCapabilities: { ...FULL_DEVICE_CAPABILITIES, multiHost: false }
      }
    )

    const callPromise = wb.call({
      op: 'workbench',
      method: 'workspace.list',
      params: {},
      delegatedCapabilities: { workspaceRead: true }
    })

    wb.updateAuthz({
      peerGrant: {
        grant: 'none',
        workbench: false,
        taskRead: false,
        taskWrite: false,
        taskExecute: false,
        syncTasks: false,
        delegatedCapCeiling: { ...DEFAULT_DEVICE_CAPABILITIES, workspaceRead: false }
      }
    })
    releaseRpc()

    const reply = await callPromise
    expect((reply as { error?: { code?: string } }).error?.code).toBe('UNAUTHORIZED')
  })
})

describe('SEC-11: revoking device A preserves session approval queue for device B and local admin', () => {
  it('removes A eligibility without clearing pending approvals; B and local admin can still approve', async () => {
    const sess = createMinimalSession('sess-sec11')

    const approvalQueue = new Map<string, { event: AgentEvent }>()
    approvalQueue.set('req-a', {
      event: {
        type: 'approval.requested',
        requestId: 'req-a',
        action: 'exec',
        title: 'Approval A',
        detail: { command: 'echo a' }
      }
    })
    approvalQueue.set('req-b', {
      event: {
        type: 'approval.requested',
        requestId: 'req-b',
        action: 'exec',
        title: 'Approval B',
        detail: { command: 'echo b' }
      }
    })
    const audit = createMemoryAudit()
    const approveSpy = vi.fn(async (_sid: string, rid: string, _decision: 'allow' | 'deny') => {
      approvalQueue.delete(rid)
      return { ok: true as const, value: 'ok' }
    })

    const dispatcher = createRpcDispatcher(
      createMinimalDispatcherDeps({
        session: sess,
        approvalQueue,
        approveSpy,
        securityAudit: audit
      })
    )

    const caps: DeviceCapabilities = {
      ...DEFAULT_DEVICE_CAPABILITIES,
      workspaceRead: true,
      agentChat: true,
      approvalStandard: true,
      approvalHighRisk: true
    }
    const devA = {
      id: 'c-dev-a',
      transport: 'ws' as const,
      clientKind: 'remote' as const,
      deviceId: 'dev-a',
      deviceCapabilities: { ...caps },
      capabilities: [],
      sendFrame: () => true,
      sendEvent: () => true,
      sendPtyData: () => true,
      close: () => {}
    }
    const devB = {
      id: 'c-dev-b',
      transport: 'ws' as const,
      clientKind: 'remote' as const,
      deviceId: 'dev-b',
      deviceCapabilities: { ...caps },
      capabilities: [],
      sendFrame: () => true,
      sendEvent: () => true,
      sendPtyData: () => true,
      close: () => {}
    }
    const localAdmin = {
      id: 'c-local',
      transport: 'unix' as const,
      clientKind: 'frontend' as const,
      capabilities: [],
      sendFrame: () => true,
      sendEvent: () => true,
      sendPtyData: () => true,
      close: () => {}
    }
    dispatcher.handler.onConnect(devA)
    dispatcher.handler.onConnect(devB)
    dispatcher.handler.onConnect(localAdmin)

    // Revoke Device A only.
    audit.markDeviceRevoked('dev-a')
    devA.deviceCapabilities = { ...DEFAULT_DEVICE_CAPABILITIES, workspaceRead: false, agentChat: false, approvalStandard: false, approvalHighRisk: false }
    dispatcher.handler.onPermissionsChanged?.(devA)
    dispatcher.handler.onDisconnect(devA)

    // Pending approval queue must stay completely intact!
    expect(approvalQueue.size).toBe(2)

    // Device A cannot approve.
    const aRes = await dispatcher.handler.onRpcRequest(devA, {
      id: 'r1',
      method: RPC_METHOD.AGENT_APPROVE,
      params: { sessionId: sess.sessionId, requestId: 'req-a', decision: 'allow' }
    })
    expect(aRes.error?.code).toBe('UNAUTHORIZED')
    expect(approvalQueue.size).toBe(2)

    // Device B can still approve req-a!
    const bRes = await dispatcher.handler.onRpcRequest(devB, {
      id: 'r2',
      method: RPC_METHOD.AGENT_APPROVE,
      params: { sessionId: sess.sessionId, requestId: 'req-a', decision: 'allow' }
    })
    expect(bRes.error).toBeUndefined()
    expect(approvalQueue.has('req-a')).toBe(false)
    expect(approvalQueue.has('req-b')).toBe(true)

    // Local admin can still approve req-b!
    const localRes = await dispatcher.handler.onRpcRequest(localAdmin, {
      id: 'r3',
      method: RPC_METHOD.AGENT_APPROVE,
      params: { sessionId: sess.sessionId, requestId: 'req-b', decision: 'allow' }
    })
    expect(localRes.error).toBeUndefined()
    expect(approvalQueue.size).toBe(0)
    expect(approveSpy).toHaveBeenCalledTimes(2)
    dispatcher.dispose()
  })
})

describe('Hub router close codes, syncNodePolicy live kick, and no 4001 -> 4003 synthesis', () => {
  it('returns unauthorized for unknown probes, 4005 HOST_OFFLINE when paired node drops, and kicks removed clients with 4003', () => {
    const router = createHubRouter({ publicMode: true })
    const nodeId = hexId('1')
    const clientAId = hexId('a')
    const clientBId = hexId('b')
    const strangerId = hexId('f')

    const nodePeer = createFakePeer('n1')
    const clientA = createFakePeer('ca')
    const clientB = createFakePeer('cb')
    const stranger = createFakePeer('cs')

    // Unknown stranger probing offline node -> 'unauthorized' (Hub returns 4001, no oracle).
    expect(
      router.registerClient({
        peer: stranger,
        clientId: strangerId,
        publicKey: strangerId,
        targetNodeId: nodeId,
        hasValidHubSecret: false
      })
    ).toBe('unauthorized')

    // Register node with clients A and B allowed.
    router.registerNode({
      peer: nodePeer,
      nodeId,
      publicKey: nodeId,
      visibility: 'paired_only',
      allowedClients: [clientAId, clientBId],
      activeInvites: []
    })
    expect(
      router.registerClient({
        peer: clientA,
        clientId: clientAId,
        publicKey: clientAId,
        targetNodeId: nodeId,
        hasValidHubSecret: false
      })
    ).toBe('admitted')
    expect(
      router.registerClient({
        peer: clientB,
        clientId: clientBId,
        publicKey: clientBId,
        targetNodeId: nodeId,
        hasValidHubSecret: false
      })
    ).toBe('admitted')

    // syncNodePolicy removes client A -> client A immediately kicked with 4003 REVOKED; B stays connected!
    router.syncNodePolicy(nodePeer.connectionId, {
      visibility: 'paired_only',
      allowedClients: [clientBId],
      activeInvites: []
    })
    expect(clientA.closedWith?.code).toBe(WS_CLOSE_CODES.REVOKED)
    expect(clientB.closedWith).toBeNull()

    // Node drops -> authorized client B gets hub.peer_offline + 4005 HOST_OFFLINE.
    router.unregister(nodePeer.connectionId)
    expect(clientB.sent.some((m) => m.type === 'hub.peer_offline' && m.targetId === nodeId)).toBe(true)
    expect(clientB.closedWith?.code).toBe(WS_CLOSE_CODES.HOST_OFFLINE)
  })

  it('never synthesizes 4003 revoked from Hub 4001 and preserves stored pairing', async () => {
    const targetNodeId = hexId('2')
    saveStoredHubTarget({
      nodeId: targetNodeId,
      hubWsUrl: 'ws://127.0.0.1:9999/ws',
      pairedAtMs: Date.now(),
      name: 'Test Host'
    })
    expect(listStoredHubTargets()).toHaveLength(1)

    class FakeHub4001Ws {
      readyState = 0
      onopen: (() => void) | null = null
      onmessage: ((e: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((e: { code: number; reason: string }) => void) | null = null
      constructor() {
        queueMicrotask(() => {
          this.readyState = 1
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.challenge',
              nonce: hexId('3'),
              serverTimeMs: Date.now(),
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: COMPAT_PROTOCOL_VERSION,
              capabilities: [...HUB_CAPABILITIES]
            })
          })
        })
      }
      send() {
        queueMicrotask(() => {
          this.readyState = 3
          this.onclose?.({ code: WS_CLOSE_CODES.UNAUTHORIZED, reason: 'Unauthorized' })
        })
      }
      close() {
        this.readyState = 3
      }
    }
    vi.stubGlobal('WebSocket', FakeHub4001Ws)

    const sock = createHubE2eeSocket()
    const closeEvent = await new Promise<{ code: number; reason: string }>((resolve) => {
      sock.onclose = resolve
    })

    expect(closeEvent.code).toBe(WS_CLOSE_CODES.AUTH_FAILED)
    expect(closeEvent.code).not.toBe(WS_CLOSE_CODES.REVOKED)
    // Pairing must remain preserved!
    expect(listStoredHubTargets()).toHaveLength(1)
    expect(listStoredHubTargets()[0]?.nodeId).toBe(targetNodeId)
  })

  it('client.ts accurately parses 4003 (revoked), 4004 (lanStopped), 4005 (hostOffline), and 4006 (authFailed)', async () => {
    const cases = [
      { code: WS_CLOSE_CODES.REVOKED, state: 'revoked', flag: 'revoked' as const },
      { code: WS_CLOSE_CODES.LAN_STOPPED, state: 'disconnected', flag: 'lanStopped' as const },
      { code: WS_CLOSE_CODES.HOST_OFFLINE, state: 'host_offline', flag: 'hostOffline' as const },
      { code: WS_CLOSE_CODES.AUTH_FAILED, state: 'auth_failed', flag: 'authFailed' as const }
    ]

    for (const tc of cases) {
      let activeWs: SocketLike | null = null
      class FakeClientWs {
        readyState = 0
        binaryType = 'arraybuffer'
        onopen: (() => void) | null = null
        onmessage: ((e: { data: unknown }) => void) | null = null
        onerror: (() => void) | null = null
        onclose: ((e: { code: number; reason: string }) => void) | null = null
        constructor() {
          activeWs = this as unknown as SocketLike
          queueMicrotask(() => {
            this.readyState = 3
            this.onclose?.({ code: tc.code, reason: `close ${tc.code}` })
          })
        }
        send() {}
        close() {
          this.readyState = 3
        }
      }
      vi.stubGlobal('WebSocket', FakeClientWs)
      const client = new HarborProtocolClient({ wsUrl: 'ws://127.0.0.1:4311/ws', token: 'tok' })
      await client.connect()
      const snap = client.getConnectionSnapshot()
      expect(snap.state).toBe(tc.state)
      expect(snap[tc.flag]).toBe(true)
      expect(activeWs).not.toBeNull()
    }
  })
})

describe('Backend state machine fixes (nodes, hub-connector, autostart, persistenceDegraded)', () => {
  it('keeps allowWorkbench and workbench true while offline so retainedOffline() is reachable', async () => {
    const dir = makeTempDir('hb-m3-nodes-')
    const nodesDir = join(dir, 'nodes')
    mkdirSync(nodesDir, { recursive: true, mode: 0o700 })
    loadOrCreateNodeIdentity(nodesDir)
    const peerId = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
    writeFileSync(
      join(nodesDir, 'state.json'),
      JSON.stringify({
        enabled: true,
        allowLan: false,
        allowOfficial: false,
        discovery: false,
        port: 0,
        peers: [
          {
            nodeId: peerId,
            fullTrust: true,
            grant: 'write',
            allowWorkbench: true,
            taskRead: true,
            taskWrite: false,
            taskExecute: false,
            syncTasks: false
          }
        ]
      })
    )
    const audit = createMemoryAudit({ securityPersistenceDegraded: true, lastError: 'ENOSPC' })
    const nodes = createNodes({
      dataDir: dir,
      loopbackOnly: true,
      securityAudit: audit,
      execute: async () => null,
      changed: () => {},
      openWorkbench: () => ({ call: async () => null, close: () => {} })
    })
    await nodes.restore()
    const ns = nodes.nodeStatus()
    expect(ns.securityPersistenceDegraded).toBe(true)
    expect(ns.securityPersistenceWarning).toContain('ENOSPC')
    const peer = ns.peers.find((p) => p.nodeId === peerId)!
    expect(peer.online).toBe(false)
    expect(peer.linkState).toBe('offline')
    expect(peer.allowWorkbench).toBe(true)
    expect(peer.workbench).toBe(true)
    expect(retainedOffline(peer)).toBe(true)

    const hs = nodes.hubStatus()
    expect(hs.securityPersistenceDegraded).toBe(true)
    expect(hs.securityPersistenceWarning).toContain('ENOSPC')
    await nodes.close()
  })

  it('reports unknown and refuses to overwrite corrupt state.json', async () => {
    const dir = makeTempDir('hb-m3-corrupt-')
    const nodesDir = join(dir, 'nodes')
    mkdirSync(nodesDir, { recursive: true, mode: 0o700 })
    loadOrCreateNodeIdentity(nodesDir)
    const statePath = join(nodesDir, 'state.json')
    const rawCorrupt = '{not-valid-json'
    writeFileSync(statePath, rawCorrupt)

    const nodes = createNodes({
      dataDir: dir,
      loopbackOnly: true,
      execute: async () => null,
      changed: () => {},
      openWorkbench: () => ({ call: async () => null, close: () => {} })
    })
    await expect(nodes.restore()).rejects.toThrow()
    expect(nodes.nodeStatus().linkState).toBe('unknown')
    expect(nodes.hubStatus().lanLinkState).toBe('unknown')
    expect(nodes.hubStatus().officialLinkState).toBe('unknown')

    const res = await nodes.manageHub({ action: 'setOfficial', enabled: true })
    expect(res.ok).toBe(false)
    expect(readFileSync(statePath, 'utf8')).toBe(rawCorrupt)
    await nodes.close()
  })

  it('hub-connector handles config_invalid, auth_failed, clears rttMs on disconnect, and emits hub.error', async () => {
    const dir = makeTempDir('hb-m3-conn-')
    const identity = loadOrCreateNodeIdentity(dir)
    const statuses: { online: boolean; lastError?: string; linkState?: string }[] = []

    // 1. Invalid URL -> config_invalid
    const invalidConn = createHubConnector({
      hubId: 'bad',
      name: 'bad',
      url: 'ftp://invalid-hub.local',
      isLan: false,
      identity,
      getPolicy: () => ({ visibility: 'paired_only', allowedClients: [], activeInvites: [] }),
      callbacks: {
        onStatusChange: (_id, online, lastError, linkState) => statuses.push({ online, lastError, linkState }),
        onRttUpdate: () => {},
        onDirectory: () => {},
        onRelay: () => {},
        onPeerOffline: () => {}
      }
    })
    expect(invalidConn.getLinkState()).toBe('config_invalid')
    expect(await invalidConn.waitUntilConnected(200)).toBe(false)
    invalidConn.close()

    // 2. Auth failed on wrong secret -> auth_failed, clears rttMs
    const hub = await createHubServer({ host: '127.0.0.1', port: 0, secret: 'correct-secret-1234567890-abcdef' })
    try {
      const authConn = createHubConnector({
        hubId: 'auth',
        name: 'auth',
        url: hub.wsUrl,
        secret: 'wrong-secret-567890-abcdef-123456',
        isLan: false,
        identity,
        getPolicy: () => ({ visibility: 'paired_only', allowedClients: [], activeInvites: [] }),
        callbacks: {
          onStatusChange: (_id, online, lastError, linkState) => statuses.push({ online, lastError, linkState }),
          onRttUpdate: () => {},
          onDirectory: () => {},
          onRelay: () => {},
          onPeerOffline: () => {}
        }
      })
      await vi.waitFor(() => expect(authConn.getLinkState()).toBe('auth_failed'), { timeout: 3000 })
      expect(authConn.getRttMs()).toBeUndefined()
      authConn.close()
    } finally {
      await hub.close()
    }

    // 3. Connected -> rttMs populated -> hub.error triggers onStatusChange -> drop clears rttMs
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => wss.once('listening', resolve))
    const addr = wss.address() as { port: number }
    const serverSockets: import('ws').WebSocket[] = []
    wss.on('connection', (sock) => {
      serverSockets.push(sock)
      sock.send(
        JSON.stringify({
          type: 'hub.challenge',
          nonce: hexId('9'),
          serverTimeMs: Date.now(),
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: COMPAT_PROTOCOL_VERSION,
          capabilities: [...HUB_CAPABILITIES]
        })
      )
      sock.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; ts?: number }
        if (msg.type === 'hub.auth') {
          sock.send(
            JSON.stringify({
              type: 'hub.welcome',
              compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
              effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024,
              connectionId: 'c1',
              actorId: identity.nodeId,
              role: 'node',
              serverTimeMs: Date.now()
            })
          )
        } else if (msg.type === 'hub.ping') {
          sock.send(JSON.stringify({ type: 'hub.pong', ts: msg.ts, serverTimeMs: Date.now() }))
        }
      })
    })
    const liveStatuses: { online: boolean; lastError?: string; linkState?: string }[] = []
    const liveConn = createHubConnector({
      hubId: 'live',
      name: 'live',
      url: `ws://127.0.0.1:${addr.port}`,
      isLan: false,
      identity,
      getPolicy: () => ({ visibility: 'paired_only', allowedClients: [], activeInvites: [] }),
      callbacks: {
        onStatusChange: (_id, online, lastError, linkState) => liveStatuses.push({ online, lastError, linkState }),
        onRttUpdate: () => {},
        onDirectory: () => {},
        onRelay: () => {},
        onPeerOffline: () => {}
      }
    })
    try {
      expect(await liveConn.waitUntilConnected(3000)).toBe(true)
      await vi.waitFor(() => expect(liveConn.getRttMs()).toBeTypeOf('number'), { timeout: 3000 })
      serverSockets[0]!.send(JSON.stringify({ type: 'hub.error', code: 'RATE_LIMIT', message: 'Quota hit' }))
      await vi.waitFor(() => expect(liveStatuses.some((s) => s.lastError === 'Quota hit')).toBe(true), { timeout: 3000 })
      serverSockets[0]!.close(1011, 'drop')
      await vi.waitFor(() => expect(liveConn.getRttMs()).toBeUndefined(), { timeout: 3000 })
    } finally {
      liveConn.close()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  })

  it('autostart returns state: error and enabled: false when launchctl/systemctl fails', async () => {
    const dir = makeTempDir('hb-m3-autostart-')
    const darwinMgr = createAutostartManager({
      platform: 'darwin',
      homeDir: dir,
      execPath: '/usr/bin/node',
      entryPath: '/app/cli.js',
      harborHome: dir,
      runCommand: async (_cmd, args) =>
        args[0] === 'load'
          ? { code: 134, stdout: '', stderr: 'Load failed: 5: Input/output error' }
          : { code: 0, stdout: '', stderr: '' }
    })
    const darwinRes = await darwinMgr.enable()
    expect(darwinRes.enabled).toBe(false)
    expect(darwinRes.state).toBe('error')
    expect(darwinRes.lastError).toContain('Load failed')

    const linuxMgr = createAutostartManager({
      platform: 'linux',
      homeDir: dir,
      execPath: '/usr/bin/node',
      entryPath: '/app/cli.js',
      harborHome: dir,
      runCommand: async (_cmd, args) =>
        args.includes('enable')
          ? { code: 1, stdout: '', stderr: 'Failed to connect to bus' }
          : { code: 0, stdout: '', stderr: '' }
    })
    const linuxRes = await linuxMgr.enable()
    expect(linuxRes.enabled).toBe(false)
    expect(linuxRes.state).toBe('error')
    expect(linuxRes.lastError).toContain('Failed to connect to bus')
  })
})

describe('Frontend real status display and fail-closed gates', () => {
  it('distinguishes unknown/disabled/reconnecting/auth_failed/config_invalid/failed in LanManager helper', () => {
    const t = ((k: string) => k) as Parameters<typeof describeHubLinkState>[1]['t']
    expect(describeHubLinkState(undefined, { loaded: false, enabled: false, online: false, disabledKey: 'hub.lanOff', t })).toEqual({
      variant: 'neutral',
      label: 'hub.unknown'
    })
    expect(describeHubLinkState('disabled', { loaded: true, enabled: false, online: false, disabledKey: 'hub.lanOff', t })).toEqual({
      variant: 'neutral',
      label: 'hub.lanOff'
    })
    expect(describeHubLinkState('reconnecting', { loaded: true, enabled: true, online: false, disabledKey: 'hub.lanOff', t })).toEqual({
      variant: 'warning',
      label: 'hub.reconnecting'
    })
    expect(describeHubLinkState('auth_failed', { loaded: true, enabled: true, online: false, disabledKey: 'hub.lanOff', t })).toEqual({
      variant: 'danger',
      label: 'hub.authFailed'
    })
    expect(describeHubLinkState('config_invalid', { loaded: true, enabled: true, online: false, disabledKey: 'hub.lanOff', t })).toEqual({
      variant: 'danger',
      label: 'hub.configInvalid'
    })
    expect(describeHubLinkState('failed', { loaded: true, enabled: false, online: false, disabledKey: 'hub.lanOff', t })).toEqual({
      variant: 'danger',
      label: 'hub.failed'
    })
  })

  it('maps every ClientConnectionState truthfully in connectionTone', () => {
    const t = ((k: string) => k) as Parameters<typeof connectionTone>[1]
    expect(connectionTone('connected', t).label).toBe('conn.connected')
    expect(connectionTone('host_offline', t).label).toBe('conn.hostOffline')
    expect(connectionTone('revoked', t).label).toBe('conn.revoked')
    expect(connectionTone('auth_failed', t).label).toBe('conn.authFailed')
    expect(connectionTone('reconnecting', t).label).toBe('conn.reconnecting')
    expect(connectionTone('unknown', t).label).toBe('conn.unknown')
    expect(connectionTone('error', t).label).toBe('conn.error')
  })

  it('clears terminal writable flags immediately on disconnect without dropping sessions', () => {
    useTerminalsStore.setState({
      sessions: [
        {
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          cwd: '/tmp',
          title: 'Term',
          agentMode: 'none',
          agentKind: null,
          status: 'running',
          cols: 80,
          rows: 24,
          createdAtMs: 0,
          updatedAtMs: 0
        }
      ],
      controlBySession: {
        'sess-1': { sessionId: 'sess-1', writable: true, remoteControlled: false, revision: 1 }
      }
    })

    useTerminalsStore.getState().clearAllWritable()
    const state = useTerminalsStore.getState()
    expect(state.sessions).toHaveLength(1)
    expect(state.controlBySession['sess-1']?.writable).toBe(false)
  })

  it('removes the 1500ms fake-green displayConn override in AppShell.tsx', () => {
    const src = readFileSync(join(process.cwd(), 'frontend/app-shell/internal/AppShell.tsx'), 'utf8')
    expect(src).not.toContain('!showReconnectNotice\n      ? { ...conn, state: \'connected\'')
    expect(src).toContain('const displayConn: ConnectionSnapshot = { ...conn, serverInfo: activeServerInfo }')
    expect(src).toContain('useTerminalsStore.getState().clearAllWritable()')
    expect(src).toContain('canMutateHost')
  })
})
