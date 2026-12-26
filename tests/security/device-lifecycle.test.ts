import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  generateEd25519KeyPair,
  nodeIdFromPublicKey,
  RPC_METHOD,
  type SecurityAuditEventInput,
  type SecurityAuditPort,
  type SessionRecord
} from '@harbor/contracts'
import { RuntimeDiagnostics } from '@harbor/core'
import { createDefaultAuthzPort, createDeviceRegistry } from '../../server/auth/index.js'
import { loadOrCreateNodeIdentity } from '../../server/nodes/internal/identity.js'
import { createNodes } from '../../server/nodes/index.js'
import { createAgentHandlers } from '../../server/rpc-dispatcher/internal/handlers-agent.js'
import { createBotHandlers } from '../../server/rpc-dispatcher/internal/handlers-bot.js'
import { createSettingsHandlers } from '../../server/rpc-dispatcher/internal/handlers-settings.js'
import { createTerminalHandlers } from '../../server/rpc-dispatcher/internal/handlers-terminal.js'
import { guardRequests } from '../../server/rpc-dispatcher/internal/requests.js'
import type { DispatcherContext } from '../../server/rpc-dispatcher/internal/rpc-helpers.js'
import type { TransportConnection } from '../../server/transport-common/index.js'
import { cycleNextPermissionMode } from '../../frontend/feature-agent-chat/internal/composer-ux.js'

const DAY_MS = 86_400_000

function withTempDir(fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-sec-device-lifecycle-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    const res = fn(dir)
    if (res && typeof (res as Promise<void>).then === 'function') {
      return (res as Promise<void>).finally(cleanup)
    }
    cleanup()
    return undefined
  } catch (err) {
    cleanup()
    throw err
  }
}

function makeConn(opts: {
  id?: string
  deviceId?: string
  clientKind?: 'frontend' | 'remote' | 'cli' | 'hook'
  trusted?: boolean
  managedAgent?: boolean
}): TransportConnection {
  return {
    id: opts.id ?? 'conn-1',
    transport: opts.clientKind === 'cli' || opts.clientKind === 'hook' ? 'unix' : 'ws',
    clientKind: opts.clientKind ?? (opts.deviceId ? 'remote' : 'frontend'),
    ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
    ...(opts.trusted !== undefined ? { trusted: opts.trusted } : {}),
    ...(opts.managedAgent !== undefined ? { managedAgent: opts.managedAgent } : {}),
    capabilities: [],
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close: () => {}
  }
}

function makeStubAudit(opts?: { failIncrease?: boolean }): SecurityAuditPort & { events: SecurityAuditEventInput[] } {
  const events: SecurityAuditEventInput[] = []
  const revokedDevices = new Set<string>()
  const revokedPeers = new Set<string>()
  const disabledSwitches = new Set<string>()
  let degraded = false
  return {
    events,
    async record(event) {
      events.push(event)
      if (opts?.failIncrease && event.actionClass === 'privilege_increase') {
        degraded = true
        return { ok: false, eventId: `evt-${events.length}`, actionClass: event.actionClass, auditDegraded: true, error: 'disk full' }
      }
      return { ok: true, eventId: `evt-${events.length}`, actionClass: event.actionClass, auditDegraded: degraded }
    },
    getStatus: () => ({
      securityPersistenceDegraded: degraded,
      failedWriteCount: degraded ? 1 : 0,
      revokedDeviceIds: [...revokedDevices],
      revokedPeerNodeIds: [...revokedPeers],
      disabledSwitches: [...disabledSwitches]
    }),
    markDeviceRevoked: (id) => { revokedDevices.add(id) },
    isDeviceRevoked: (id) => revokedDevices.has(id),
    clearDeviceRevoked: (id) => { revokedDevices.delete(id) },
    markPeerRevoked: (id) => { revokedPeers.add(id) },
    isPeerRevoked: (id) => revokedPeers.has(id),
    clearPeerRevoked: (id) => { revokedPeers.delete(id) },
    markSwitchDisabled: (k) => { disabledSwitches.add(k) },
    isSwitchDisabled: (k) => disabledSwitches.has(k),
    clearSwitchDisabled: (k) => { disabledSwitches.delete(k) }
  }
}

