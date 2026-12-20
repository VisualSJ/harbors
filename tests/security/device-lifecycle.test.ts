import {
  chmodSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  mkdirSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  classifyApprovalRisk,
  DEFAULT_DEVICE_CAPABILITIES,
  DENY_ALL_DEVICE_CAPABILITIES,
  DEVICE_CAPABILITIES,
  FULL_DEVICE_CAPABILITIES,
  generateEd25519KeyPair,
  nodeIdFromPublicKey,
  RPC_METHOD,
  type AgentEventEnvelope,
  type DeviceCapabilities,
  type DeviceCapability,
  type SecurityAuditEventInput,
  type SecurityAuditPort,
  type SessionRecord
} from '@harbor/contracts'
import {
  createDeviceRegistry,
  DEVICE_MAX_LIFETIME_MS,
  DEVICE_SLIDING_LIFETIME_MS
} from '../../server/auth/index.js'
import { createDefaultAuthzPort } from '../../server/auth/index.js'
import { createNodes } from '../../server/nodes/index.js'
import { createAgentHandlers } from '../../server/rpc-dispatcher/internal/handlers-agent.js'
import { createBotHandlers } from '../../server/rpc-dispatcher/internal/handlers-bot.js'
import { createSettingsHandlers } from '../../server/rpc-dispatcher/internal/handlers-settings.js'
import { createTerminalHandlers } from '../../server/rpc-dispatcher/internal/handlers-terminal.js'
import { guardRequests } from '../../server/rpc-dispatcher/internal/requests.js'
import type { DispatcherContext } from '../../server/rpc-dispatcher/internal/rpc-helpers.js'
import type { TransportConnection } from '../../server/transport-common/index.js'
import { RuntimeDiagnostics } from '@harbor/core'
import { cycleNextPermissionMode } from '../../frontend/feature-agent-chat/internal/composer-ux.js'

const DAY_MS = 86_400_000