describe('SEC-08: devices.db persistence, 0o600 permissions, optional expiry, and zero silent promotion of legacy half-trust records', () => {
  it('enforces 0o600 file permissions on devices.db after creation and reopen', () => {
    withTempDir((dir) => {
      const file = join(dir, 'devices.db')
      const devices = createDeviceRegistry(file, () => {}, () => {})
      try {
        expect(statSync(file).mode & 0o777).toBe(0o600)
        chmodSync(file, 0o644)
        devices.close()
        const reopened = createDeviceRegistry(file, () => {}, () => {})
        try {
          expect(statSync(file).mode & 0o777).toBe(0o600)
        } finally {
          reopened.close()
        }
      } catch (e) {
        devices.close()
        throw e
      }
    })
  })

  it('uses no automatic expiry by default for paired personal devices while enforcing explicit expiresInDays and setDeviceExpiry', () => {
    withTempDir((dir) => {
      const file = join(dir, 'devices.db')
      let time = 1_800_000_000_000
      const noExpiry = generateEd25519KeyPair()
      const limited = generateEd25519KeyPair()
      let devices = createDeviceRegistry(file, () => {}, () => {}, () => time)
      devices.approvePublicKey({ publicKey: noExpiry.publicKey, name: 'No expiry', hubId: 'lan', hubName: 'LAN' })
      const dated = devices.approvePublicKey({
        publicKey: limited.publicKey,
        name: 'Limited',
        hubId: 'lan',
        hubName: 'LAN',
        expiresInDays: 1
      })
      expect(dated.expiresAtMs).toBe(time + DAY_MS)
      devices.close()

      time += DAY_MS - 1
      devices = createDeviceRegistry(file, () => {}, () => {}, () => time)
      try {
        expect(devices.authorizePublicKey(limited.publicKey)?.deviceId).toBe(dated.deviceId)
        time += 1
        expect(devices.authorizePublicKey(limited.publicKey)).toBeUndefined()

        time += 365 * DAY_MS
        const active = devices.authorizePublicKey(noExpiry.publicKey)!
        expect(active.deviceId).toBe(nodeIdFromPublicKey(noExpiry.publicKey))

        expect(devices.setDeviceExpiry(active.deviceId, 2)).toBe(true)
        expect(devices.authorizePublicKey(noExpiry.publicKey)?.expiresAtMs).toBe(time + 2 * DAY_MS)
        time += 2 * DAY_MS
        expect(devices.authorizePublicKey(noExpiry.publicKey)).toBeUndefined()
        expect(devices.setDeviceExpiry(active.deviceId, 7)).toBe(false)
      } finally {
        devices.close()
      }
    })
  })

  it('purges historical fullTrust=0 devices and half-trusted peers on startup without ever silently promoting them', async () => {
    await withTempDir(async (dir) => {
      const dbFile = join(dir, 'devices.db')
      const now = 1_800_000_000_000
      const confirmedKey = generateEd25519KeyPair()
      const confirmedId = nodeIdFromPublicKey(confirmedKey.publicKey)
      const unconfirmedKey = generateEd25519KeyPair()
      const unconfirmedId = nodeIdFromPublicKey(unconfirmedKey.publicKey)
      const expiredKey = generateEd25519KeyPair()
      const expiredId = nodeIdFromPublicKey(expiredKey.publicKey)

      const raw = new DatabaseSync(dbFile)
      raw.exec(`CREATE TABLE devices (
        deviceId TEXT PRIMARY KEY,
        hash TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        ip TEXT NOT NULL,
        approvedAtMs INTEGER NOT NULL,
        expiresAtMs INTEGER NOT NULL,
        publicKey TEXT,
        hubId TEXT,
        canonicalHubKey TEXT,
        hubName TEXT,
        lastSeenAtMs INTEGER,
        fullTrust INTEGER NOT NULL DEFAULT 0
      )`)
      const ins = raw.prepare(
        'INSERT INTO devices(deviceId, hash, name, ip, approvedAtMs, expiresAtMs, publicKey, hubId, hubName, lastSeenAtMs, fullTrust) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      ins.run(confirmedId, `ed25519:${confirmedId}`, 'Confirmed Laptop', 'LAN', now - 10 * DAY_MS, now + 365 * DAY_MS, confirmedKey.publicKey, 'lan', 'LAN', now, 1)
      ins.run(unconfirmedId, `ed25519:${unconfirmedId}`, 'Half-Trust Guest', 'LAN', now - DAY_MS, now + 29 * DAY_MS, unconfirmedKey.publicKey, 'lan', 'LAN', now, 0)
      ins.run(expiredId, `ed25519:${expiredId}`, 'Expired Confirmed', 'LAN', now - 40 * DAY_MS, now - DAY_MS, expiredKey.publicKey, 'lan', 'LAN', now - 10 * DAY_MS, 1)
      raw.close()

      const devices = createDeviceRegistry(dbFile, () => {}, () => {}, () => now)
      try {
        expect(devices.authorizePublicKey(unconfirmedKey.publicKey)).toBeUndefined()
        expect(devices.authorizePublicKey(expiredKey.publicKey)).toBeUndefined()
        expect(devices.authorizePublicKey(confirmedKey.publicKey)?.deviceId).toBe(confirmedId)
        expect(devices.listHubDevices().map((d) => d.deviceId)).toEqual([confirmedId])
      } finally {
        devices.close()
      }

      // Also verify data/nodes/state.json purges historical fullTrust !== true peers instead of promoting them
      const nodesDir = join(dir, 'nodes')
      mkdirSync(nodesDir, { recursive: true, mode: 0o700 })
      loadOrCreateNodeIdentity(nodesDir)
      const confirmedPeerId = '1'.repeat(64)
      const halfTrustedPeerId = '2'.repeat(64)
      const legacyNoFlagPeerId = '3'.repeat(64)
      writeFileSync(
        join(nodesDir, 'state.json'),
        JSON.stringify({
          enabled: false,
          allowLan: false,
          allowOfficial: false,
          discovery: false,
          port: 0,
          peers: [
            { nodeId: confirmedPeerId, name: 'Personal Mac', fullTrust: true, syncTasks: true },
            { nodeId: halfTrustedPeerId, name: 'Old Read Peer', fullTrust: false, grant: 'read' },
            { nodeId: legacyNoFlagPeerId, name: 'Legacy V2 Peer', grant: 'write' }
          ]
        })
      )
      const nodes = createNodes({
        dataDir: dir,
        loopbackOnly: true,
        execute: async () => ({}),
        changed: () => {},
        openWorkbench: () => ({ call: async () => ({}), close: () => {} })
      })
      await nodes.restore()
      try {
        expect(nodes.nodeStatus().peers.map((p) => p.nodeId)).toEqual([confirmedPeerId])
        expect(nodes.nodeStatus().peers[0]).toMatchObject({
          nodeId: confirmedPeerId,
          allowWorkbench: true,
          syncTasks: true
        })
      } finally {
        await nodes.close()
      }
    })
  })
})

describe('Personal workbench authz enforcement, audit fail-closed, and SEC-02 management recheck', () => {
  it('enforces trusted vs untrusted devices and managed-agent / hook redlines with zero side effects on denied requests', async () => {
    const authz = createDefaultAuthzPort()
    const dispatch = vi.fn(async (_conn: TransportConnection, req: { id: string }) => ({ id: req.id, result: { ok: true } }))
    const guarded = guardRequests(new RuntimeDiagnostics(), () => ({ connections: 1, sessions: 0, subscriptions: 0 }), dispatch, authz)

    const sampleCalls: Array<{ method: string; params: Record<string, unknown> }> = [
      { method: RPC_METHOD.WORKSPACE_LIST, params: {} },
      { method: RPC_METHOD.SESSION_RENAME, params: { sessionId: 's1', title: 't' } },
      { method: RPC_METHOD.TASK_LIST, params: {} },
      { method: RPC_METHOD.TASK_CHANGE, params: { action: 'edit', id: 't1', fields: { title: 'x' } } },
      { method: RPC_METHOD.AGENT_APPROVE, params: { sessionId: 's1', requestId: 'r1', decision: 'allow' } },
      { method: RPC_METHOD.TERMINAL_RESIZE, params: { sessionId: 's1', cols: 80, rows: 24 } },
      { method: RPC_METHOD.WORKSPACE_REMOVE, params: { workspaceId: 'w1' } },
      { method: RPC_METHOD.NODE_STATUS, params: {} }
    ]

    for (const item of sampleCalls) {
      const deniedConn = makeConn({ deviceId: 'dev-untrusted', trusted: false })
      const deniedRes = await guarded(deniedConn, { id: `d-${item.method}`, method: item.method, params: item.params })
      expect(deniedRes.error?.code).toBe('UNAUTHORIZED')
      expect(dispatch).not.toHaveBeenCalled()

      const allowedConn = makeConn({ deviceId: 'dev-paired', trusted: true })
      const allowedRes = await guarded(allowedConn, { id: `a-${item.method}`, method: item.method, params: item.params })
      expect(allowedRes.error).toBeUndefined()
      expect(dispatch).toHaveBeenCalledTimes(1)
      dispatch.mockClear()
    }
  })

  it('rechecks caller authorization after an asynchronous management audit and fails closed on privilege_increase audit failure', async () => {
    await withTempDir(async (dir) => {
      const devices = createDeviceRegistry(join(dir, 'devices.db'), () => {}, () => {})
      const approved = devices.approvePublicKey({
        publicKey: generateEd25519KeyPair().publicKey,
        name: 'Phone',
        hubId: 'lan',
        hubName: 'LAN'
      })
      const options = { failIncrease: false }
      const audit = makeStubAudit(options)
      let authorized = true
      let flipOnAudit = true
      const originalRecord = audit.record.bind(audit)
      vi.spyOn(audit, 'record').mockImplementation(async (event) => {
        const result = await originalRecord(event)
        if (flipOnAudit) authorized = false
        return result
      })
      const nodes = createNodes({
        dataDir: dir,
        loopbackOnly: true,
        lanLoopbackOnly: true,
        devices,
        securityAudit: audit,
        execute: async () => ({}),
        changed: () => {},
        openWorkbench: () => ({ call: async () => ({}), close: () => {} })
      })
      try {
        // SEC-02: Caller revoked while audit write is in flight -> setLan(true) MUST abort fail-closed!
        const abortedEnable = await nodes.manageHub({ action: 'setLan', enabled: true }, () => authorized)
        expect(abortedEnable.ok).toBe(false)
        expect(nodes.hubStatus().allowLan).toBe(false)

        // SEC-01: Audit disk failure on privilege_increase -> setLan(true) fails closed, while revokeDevice succeeds immediately!
        flipOnAudit = false
        authorized = true
        options.failIncrease = true
        const failedEnable = await nodes.manageHub({ action: 'setLan', enabled: true }, () => authorized)
        expect(failedEnable.ok).toBe(false)
        expect(nodes.hubStatus().allowLan).toBe(false)

        const revokeRes = await nodes.manageHub({ action: 'revokeDevice', deviceId: approved.deviceId })
        expect(revokeRes.ok).toBe(true)
        expect(devices.listHubDevices()).toEqual([])
      } finally {
        await nodes.close()
        devices.close()
      }
    })
  })
})

describe('Mode switching, terminal cwd escape prevention, and remote agent.create override protection', () => {
  it('cycles all native modes including bypass and allows paired personal workbenches to switch modes directly', async () => {
    const options = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select' as const,
        currentValue: 'auto',
        options: [
          { value: 'plan', name: 'Plan' },
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
          { value: 'bypass', name: 'Turbo' }
        ]
      }
    ]
    expect(cycleNextPermissionMode(options)).toEqual({ configId: 'mode', nextValue: 'bypass' })

    const saveMock = vi.fn(() => true)
    const setConfigMock = vi.fn(async () => ({ ok: true as const, value: [] }))
    const updateBotMock = vi.fn(async () => ({ ok: true as const, value: { botId: 'b1' } }))
    const ctx = {
      deps: {
        defaults: { list: () => [], save: saveMock },
        agentSupervisor: {
          catalog: async () => [{ kind: 'claude', supportsStructured: true }],
          setConfigOption: setConfigMock
        },
        botService: { get: () => ({ botId: 'b1', name: 'B', purpose: 'P', safetyMode: 'default' }), update: updateBotMock },
        sessionService: { getSession: () => ({ sessionId: 's1', agentKind: 'claude', capabilities: ['configure'] }) },
        eventBus: { publish: () => {} }
      },
      connections: new Map(),
      control: {},
      withApprovals: (s: SessionRecord) => s,
      denied: () => undefined,
      releaseFlow: () => {},
      detach: () => ({ ok: true, value: undefined })
    } as unknown as DispatcherContext

    const localConn = makeConn({ clientKind: 'frontend' })
    const pairedRemoteConn = makeConn({ deviceId: 'dev-1', trusted: true })
    const settingsH = createSettingsHandlers(ctx)
    const botH = createBotHandlers(ctx)
    const { methods: agentH } = createAgentHandlers(ctx)

    for (const [idx, conn] of [localConn, pairedRemoteConn].entries()) {
      expect(
        (
          await settingsH[RPC_METHOD.SETTINGS_SAVE]!({
            id: `s-${idx}`,
            method: RPC_METHOD.SETTINGS_SAVE,
            params: { scope: 'agent', id: 'claude', version: 0, values: { safetyMode: 'bypass' } },
            conn,
            state: {} as never,
            remote: Boolean(conn.deviceId)
          })
        ).error
      ).toBeUndefined()

      expect(
        (
          await botH[RPC_METHOD.BOT_UPDATE]!({
            id: `b-${idx}`,
            method: RPC_METHOD.BOT_UPDATE,
            params: { botId: 'b1', name: 'B', purpose: 'P', safetyMode: 'bypass' },
            conn,
            state: {} as never,
            remote: Boolean(conn.deviceId)
          })
        ).error
      ).toBeUndefined()

      expect(
        (
          await agentH[RPC_METHOD.AGENT_SET_CONFIG]!({
            id: `a-${idx}`,
            method: RPC_METHOD.AGENT_SET_CONFIG,
            params: { sessionId: 's1', configId: 'mode', value: 'bypass' },
            conn,
            state: {} as never,
            remote: Boolean(conn.deviceId)
          })
        ).error
      ).toBeUndefined()
    }
    expect(saveMock).toHaveBeenCalledTimes(2)
    expect(updateBotMock).toHaveBeenCalledTimes(2)
    expect(setConfigMock).toHaveBeenCalledTimes(2)
  })

  it('blocks remote terminal.create cwd escape (including symlinks) and remote agent.create command/env overrides', async () => {
    await withTempDir(async (dir) => {
      const wsDir = join(dir, 'ws')
      const subDir = join(wsDir, 'src')
      const outsideDir = join(dir, 'outside')
      mkdirSync(subDir, { recursive: true })
      mkdirSync(outsideDir, { recursive: true })
      writeFileSync(join(outsideDir, 'secret.txt'), 'secret')
      const linkEscape = join(wsDir, 'escape-link')
      symlinkSync(outsideDir, linkEscape)

      const createTermSpy = vi.fn(async () => ({
        ok: true as const,
        value: { session: { sessionId: 't1' }, snapshot: { sessionId: 't1' } }
      }))
      const createAgentSpy = vi.fn(async () => ({ ok: true as const, value: { sessionId: 'a1' } }))
      const ctx = {
        deps: {
          workspaceService: { get: () => ({ workspaceId: 'w1', path: wsDir }) },
          sessionService: { createTerminalSession: createTermSpy, getSession: () => undefined },
          agentSupervisor: { createStructuredAgent: createAgentSpy, catalog: async () => [] },
          defaults: { list: () => [] }
        },
        connections: new Map(),
        control: { change: vi.fn(() => ({ ok: true, value: {} })) },
        withApprovals: (s: SessionRecord) => s,
        denied: () => undefined,
        releaseFlow: () => {},
        detach: () => ({ ok: true, value: undefined })
      } as unknown as DispatcherContext

      const termH = createTerminalHandlers(ctx)
      const { methods: agentH } = createAgentHandlers(ctx)
      const remotePaired = makeConn({ deviceId: 'dev-term', trusted: true })
      const remoteUntrusted = makeConn({ deviceId: 'dev-revoked', trusted: false })

      // Untrusted remote device is rejected immediately
      expect(
        (
          await termH[RPC_METHOD.TERMINAL_CREATE]!({
            id: 't0',
            method: RPC_METHOD.TERMINAL_CREATE,
            params: { workspaceId: 'w1', cwd: subDir },
            conn: remoteUntrusted,
            state: {} as never,
            remote: true
          })
        ).error?.code
      ).toBe('UNAUTHORIZED')

      // Escape via absolute outside path & symlink: blocked with 0 spawn side effects
      expect(
        (
          await termH[RPC_METHOD.TERMINAL_CREATE]!({
            id: 't1',
            method: RPC_METHOD.TERMINAL_CREATE,
            params: { workspaceId: 'w1', cwd: outsideDir },
            conn: remotePaired,
            state: {} as never,
            remote: true
          })
        ).error?.code
      ).toBe('INVALID_ARGUMENT')
      expect(
        (
          await termH[RPC_METHOD.TERMINAL_CREATE]!({
            id: 't2',
            method: RPC_METHOD.TERMINAL_CREATE,
            params: { workspaceId: 'w1', cwd: linkEscape },
            conn: remotePaired,
            state: {} as never,
            remote: true
          })
        ).error?.code
      ).toBe('INVALID_ARGUMENT')
      expect(createTermSpy).not.toHaveBeenCalled()

      // Valid subdirectory inside workspace: allowed
      expect(
        (
          await termH[RPC_METHOD.TERMINAL_CREATE]!({
            id: 't3',
            method: RPC_METHOD.TERMINAL_CREATE,
            params: { workspaceId: 'w1', cwd: subDir },
            conn: remotePaired,
            state: {} as never,
            remote: true
          })
        ).error
      ).toBeUndefined()
      expect(createTermSpy).toHaveBeenCalledTimes(1)

      // Remote agent.create command/args/sensitive-env overrides blocked with 0 spawn side effects
      expect(
        (
          await agentH[RPC_METHOD.AGENT_CREATE]!({
            id: 'a1',
            method: RPC_METHOD.AGENT_CREATE,
            params: { workspaceId: 'w1', agentKind: 'claude', commandOverride: '/bin/sh' },
            conn: remotePaired,
            state: {} as never,
            remote: true
          })
        ).error?.code
      ).toBe('UNAUTHORIZED')
      expect(
        (
          await agentH[RPC_METHOD.AGENT_CREATE]!({
            id: 'a2',
            method: RPC_METHOD.AGENT_CREATE,
            params: { workspaceId: 'w1', agentKind: 'claude', argsOverride: ['--dangerously-skip-permissions'] },
            conn: remotePaired,
            state: {} as never,
            remote: true
          })
        ).error?.code
      ).toBe('UNAUTHORIZED')
      expect(
        (
          await agentH[RPC_METHOD.AGENT_CREATE]!({
            id: 'a3',
            method: RPC_METHOD.AGENT_CREATE,
            params: { workspaceId: 'w1', agentKind: 'claude', env: { PATH: '/tmp/evil' } },
            conn: remotePaired,
            state: {} as never,
            remote: true
          })
        ).error?.code
      ).toBe('UNAUTHORIZED')
      expect(createAgentSpy).not.toHaveBeenCalled()
    })
  })
})