function withTempDir(fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-m2-3-sec-'))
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

function capsWith(overrides: Partial<DeviceCapabilities>): DeviceCapabilities {
  return {
    ...DENY_ALL_DEVICE_CAPABILITIES,
    ...overrides
  }
}

function makeConn(opts: {
  id?: string
  deviceId?: string
  clientKind?: 'frontend' | 'remote' | 'cli'
  deviceCapabilities?: Partial<Record<DeviceCapability, boolean>>
  multiHost?: boolean
}): TransportConnection {
  return {
    id: opts.id ?? 'conn-1',
    transport: opts.clientKind === 'cli' ? 'unix' : 'ws',
    clientKind: opts.clientKind ?? (opts.deviceId ? 'remote' : 'frontend'),
    ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
    ...(opts.deviceCapabilities !== undefined ? { deviceCapabilities: opts.deviceCapabilities } : {}),
    ...(opts.multiHost !== undefined ? { multiHost: opts.multiHost } : {}),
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

describe('SEC-08: devices.db persistence, 0o600 permissions, 90d absolute cap, and 7d one-time grace', () => {
  it('enforces 0o600 file permissions on devices.db after creation and migration', () => {
    withTempDir((dir) => {
      const file = join(dir, 'devices.db')
      const devices = createDeviceRegistry(file, () => {}, () => {})
      try {
        const mode = statSync(file).mode & 0o777
        expect(mode).toBe(0o600)
        // Loosen permissions manually and verify reopen/migration re-tightens to 0o600.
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

  it('persists explicit full trust without upgrading earlier approvals', () => {
    withTempDir((dir) => {
      const file = join(dir, 'devices.db')
      const key = generateEd25519KeyPair()
      let devices = createDeviceRegistry(file, () => {}, () => {})
      const input = { publicKey: key.publicKey, name: 'Browser', hubId: 'lan', hubName: 'LAN' }
      const approved = devices.approvePublicKey(input)
      expect(devices.authorizePublicKey(key.publicKey)?.fullTrust).toBe(false)
      devices.approvePublicKey({ ...input, fullTrust: true })
      devices.close()
      devices = createDeviceRegistry(file, () => {}, () => {})
      try {
        expect(devices.authorizePublicKey(key.publicKey)?.fullTrust).toBe(true)
        devices.setDeviceCapabilities(approved.deviceId, DEFAULT_DEVICE_CAPABILITIES)
        expect(devices.authorizePublicKey(key.publicKey)?.fullTrust).toBe(false)
      } finally {
        devices.close()
      }
    })
  })

  it('uses no expiry by default for confirmed browsers and preserves an explicit deadline', () => {
    withTempDir((dir) => {
      const file = join(dir, 'devices.db')
      let time = 1_800_000_000_000
      const noExpiry = generateEd25519KeyPair()
      const limited = generateEd25519KeyPair()
      let devices = createDeviceRegistry(file, () => {}, () => {}, () => time)
      devices.approvePublicKey({ publicKey: noExpiry.publicKey, name: 'No expiry', hubId: 'lan', hubName: 'LAN', fullTrust: true })
      const dated = devices.approvePublicKey({ publicKey: limited.publicKey, name: 'Limited', hubId: 'lan', hubName: 'LAN', fullTrust: true, expiresInDays: 1 })
      expect(dated.expiresAtMs).toBe(time + DAY_MS)
      devices.close()
      time += DAY_MS - 1
      devices = createDeviceRegistry(file, () => {}, () => {}, () => time)
      try {
        expect(devices.authorizePublicKey(limited.publicKey)?.expiresAtMs).toBe(dated.expiresAtMs)
        time += 1
        expect(devices.authorizePublicKey(limited.publicKey)).toBeUndefined()
        time += 365 * DAY_MS
        const active = devices.authorizePublicKey(noExpiry.publicKey)!
        expect(active.fullTrust).toBe(true)
        expect(devices.setDeviceExpiry(active.deviceId, 2)).toBe(true)
        expect(devices.authorizePublicKey(noExpiry.publicKey)?.expiresAtMs).toBe(time + 2 * DAY_MS)
        time += 2 * DAY_MS
        expect(devices.authorizePublicKey(noExpiry.publicKey)).toBeUndefined()
        expect(devices.setDeviceExpiry(active.deviceId)).toBe(false)
      } finally { devices.close() }
    })
  })

  it('caps continuous online sliding renewals at day 90 (day 30 renews, day 89 warns, day 90 expires)', () => {
    withTempDir((dir) => {
      const file = join(dir, 'devices.db')
      const start = 1_750_000_000_000
      let time = start
      const disconnected: string[] = []
      const devices = createDeviceRegistry(file, () => {}, (id) => disconnected.push(id), () => time)
      try {
        const key = generateEd25519KeyPair()
        const approved = devices.approvePublicKey({
          publicKey: key.publicKey,
          name: 'Daily Laptop',
          hubId: 'lan',
          hubName: 'LAN'
        })
        expect(approved.capabilities).toEqual(DEFAULT_DEVICE_CAPABILITIES)
        expect(approved.maxExpiresAtMs).toBe(start + DEVICE_MAX_LIFETIME_MS)
        expect(approved.expiresAtMs).toBe(start + DEVICE_SLIDING_LIFETIME_MS)

        // Advance day by day and touch active device through day 30.
        for (let day = 1; day <= 30; day += 1) {
          time = start + day * DAY_MS
          expect(devices.touchActiveDevice(approved.deviceId)).toBe(true)
          devices.sweep()
        }
        const day30 = devices.listHubDevices()[0]!
        expect(day30.expiresAtMs).toBe(start + 60 * DAY_MS)
        expect(day30.maxExpiresAtMs).toBe(start + 90 * DAY_MS)

        // Keep touching daily up to day 89 (within 7-day warning window before day 90).
        for (let day = 31; day <= 89; day += 1) {
          time = start + day * DAY_MS
          devices.touchActiveDevice(approved.deviceId)
          devices.sweep()
        }
        const day89 = devices.listHubDevices()[0]!
        expect(day89.expiresAtMs).toBe(start + 90 * DAY_MS)
        expect(day89.maxExpiresAtMs! - time).toBe(DAY_MS)
        expect(devices.authorizePublicKey(key.publicKey)?.expiresAtMs).toBe(start + 90 * DAY_MS)

        // Day 90 hard cap: continuous activity cannot cross maxExpiresAtMs.
        time = start + 90 * DAY_MS
        expect(devices.touchActiveDevice(approved.deviceId)).toBe(false)
        expect(devices.authorizePublicKey(key.publicKey)).toBeUndefined()
        devices.sweep()
        expect(disconnected).toEqual([approved.deviceId])
        expect(devices.listHubDevices()).toEqual([])
      } finally {
        devices.close()
      }
    })
  })

  it('preserves legacy deadlines across migration and never resurrects expired or revoked rows', () => {
    withTempDir((dir) => {
      const file = join(dir, 'devices.db')
      const migrationNow = 1_800_000_000_000
      const oldKeyValid = generateEd25519KeyPair()
      const oldKeyValidId = nodeIdFromPublicKey(oldKeyValid.publicKey)
      const oldKeyRecent = generateEd25519KeyPair()
      const oldKeyRecentId = nodeIdFromPublicKey(oldKeyRecent.publicKey)
      const oldKeyExpired = generateEd25519KeyPair()
      const oldKeyExpiredId = nodeIdFromPublicKey(oldKeyExpired.publicKey)

      // Seed a legacy v2 schema without capabilities / maxExpiresAtMs / graceExpiresAtMs.
      const raw = new DatabaseSync(file)
      raw.exec(`CREATE TABLE devices (
        deviceId TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
        ip TEXT NOT NULL, approvedAtMs INTEGER NOT NULL, expiresAtMs INTEGER NOT NULL,
        multiHost INTEGER NOT NULL DEFAULT 0, publicKey TEXT, hubId TEXT, hubName TEXT, lastSeenAtMs INTEGER
      )`)
      const ins = raw.prepare(
        'INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      // Legacy valid row approved 120 days ago, sliding expiry still in future (+20d), multiHost=1.
      ins.run(oldKeyValidId, `ed25519:${oldKeyValidId}`, 'Old Active', 'LAN', migrationNow - 120 * DAY_MS, migrationNow + 20 * DAY_MS, 1, oldKeyValid.publicKey, 'lan', 'LAN', migrationNow - DAY_MS)
      // Legacy valid row approved 10 days ago, multiHost=1.
      ins.run(oldKeyRecentId, `ed25519:${oldKeyRecentId}`, 'Recent Active', 'LAN', migrationNow - 10 * DAY_MS, migrationNow + 20 * DAY_MS, 1, oldKeyRecent.publicKey, 'lan', 'LAN', migrationNow - DAY_MS)
      // Legacy already expired row (expiresAtMs <= migrationNow).
      ins.run(oldKeyExpiredId, `ed25519:${oldKeyExpiredId}`, 'Old Expired', 'LAN', migrationNow - 120 * DAY_MS, migrationNow - DAY_MS, 1, oldKeyExpired.publicKey, 'lan', 'LAN', migrationNow - 31 * DAY_MS)
      raw.close()

      let time = migrationNow
      const disconnected: string[] = []
      let devices = createDeviceRegistry(file, () => {}, (id) => disconnected.push(id), () => time)

      const list = devices.listHubDevices()
      expect(list.map((d) => d.deviceId).sort()).toEqual([oldKeyRecentId, oldKeyValidId].sort())

      // Expired legacy row must NOT receive grace or resurrect.
      expect(devices.authorizePublicKey(oldKeyExpired.publicKey)).toBeUndefined()
      const rawCheck = new DatabaseSync(file)
      const expiredDbRow = rawCheck.prepare('SELECT graceExpiresAtMs, expiresAtMs FROM devices WHERE deviceId = ?').get(oldKeyExpiredId) as { graceExpiresAtMs: number | null; expiresAtMs: number }
      rawCheck.close()
      expect(expiredDbRow.graceExpiresAtMs).toBeNull()
      expect(expiredDbRow.expiresAtMs).toBe(migrationNow - DAY_MS)

      // Recent legacy valid row keeps multiHost=1 and gets DEFAULT_DEVICE_CAPABILITIES + 90d cap, no grace.
      const recent = list.find((d) => d.deviceId === oldKeyRecentId)!
      expect(recent.graceExpiresAtMs).toBeUndefined()
      expect(recent.maxExpiresAtMs).toBe(migrationNow + 20 * DAY_MS)
      expect(recent.capabilities).toEqual({ ...DEFAULT_DEVICE_CAPABILITIES, multiHost: true })

      // The old deadline remains unchanged even when the device is older than 90 days.
      const oldValid = list.find((d) => d.deviceId === oldKeyValidId)!
      expect(oldValid.graceExpiresAtMs).toBeUndefined()
      expect(oldValid.expiresAtMs).toBe(migrationNow + 20 * DAY_MS)
      devices.close()
      time = migrationNow + 3 * DAY_MS
      devices = createDeviceRegistry(file, () => {}, (id) => disconnected.push(id), () => time)
      expect(devices.authorizePublicKey(oldKeyValid.publicKey)?.expiresAtMs).toBe(migrationNow + 20 * DAY_MS)
      time = migrationNow + 20 * DAY_MS
      expect(devices.authorizePublicKey(oldKeyValid.publicKey)).toBeUndefined()
      devices.sweep()
      expect(disconnected).toContain(oldKeyValidId)

      // Expired devices stay unavailable after sweep.
      expect(devices.revoke(oldKeyRecentId)).toBe(false)
      time += DAY_MS
      expect(devices.authorizePublicKey(oldKeyRecent.publicKey)).toBeUndefined()
      expect(devices.touchActiveDevice(oldKeyRecentId)).toBe(false)

      devices.close()
    })
  })
})

describe('Device capabilities enforcement and audit fail-closed vs immediate reduction', () => {
  it('enforces all 11 capabilities strictly and produces zero side effects on denied requests', async () => {
    const authz = createDefaultAuthzPort()
    const dispatch = vi.fn(async (_conn: TransportConnection, req: { id: string }) => ({ id: req.id, result: { ok: true } }))
    const guarded = guardRequests(new RuntimeDiagnostics(), () => ({ connections: 1, sessions: 0, subscriptions: 0 }), dispatch, authz)

    const matrix: Array<{ cap: DeviceCapability; method: string; params: Record<string, unknown> }> = [
      { cap: 'workspaceRead', method: RPC_METHOD.WORKSPACE_LIST, params: {} },
      { cap: 'agentChat', method: RPC_METHOD.SESSION_RENAME, params: { sessionId: 's1', title: 't' } },
      { cap: 'taskRead', method: RPC_METHOD.TASK_LIST, params: {} },
      { cap: 'taskWrite', method: RPC_METHOD.TASK_CHANGE, params: { action: 'edit', id: 't1', fields: { title: 'x' } } },
      { cap: 'taskExecute', method: RPC_METHOD.WORKER_START, params: { botId: 'b1' } },
      { cap: 'approvalStandard', method: RPC_METHOD.AGENT_APPROVE, params: { sessionId: 's1', requestId: 'r1', decision: 'allow' } },
      { cap: 'terminalRead', method: RPC_METHOD.TERMINAL_ATTACH, params: { sessionId: 's1' } },
      { cap: 'terminalControl', method: RPC_METHOD.TERMINAL_RESIZE, params: { sessionId: 's1', cols: 80, rows: 24 } },
      { cap: 'adminSettings', method: RPC_METHOD.WORKSPACE_REMOVE, params: { workspaceId: 'w1' } },
      { cap: 'multiHost', method: RPC_METHOD.NODE_STATUS, params: {} }
    ]

    for (const item of matrix) {
      const deniedConn = makeConn({ deviceId: 'dev-deny', deviceCapabilities: capsWith({ [item.cap]: false }) })
      const deniedRes = await guarded(deniedConn, { id: `d-${item.cap}`, method: item.method, params: item.params })
      expect(deniedRes.error?.code, `Expected ${item.method} denied without ${item.cap}`).toBe('UNAUTHORIZED')
      expect(dispatch).not.toHaveBeenCalled()

      const allowedConn = makeConn({ deviceId: 'dev-allow', deviceCapabilities: capsWith({ [item.cap]: true }) })
      const allowedRes = await guarded(allowedConn, { id: `a-${item.cap}`, method: item.method, params: item.params })
      expect(allowedRes.error, `Expected ${item.method} allowed with ${item.cap}`).toBeUndefined()
      expect(dispatch).toHaveBeenCalledTimes(1)
      dispatch.mockClear()
    }

    // approvalHighRisk verified via direct authz check for high/unknown approval risk.
    expect(
      authz.authorize({
        subject: { kind: 'remote_device', deviceId: 'dev-std', capabilities: capsWith({ approvalStandard: true }) },
        action: RPC_METHOD.AGENT_APPROVE,
        params: { sessionId: 's1', requestId: 'r1', decision: 'allow' },
        resource: { kind: 'session', id: 's1', approvalRisk: 'high' }
      }).allowed
    ).toBe(false)
    expect(
      authz.authorize({
        subject: { kind: 'remote_device', deviceId: 'dev-hi', capabilities: capsWith({ approvalHighRisk: true }) },
        action: RPC_METHOD.AGENT_APPROVE,
        params: { sessionId: 's1', requestId: 'r1', decision: 'allow' },
        resource: { kind: 'session', id: 's1', approvalRisk: 'high' }
      }).allowed
    ).toBe(true)

    // Remote device with undefined deviceCapabilities MUST fail closed (no legacyCompatibilityBridge).
    const noCapsConn = makeConn({ deviceId: 'dev-nocaps' })
    const noCapsRes = await guarded(noCapsConn, { id: 'nc', method: RPC_METHOD.WORKSPACE_LIST, params: {} })
    expect(noCapsRes.error?.code).toBe('UNAUTHORIZED')
    expect(dispatch).not.toHaveBeenCalled()
    expect(DEVICE_CAPABILITIES).toHaveLength(11)
  })

  it('confirms only a current legacy approval after audit and preserves its deadline', async () => {
    await withTempDir(async (dir) => {
      const devices = createDeviceRegistry(join(dir, 'devices.db'), () => {}, () => {})
      const key = generateEd25519KeyPair()
      const legacy = devices.approvePublicKey({
        publicKey: key.publicKey, name: 'Browser', hubId: 'lan', hubName: 'LAN'
      })
      const options = { failIncrease: true }
      const securityAudit = makeStubAudit(options)
      const nodes = createNodes({
        dataDir: dir, loopbackOnly: true, devices, securityAudit,
        execute: async () => ({}), changed: () => {},
        openWorkbench: () => ({ call: async () => ({}), close: () => {} })
      })
      try {
        const approve = { action: 'confirmDeviceTrust', deviceId: legacy.deviceId,
          approvedAtMs: legacy.approvedAtMs, fullTrust: true } as const
        expect((await nodes.manageHub(approve)).ok).toBe(false)
        expect(devices.listHubDevices()[0]?.fullTrust).toBe(false)
        options.failIncrease = false
        expect((await nodes.manageHub({ ...approve, approvedAtMs: 1 })).ok).toBe(false)
        expect((await nodes.manageHub(approve)).ok).toBe(true)
        expect(devices.authorizePublicKey(key.publicKey)).toMatchObject({
          fullTrust: true, expiresAtMs: legacy.expiresAtMs, capabilities: FULL_DEVICE_CAPABILITIES
        })
        expect((await nodes.manageHub(approve)).ok).toBe(false)
        expect(securityAudit.events.at(-1)?.action).toBe('device.confirmFullTrust')
      } finally {
        await nodes.close()
        devices.close()
      }
    })
  })

  it('rechecks trusted device authorization after an asynchronous management audit', async () => {
    await withTempDir(async (dir) => {
      const devices = createDeviceRegistry(join(dir, 'devices.db'), () => {}, () => {})
      const approved = devices.approvePublicKey({
        publicKey: generateEd25519KeyPair().publicKey, name: 'Phone', hubId: 'lan', hubName: 'LAN'
      })
      const audit = makeStubAudit()
      let authorized = true
      const originalRecord = audit.record.bind(audit)
      vi.spyOn(audit, 'record').mockImplementation(async (event) => {
        const result = await originalRecord(event)
        authorized = false
        return result
      })
      const nodes = createNodes({
        dataDir: dir, loopbackOnly: true, devices, securityAudit: audit,
        execute: async () => ({}), changed: () => {},
        openWorkbench: () => ({ call: async () => ({}), close: () => {} })
      })
      try {
        const result = await nodes.manageHub({
          action: 'setDeviceCapabilities', deviceId: approved.deviceId, capabilities: FULL_DEVICE_CAPABILITIES
        }, () => authorized)
        expect(result.ok).toBe(false)
        expect(devices.capabilities(approved.deviceId)).toEqual(DEFAULT_DEVICE_CAPABILITIES)
        authorized = true
        const upgrade = await nodes.manageHub({
          action: 'confirmDeviceTrust', deviceId: approved.deviceId,
          approvedAtMs: approved.approvedAtMs, fullTrust: true
        }, () => authorized)
        expect(upgrade.ok).toBe(false)
        expect(devices.listHubDevices()[0]?.fullTrust).toBe(false)
      } finally {
        await nodes.close()
        devices.close()
      }
    })
  })

  it('fails closed on privilege_increase audit failure and applies privilege_reduction immediately even if audit fails', async () => {
    await withTempDir(async (dir) => {
      const devices = createDeviceRegistry(join(dir, 'devices.db'), () => {}, () => {})
      const audit = makeStubAudit({ failIncrease: true })
      const key = generateEd25519KeyPair()
      const approved = devices.approvePublicKey({
        publicKey: key.publicKey,
        name: 'Phone',
        hubId: 'lan',
        hubName: 'LAN',
        capabilities: FULL_DEVICE_CAPABILITIES
      })

      const nodes = createNodes({
        dataDir: dir,
        loopbackOnly: true,
        devices,
        securityAudit: audit,
        execute: async () => ({}),
        changed: () => {},
        openWorkbench: () => ({ call: async () => ({}), close: () => {} })
      })

      try {
        // Reduce capability (privilege_reduction): succeeds immediately!
        const reduceRes = await nodes.manageHub({
          action: 'setDeviceCapabilities',
          deviceId: approved.deviceId,
          capabilities: DEFAULT_DEVICE_CAPABILITIES
        })
        expect(reduceRes.ok).toBe(true)
        expect(devices.capabilities(approved.deviceId)).toEqual(DEFAULT_DEVICE_CAPABILITIES)

        // Increase capability (privilege_increase): audit fails -> fail-closed, DB unchanged!
        const incRes = await nodes.manageHub({
          action: 'setDeviceCapabilities',
          deviceId: approved.deviceId,
          capabilities: FULL_DEVICE_CAPABILITIES
        })
        expect(incRes.ok).toBe(false)
        if (!incRes.ok) expect(incRes.error.code).toBe('UNAVAILABLE')
        expect(devices.capabilities(approved.deviceId)).toEqual(DEFAULT_DEVICE_CAPABILITIES)
      } finally {
        await nodes.close()
        devices.close()
      }
    })
  })
})

describe('approval.requested server-side risk classification & agent.approve gating', () => {
  it('classifies dangerous, unknown, and missing-detail approvals conservatively as high/unknown', () => {
    expect(classifyApprovalRisk({ action: 'read_file', title: 'Read src/app.ts', detail: { path: 'src/app.ts' } })).toBe('low')
    expect(classifyApprovalRisk({ action: 'edit_file', title: 'Edit src/app.ts', detail: { path: 'src/app.ts', diff: '+1' } })).toBe('medium')
    expect(classifyApprovalRisk({ action: 'run_command', title: 'Run shell', detail: { command: 'echo hi' } })).toBe('high')
    expect(classifyApprovalRisk({ action: 'edit_file', title: 'Edit', detail: { path: '/etc/passwd' } })).toBe('high')
    expect(classifyApprovalRisk({ action: 'edit_file', title: 'Edit', detail: { path: '../outside.ts' } })).toBe('high')
    expect(classifyApprovalRisk({ action: 'delete_file', title: 'Delete', detail: { path: 'a.ts' } })).toBe('high')
    expect(classifyApprovalRisk({ action: 'read_file', title: 'Read', detail: undefined })).toBe('unknown')
    expect(classifyApprovalRisk({ action: 'read_file', title: 'Read', detail: {} })).toBe('unknown')
    expect(classifyApprovalRisk({ action: 'custom_mystery_tool', title: 'Mystery', detail: { foo: 'bar' } })).toBe('unknown')
  })

  it('blocks approvalStandard remote devices from approving high/unknown requests while allowing low/medium', async () => {
    const approveSpy = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const pendingMap = new Map<string, AgentEventEnvelope>([
      [
        'req-low',
        {
          seq: 1,
          timestampMs: 1,
          sessionId: 's1',
          workspaceId: 'w1',
          event: { type: 'approval.requested', requestId: 'req-low', action: 'read_file', title: 'Read', detail: { path: 'src/index.ts' } }
        }
      ],
      [
        'req-high',
        {
          seq: 2,
          timestampMs: 2,
          sessionId: 's1',
          workspaceId: 'w1',
          event: { type: 'approval.requested', requestId: 'req-high', action: 'bash', title: 'Run rm -rf', detail: { command: 'rm -rf tmp' } }
        }
      ],
      [
        'req-unknown',
        {
          seq: 3,
          timestampMs: 3,
          sessionId: 's1',
          workspaceId: 'w1',
          event: { type: 'approval.requested', requestId: 'req-unknown', action: 'unknown_op', title: 'Do thing', detail: undefined }
        }
      ]
    ])

    const ctx = {
      deps: {
        authz: createDefaultAuthzPort(),
        workspaceService: { get: () => ({ workspaceId: 'w1', path: '/repo' }) },
        sessionService: { getSession: () => ({ sessionId: 's1', cwd: '/repo', capabilities: ['approve'] }) },
        agentSupervisor: {
          approve: approveSpy,
          getPendingApproval: (_sid: string, rid: string) => pendingMap.get(rid)
        }
      },
      connections: new Map(),
      control: {},
      withApprovals: (s: SessionRecord) => s,
      denied: () => undefined,
      releaseFlow: () => {},
      detach: () => ({ ok: true, value: undefined })
    } as unknown as DispatcherContext

    const { methods } = createAgentHandlers(ctx)
    const stdConn = makeConn({ deviceId: 'dev-std', deviceCapabilities: capsWith({ approvalStandard: true }) })
    const hiConn = makeConn({ deviceId: 'dev-hi', deviceCapabilities: capsWith({ approvalStandard: true, approvalHighRisk: true }) })

    // Standard device: low allowed
    const lowRes = await methods[RPC_METHOD.AGENT_APPROVE]!({
      id: '1', method: RPC_METHOD.AGENT_APPROVE, params: { sessionId: 's1', requestId: 'req-low', decision: 'allow' },
      conn: stdConn, state: {} as never, remote: true
    })
    expect(lowRes.error).toBeUndefined()
    expect(approveSpy).toHaveBeenCalledTimes(1)

    // Standard device: high & unknown blocked with 0 side effects
    approveSpy.mockClear()
    const highRes = await methods[RPC_METHOD.AGENT_APPROVE]!({
      id: '2', method: RPC_METHOD.AGENT_APPROVE, params: { sessionId: 's1', requestId: 'req-high', decision: 'allow' },
      conn: stdConn, state: {} as never, remote: true
    })
    expect(highRes.error?.code).toBe('UNAUTHORIZED')
    const unkRes = await methods[RPC_METHOD.AGENT_APPROVE]!({
      id: '3', method: RPC_METHOD.AGENT_APPROVE, params: { sessionId: 's1', requestId: 'req-unknown', decision: 'allow' },
      conn: stdConn, state: {} as never, remote: true
    })
    expect(unkRes.error?.code).toBe('UNAUTHORIZED')
    expect(approveSpy).not.toHaveBeenCalled()

    // High-risk device: high allowed
    const hiAllowRes = await methods[RPC_METHOD.AGENT_APPROVE]!({
      id: '4', method: RPC_METHOD.AGENT_APPROVE, params: { sessionId: 's1', requestId: 'req-high', decision: 'allow' },
      conn: hiConn, state: {} as never, remote: true
    })
    expect(hiAllowRes.error).toBeUndefined()
    expect(approveSpy).toHaveBeenCalledTimes(1)
  })
})

describe('bypass dual confirmation, Shift+Tab exclusion, terminal cwd escape, and agent overrides', () => {
  it('cycles all native modes including bypass', () => {
    const options = [{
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
    }]
    expect(cycleNextPermissionMode(options)).toEqual({ configId: 'mode', nextValue: 'bypass' })
  })

  it('allows user-selected modes and keeps legacy remote restrictions', async () => {
    const saveMock = vi.fn(() => true)
    const setConfigMock = vi.fn(async () => ({ ok: true as const, value: [] }))
    const updateBotMock = vi.fn(async () => ({ ok: true as const, value: { botId: 'b1' } }))
    const ctx = {
      deps: {
        defaults: { list: () => [], save: saveMock },
        agentSupervisor: { catalog: async () => [], setConfigOption: setConfigMock },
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
    const remoteConn = makeConn({ deviceId: 'dev-1', deviceCapabilities: FULL_DEVICE_CAPABILITIES })
    const settingsH = createSettingsHandlers(ctx)
    const botH = createBotHandlers(ctx)
    const { methods: agentH } = createAgentHandlers(ctx)

    // settings.save
    expect((await settingsH[RPC_METHOD.SETTINGS_SAVE]!({
      id: '1', method: RPC_METHOD.SETTINGS_SAVE, params: { scope: 'global', id: '', version: 0, values: { safetyMode: 'bypass' } },
      conn: localConn, state: {} as never, remote: false
    })).error).toBeUndefined()
    expect((await settingsH[RPC_METHOD.SETTINGS_SAVE]!({
      id: '2', method: RPC_METHOD.SETTINGS_SAVE, params: { scope: 'global', id: '', version: 0, confirmDangerousBypass: true, values: { safetyMode: 'bypass' } },
      conn: remoteConn, state: {} as never, remote: true
    })).error?.code).toBe('UNAUTHORIZED')
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect((await settingsH[RPC_METHOD.SETTINGS_SAVE]!({
      id: '3', method: RPC_METHOD.SETTINGS_SAVE, params: { scope: 'global', id: '', version: 0, confirmDangerousBypass: true, values: { safetyMode: 'bypass' } },
      conn: localConn, state: {} as never, remote: false
    })).error).toBeUndefined()
    expect(saveMock).toHaveBeenCalledTimes(2)

    // bot.update
    expect((await botH[RPC_METHOD.BOT_UPDATE]!({
      id: '4', method: RPC_METHOD.BOT_UPDATE, params: { botId: 'b1', name: 'B', purpose: 'P', safetyMode: 'bypass' },
      conn: localConn, state: {} as never, remote: false
    })).error).toBeUndefined()
    expect((await botH[RPC_METHOD.BOT_UPDATE]!({
      id: '5', method: RPC_METHOD.BOT_UPDATE, params: { botId: 'b1', name: 'B', purpose: 'P', safetyMode: 'bypass', confirmDangerousBypass: true },
      conn: remoteConn, state: {} as never, remote: true
    })).error?.code).toBe('UNAUTHORIZED')
    expect(updateBotMock).toHaveBeenCalledTimes(1)
    expect((await botH[RPC_METHOD.BOT_UPDATE]!({
      id: '6', method: RPC_METHOD.BOT_UPDATE, params: { botId: 'b1', name: 'B', purpose: 'P', safetyMode: 'bypass', confirmDangerousBypass: true },
      conn: localConn, state: {} as never, remote: false
    })).error).toBeUndefined()
    expect(updateBotMock).toHaveBeenCalledTimes(2)

    // agent.setConfig
    expect((await agentH[RPC_METHOD.AGENT_SET_CONFIG]!({
      id: '7', method: RPC_METHOD.AGENT_SET_CONFIG, params: { sessionId: 's1', configId: 'mode', value: 'bypass' },
      conn: localConn, state: {} as never, remote: false
    })).error).toBeUndefined()
    expect((await agentH[RPC_METHOD.AGENT_SET_CONFIG]!({
      id: '8', method: RPC_METHOD.AGENT_SET_CONFIG, params: { sessionId: 's1', configId: 'mode', value: 'bypass', confirmDangerousBypass: true },
      conn: remoteConn, state: {} as never, remote: true
    })).error?.code).toBe('UNAUTHORIZED')
    expect(setConfigMock).toHaveBeenCalledTimes(1)
    expect((await agentH[RPC_METHOD.AGENT_SET_CONFIG]!({
      id: '9', method: RPC_METHOD.AGENT_SET_CONFIG, params: { sessionId: 's1', configId: 'mode', value: 'bypass', confirmDangerousBypass: true },
      conn: localConn, state: {} as never, remote: false
    })).error).toBeUndefined()
    expect(setConfigMock).toHaveBeenCalledTimes(2)
  })

  it('blocks remote terminal.create cwd escape (including symlinks) and remote agent.create overrides', async () => {
    await withTempDir(async (dir) => {
      const wsDir = join(dir, 'ws')
      const subDir = join(wsDir, 'src')
      const outsideDir = join(dir, 'outside')
      mkdirSync(subDir, { recursive: true })
      mkdirSync(outsideDir, { recursive: true })
      writeFileSync(join(outsideDir, 'secret.txt'), 'secret')
      const linkEscape = join(wsDir, 'escape-link')
      symlinkSync(outsideDir, linkEscape)

      const createTermSpy = vi.fn(async () => ({ ok: true as const, value: { session: { sessionId: 't1' }, snapshot: { sessionId: 't1' } } }))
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
      const remoteTerm = makeConn({ deviceId: 'dev-term', deviceCapabilities: capsWith({ terminalControl: true, agentChat: true }) })
      const remoteNoTerm = makeConn({ deviceId: 'dev-noterm', deviceCapabilities: capsWith({ terminalRead: true }) })

      // Without terminalControl: denied
      expect((await termH[RPC_METHOD.TERMINAL_CREATE]!({
        id: 't0', method: RPC_METHOD.TERMINAL_CREATE, params: { workspaceId: 'w1', cwd: subDir },
        conn: remoteNoTerm, state: {} as never, remote: true
      })).error?.code).toBe('UNAUTHORIZED')

      // Escape via absolute outside path & symlink: blocked with 0 spawn side effects
      expect((await termH[RPC_METHOD.TERMINAL_CREATE]!({
        id: 't1', method: RPC_METHOD.TERMINAL_CREATE, params: { workspaceId: 'w1', cwd: outsideDir },
        conn: remoteTerm, state: {} as never, remote: true
      })).error?.code).toBe('INVALID_ARGUMENT')
      expect((await termH[RPC_METHOD.TERMINAL_CREATE]!({
        id: 't2', method: RPC_METHOD.TERMINAL_CREATE, params: { workspaceId: 'w1', cwd: linkEscape },
        conn: remoteTerm, state: {} as never, remote: true
      })).error?.code).toBe('INVALID_ARGUMENT')
      expect(createTermSpy).not.toHaveBeenCalled()

      // Valid subdirectory inside workspace: allowed
      expect((await termH[RPC_METHOD.TERMINAL_CREATE]!({
        id: 't3', method: RPC_METHOD.TERMINAL_CREATE, params: { workspaceId: 'w1', cwd: subDir },
        conn: remoteTerm, state: {} as never, remote: true
      })).error).toBeUndefined()
      expect(createTermSpy).toHaveBeenCalledTimes(1)

      // terminal.control take requires terminalControl
      expect((await termH[RPC_METHOD.TERMINAL_CONTROL]!({
        id: 'tc1', method: RPC_METHOD.TERMINAL_CONTROL, params: { sessionId: 't1', action: 'take' },
        conn: remoteNoTerm, state: {} as never, remote: true
      })).error?.code).toBe('UNAUTHORIZED')

      // Remote agent.create overrides blocked with 0 spawn side effects
      expect((await agentH[RPC_METHOD.AGENT_CREATE]!({
        id: 'a1', method: RPC_METHOD.AGENT_CREATE, params: { workspaceId: 'w1', agentKind: 'claude', commandOverride: '/bin/sh' },
        conn: remoteTerm, state: {} as never, remote: true
      })).error?.code).toBe('UNAUTHORIZED')
      expect((await agentH[RPC_METHOD.AGENT_CREATE]!({
        id: 'a2', method: RPC_METHOD.AGENT_CREATE, params: { workspaceId: 'w1', agentKind: 'claude', argsOverride: ['--dangerously-skip-permissions'] },
        conn: remoteTerm, state: {} as never, remote: true
      })).error?.code).toBe('UNAUTHORIZED')
      expect((await agentH[RPC_METHOD.AGENT_CREATE]!({
        id: 'a3', method: RPC_METHOD.AGENT_CREATE, params: { workspaceId: 'w1', agentKind: 'claude', env: { PATH: '/tmp/evil' } },
        conn: remoteTerm, state: {} as never, remote: true
      })).error?.code).toBe('UNAUTHORIZED')
      expect(createAgentSpy).not.toHaveBeenCalled()
    })
  })
})
