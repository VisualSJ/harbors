import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { chmodSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import {
  DEFAULT_DEVICE_CAPABILITIES,
  FULL_DEVICE_CAPABILITIES,
  DENY_ALL_DEVICE_CAPABILITIES,
  nodeIdFromPublicKey,
  normalizeDeviceCapabilities,
  type DeviceCapabilities,
  type DeviceCapability,
  type HubAuthorizedDevice,
  type LanAccess,
  type LanDevice,
  type LanRequest
} from '@harbor/contracts'

const NO_DEVICE_EXPIRY_MS = 8_640_000_000_000_000
const pairingMs = 120_000
export const DEVICE_SLIDING_LIFETIME_MS = 30 * 86_400_000
export const DEVICE_MAX_LIFETIME_MS = 90 * 86_400_000
const lifetimeMs = DEVICE_SLIDING_LIFETIME_MS
const maxLifetimeMs = DEVICE_MAX_LIFETIME_MS
const activeRenewThrottleMs = 24 * 60 * 60 * 1000
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const label = (s: string, size: number) => s.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, size)

interface Pair {
  readonly request: LanRequest
  decision?: 'allow' | 'deny'
  multiHost?: boolean
  capabilities?: DeviceCapabilities
}

export interface AuthorizedPublicKeyDevice {
  readonly deviceId: string
  readonly publicKey: string
  readonly name: string
  readonly hubId?: string
  readonly canonicalHubKey?: string
  readonly hubName: string
  readonly multiHost: boolean
  readonly capabilities: DeviceCapabilities
  readonly fullTrust: boolean
  readonly approvedAtMs: number
  readonly lastSeenAtMs: number
  readonly expiresAtMs: number
  readonly maxExpiresAtMs: number
  readonly graceExpiresAtMs?: number
}

function enforcePrivateDbPermissions(file: string): void {
  if (!file || file === ':memory:') return
  for (const target of [file, `${file}-wal`, `${file}-shm`]) {
    if (!existsSync(target)) continue
    try {
      chmodSync(target, 0o600)
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX modes.
    }
  }
}

function parseStoredCapabilities(raw: unknown): DeviceCapabilities | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return normalizeDeviceCapabilities(parsed as Partial<Record<DeviceCapability, boolean>>)
  } catch {
    return null
  }
}

function tightenedGraceCapabilities(): DeviceCapabilities {
  return DEFAULT_DEVICE_CAPABILITIES
}

function effectiveMaxExpiry(row: {
  readonly maxExpiresAtMs?: unknown
  readonly graceExpiresAtMs?: unknown
  readonly approvedAtMs?: unknown
}): number {
  if (typeof row.graceExpiresAtMs === 'number' && Number.isFinite(row.graceExpiresAtMs)) {
    return row.graceExpiresAtMs
  }
  if (typeof row.maxExpiresAtMs === 'number' && Number.isFinite(row.maxExpiresAtMs)) {
    return row.maxExpiresAtMs
  }
  const approved = typeof row.approvedAtMs === 'number' && Number.isFinite(row.approvedAtMs)
    ? row.approvedAtMs
    : 0
  return approved + maxLifetimeMs
}

function isRowActive(
  row: {
    readonly expiresAtMs?: unknown
    readonly maxExpiresAtMs?: unknown
    readonly graceExpiresAtMs?: unknown
    readonly approvedAtMs?: unknown
  },
  time: number
): boolean {
  const expiresAtMs = typeof row.expiresAtMs === 'number' ? row.expiresAtMs : 0
  return expiresAtMs > time && effectiveMaxExpiry(row) > time
}

function resolveCapabilitiesInput(
  input: {
    readonly multiHost?: boolean
    readonly capabilities?: Partial<Record<DeviceCapability, boolean>>
  }
): DeviceCapabilities {
  if (input.capabilities !== undefined) {
    return normalizeDeviceCapabilities(input.capabilities)
  }
  return normalizeDeviceCapabilities({
    ...DEFAULT_DEVICE_CAPABILITIES,
    multiHost: input.multiHost === true
  })
}

// In-memory pairing tickets die on disable or restart. Long-lived devices store
// either a credential hash or an Ed25519 public key binding in the private database.
export function createDeviceRegistry(
  file: string,
  changed: () => void,
  disconnect: (id: string) => void,
  now = Date.now
) {
  const db = new DatabaseSync(file)
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec(`CREATE TABLE IF NOT EXISTS devices (
    deviceId TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    ip TEXT NOT NULL, approvedAtMs INTEGER NOT NULL, expiresAtMs INTEGER NOT NULL
  )`)
  const cols = new Set(
    (db.prepare('PRAGMA table_info(devices)').all() as { name?: string }[]).map((c) => String(c.name))
  )
  if (!cols.has('multiHost')) {
    db.exec('ALTER TABLE devices ADD COLUMN multiHost INTEGER NOT NULL DEFAULT 0')
  }
  if (!cols.has('publicKey')) {
    db.exec('ALTER TABLE devices ADD COLUMN publicKey TEXT')
  }
  if (!cols.has('hubId')) {
    db.exec('ALTER TABLE devices ADD COLUMN hubId TEXT')
  }
  if (!cols.has('canonicalHubKey')) {
    db.exec('ALTER TABLE devices ADD COLUMN canonicalHubKey TEXT')
  }
  if (!cols.has('hubName')) {
    db.exec('ALTER TABLE devices ADD COLUMN hubName TEXT')
  }
  if (!cols.has('lastSeenAtMs')) {
    db.exec('ALTER TABLE devices ADD COLUMN lastSeenAtMs INTEGER')
  }
  if (!cols.has('capabilities')) {
    db.exec('ALTER TABLE devices ADD COLUMN capabilities TEXT')
  }
  if (!cols.has('fullTrust')) {
    db.exec('ALTER TABLE devices ADD COLUMN fullTrust INTEGER NOT NULL DEFAULT 0')
  }
  if (!cols.has('maxExpiresAtMs')) {
    db.exec('ALTER TABLE devices ADD COLUMN maxExpiresAtMs INTEGER')
  }
  if (!cols.has('graceExpiresAtMs')) {
    db.exec('ALTER TABLE devices ADD COLUMN graceExpiresAtMs INTEGER')
  }

  // Preserve existing deadlines and migrate legacy capability records without
  // extending expired identities or granting new grace periods.
  const migrationNow = now()
  const allRows = db.prepare(
    'SELECT deviceId, approvedAtMs, expiresAtMs, multiHost, capabilities, maxExpiresAtMs, graceExpiresAtMs FROM devices'
  ).all() as Record<string, unknown>[]
  const migrateRow = db.prepare(
    'UPDATE devices SET capabilities = ?, multiHost = ?, expiresAtMs = ?, maxExpiresAtMs = ?, graceExpiresAtMs = ? WHERE deviceId = ?'
  )
  for (const row of allRows) {
    const deviceId = String(row.deviceId)
    const oldExpiresAtMs = Number(row.expiresAtMs)
    const oldMultiHost = row.multiHost === 1
    const existingCaps = parseStoredCapabilities(row.capabilities)
    const existingMax =
      typeof row.maxExpiresAtMs === 'number' && Number.isFinite(row.maxExpiresAtMs)
        ? row.maxExpiresAtMs
        : null
    const existingGrace =
      typeof row.graceExpiresAtMs === 'number' && Number.isFinite(row.graceExpiresAtMs)
        ? row.graceExpiresAtMs
        : null

    const computedMax = existingMax ?? oldExpiresAtMs

    if (oldExpiresAtMs <= migrationNow) {
      // Expired row: never grant grace, never resurrect expiresAtMs.
      if (existingCaps === null || existingMax === null) {
        migrateRow.run(
          JSON.stringify(existingCaps ?? DENY_ALL_DEVICE_CAPABILITIES),
          0,
          oldExpiresAtMs,
          computedMax,
          null,
          deviceId
        )
      }
      continue
    }

    let nextCaps =
      existingCaps ??
      normalizeDeviceCapabilities({
        ...DEFAULT_DEVICE_CAPABILITIES,
        multiHost: oldMultiHost
      })
    let nextGrace = existingGrace
    let nextExpires = oldExpiresAtMs
    let needsUpdate = existingCaps === null || existingMax === null

    if (computedMax <= migrationNow) {
      if (nextGrace === null) {
        // A previously expired deadline must never gain a new grace period.
        nextExpires = Math.min(oldExpiresAtMs, computedMax)
        needsUpdate = true
      } else {
        // Already granted one-time grace: NEVER reset nextGrace; keep tightened & capped.
        nextCaps = tightenedGraceCapabilities()
        nextExpires = Math.min(oldExpiresAtMs, nextGrace)
        if (nextExpires !== oldExpiresAtMs || existingCaps?.multiHost === true) {
          needsUpdate = true
        }
      }
    } else if (nextExpires > computedMax) {
      nextExpires = computedMax
      needsUpdate = true
    }

    if (needsUpdate) {
      migrateRow.run(
        JSON.stringify(nextCaps),
        nextCaps.multiHost ? 1 : 0,
        nextExpires,
        computedMax,
        nextGrace,
        deviceId
      )
    }
  }

  enforcePrivateDbPermissions(file)

  const access = db.prepare(
    'SELECT multiHost, capabilities, approvedAtMs, expiresAtMs, maxExpiresAtMs, graceExpiresAtMs FROM devices WHERE deviceId = ? AND expiresAtMs > ?'
  )
  const setCapsStmt = db.prepare(
    'UPDATE devices SET capabilities = ?, multiHost = ?, fullTrust = 0 WHERE deviceId = ? AND expiresAtMs > ? AND COALESCE(graceExpiresAtMs, maxExpiresAtMs) > ?'
  )
  const lookup = db.prepare(
    'SELECT deviceId, approvedAtMs, expiresAtMs, maxExpiresAtMs, graceExpiresAtMs FROM devices WHERE hash = ? AND expiresAtMs > ?'
  )
  const lookupPubKey = db.prepare(
    'SELECT deviceId, publicKey, name, ip, hubId, canonicalHubKey, hubName, approvedAtMs, lastSeenAtMs, expiresAtMs, multiHost, capabilities, fullTrust, maxExpiresAtMs, graceExpiresAtMs FROM devices WHERE deviceId = ? AND publicKey = ? AND expiresAtMs > ?'
  )
  const lookupActiveDevice = db.prepare(
    'SELECT lastSeenAtMs, approvedAtMs, expiresAtMs, fullTrust, maxExpiresAtMs, graceExpiresAtMs FROM devices WHERE deviceId = ? AND expiresAtMs > ?'
  )
  const touchPubKey = db.prepare(
    'UPDATE devices SET lastSeenAtMs = ?, expiresAtMs = ? WHERE deviceId = ?'
  )
  const list = db.prepare(
    'SELECT deviceId, name, ip, approvedAtMs, expiresAtMs, multiHost, capabilities, fullTrust, maxExpiresAtMs, graceExpiresAtMs FROM devices WHERE expiresAtMs > ? ORDER BY approvedAtMs DESC'
  )
  const listHub = db.prepare(
    'SELECT deviceId, publicKey, name, ip, hubId, canonicalHubKey, hubName, approvedAtMs, lastSeenAtMs, expiresAtMs, multiHost, capabilities, fullTrust, maxExpiresAtMs, graceExpiresAtMs FROM devices WHERE expiresAtMs > ? ORDER BY approvedAtMs DESC'
  )
  const insert = db.prepare(
    'INSERT INTO devices (deviceId, hash, name, ip, approvedAtMs, expiresAtMs, multiHost, capabilities, maxExpiresAtMs, graceExpiresAtMs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
  const upsertPubKey = db.prepare(`
    INSERT INTO devices (deviceId, hash, publicKey, name, ip, hubId, canonicalHubKey, hubName, approvedAtMs, lastSeenAtMs, expiresAtMs, multiHost, capabilities, maxExpiresAtMs, graceExpiresAtMs, fullTrust)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(deviceId) DO UPDATE SET
      hash = excluded.hash,
      publicKey = excluded.publicKey,
      name = excluded.name,
      ip = excluded.ip,
      hubId = excluded.hubId,
      canonicalHubKey = excluded.canonicalHubKey,
      hubName = excluded.hubName,
      approvedAtMs = excluded.approvedAtMs,
      lastSeenAtMs = excluded.lastSeenAtMs,
      expiresAtMs = excluded.expiresAtMs,
      multiHost = excluded.multiHost,
      capabilities = excluded.capabilities,
      maxExpiresAtMs = excluded.maxExpiresAtMs,
      graceExpiresAtMs = excluded.graceExpiresAtMs,
      fullTrust = excluded.fullTrust
  `)
  const setExpiry = db.prepare('UPDATE devices SET expiresAtMs = ?, maxExpiresAtMs = ?, graceExpiresAtMs = NULL WHERE deviceId = ? AND expiresAtMs > ? AND COALESCE(graceExpiresAtMs, maxExpiresAtMs) > ?')
  const remove = db.prepare('DELETE FROM devices WHERE deviceId = ?')
  const expire = db.prepare(
    'DELETE FROM devices WHERE expiresAtMs <= ? OR COALESCE(graceExpiresAtMs, maxExpiresAtMs, approvedAtMs + ?) <= ? RETURNING deviceId'
  )
  const pairs = new Map<string, Pair>()

  function readCapabilitiesFromRow(row: Record<string, unknown> | undefined): DeviceCapabilities {
    if (!row) return DENY_ALL_DEVICE_CAPABILITIES
    const parsed = parseStoredCapabilities(row.capabilities)
    if (parsed) return parsed
    return DENY_ALL_DEVICE_CAPABILITIES
  }

  function sweep() {
    const time = now()
    let update = false
    for (const [key, pair] of pairs) {
      if (pair.request.expiresAtMs <= time) {
        pairs.delete(key)
        update = true
      }
    }
    for (const row of expire.all(time, maxLifetimeMs, time)) {
      disconnect(String(row.deviceId))
      update = true
    }
    if (update) changed()
  }

  function pending(request: LanRequest): LanAccess {
    return { state: 'pending', code: request.code, expiresAtMs: request.expiresAtMs }
  }

  return {
    sweep,
    list(): readonly LanDevice[] {
      const time = now()
      return list
        .all(time)
        .filter((row) => isRowActive(row as Record<string, unknown>, time))
        .map((row) => {
          const rec = row as Record<string, unknown>
          const caps = readCapabilitiesFromRow(rec)
          const maxExp = Number(rec.maxExpiresAtMs ?? Number(rec.approvedAtMs) + maxLifetimeMs)
          const graceExp =
            typeof rec.graceExpiresAtMs === 'number' && Number.isFinite(rec.graceExpiresAtMs)
              ? rec.graceExpiresAtMs
              : undefined
          return {
            deviceId: String(rec.deviceId),
            name: String(rec.name),
            ip: String(rec.ip),
            approvedAtMs: Number(rec.approvedAtMs),
            expiresAtMs: Number(rec.expiresAtMs),
            maxExpiresAtMs: maxExp,
            ...(graceExp !== undefined ? { graceExpiresAtMs: graceExp } : {}),
            multiHost: caps.multiHost,
            capabilities: caps
          }
        })
    },
    listHubDevices(): readonly HubAuthorizedDevice[] {
      const time = now()
      return listHub
        .all(time)
        .filter((row) => isRowActive(row as Record<string, unknown>, time))
        .map((row) => {
          const rec = row as Record<string, unknown>
          const caps = readCapabilitiesFromRow(rec)
          const maxExp = Number(rec.maxExpiresAtMs ?? Number(rec.approvedAtMs) + maxLifetimeMs)
          const graceExp =
            typeof rec.graceExpiresAtMs === 'number' && Number.isFinite(rec.graceExpiresAtMs)
              ? rec.graceExpiresAtMs
              : undefined
          return {
            deviceId: String(rec.deviceId),
            ...(typeof rec.publicKey === 'string' ? { publicKey: rec.publicKey } : {}),
            fullTrust: rec.fullTrust === 1,
            name: String(rec.name),
            ...(typeof rec.hubId === 'string' ? { hubId: rec.hubId } : {}),
            ...(typeof rec.canonicalHubKey === 'string' ? { canonicalHubKey: rec.canonicalHubKey } : {}),
            hubName: typeof rec.hubName === 'string' && rec.hubName ? rec.hubName : String(rec.ip || '局域网'),
            ...(typeof rec.ip === 'string' ? { ip: rec.ip } : {}),
            approvedAtMs: Number(rec.approvedAtMs),
            ...(typeof rec.lastSeenAtMs === 'number' ? { lastSeenAtMs: rec.lastSeenAtMs } : {}),
            expiresAtMs: Number(rec.expiresAtMs),
            maxExpiresAtMs: maxExp,
            ...(graceExp !== undefined ? { graceExpiresAtMs: graceExp } : {}),
            multiHost: caps.multiHost,
            capabilities: caps
          }
        })
    },
    allowedDeviceIds(): readonly string[] {
      const time = now()
      return listHub
        .all(time)
        .filter((row) => isRowActive(row as Record<string, unknown>, time))
        .filter((row) => typeof row.publicKey === 'string' && row.publicKey.length === 64)
        .map((row) => String(row.deviceId))
    },
    approvePublicKey(input: {
      readonly publicKey: string
      readonly name: string
      readonly hubId: string
      readonly canonicalHubKey?: string
      readonly hubName: string
      readonly fullTrust?: boolean
      readonly expiresInDays?: number
      readonly multiHost?: boolean
      readonly capabilities?: Partial<Record<DeviceCapability, boolean>>
    }): HubAuthorizedDevice {
      const deviceId = nodeIdFromPublicKey(input.publicKey)
      const time = now()
      const maxExpiresAtMs = input.fullTrust === true
        ? input.expiresInDays === undefined ? NO_DEVICE_EXPIRY_MS : time + input.expiresInDays * 86_400_000
        : time + maxLifetimeMs
      const expiresAtMs = input.fullTrust === true ? maxExpiresAtMs : Math.min(time + lifetimeMs, maxExpiresAtMs)
      const caps = resolveCapabilitiesInput(input)
      const cleanName = label(input.name, 60) || 'Browser'
      const cleanHubName = label(input.hubName, 80) || 'Hub'
      upsertPubKey.run(
        deviceId,
        `ed25519:${deviceId}`,
        input.publicKey,
        cleanName,
        cleanHubName,
        input.hubId,
        input.canonicalHubKey ?? null,
        cleanHubName,
        time,
        time,
        expiresAtMs,
        caps.multiHost ? 1 : 0,
        JSON.stringify(caps),
        maxExpiresAtMs,
        null,
        input.fullTrust === true ? 1 : 0
      )
      enforcePrivateDbPermissions(file)
      changed()
      return {
        deviceId,
        publicKey: input.publicKey,
        name: cleanName,
        hubId: input.hubId,
        ...(input.canonicalHubKey ? { canonicalHubKey: input.canonicalHubKey } : {}),
        hubName: cleanHubName,
        approvedAtMs: time,
        lastSeenAtMs: time,
        expiresAtMs,
        maxExpiresAtMs,
        multiHost: caps.multiHost,
        capabilities: caps
      }
    },
    authorizePublicKey(publicKey: string): AuthorizedPublicKeyDevice | undefined {
      let deviceId: string
      try {
        deviceId = nodeIdFromPublicKey(publicKey)
      } catch {
        return undefined
      }
      const time = now()
      const row = lookupPubKey.get(deviceId, publicKey, time) as Record<string, unknown> | undefined
      if (!row || !isRowActive(row, time)) return undefined
      const effectiveMax = effectiveMaxExpiry(row)
      const nextExpires = row.fullTrust === 1 ? Number(row.expiresAtMs) : Math.min(time + lifetimeMs, effectiveMax)
      if (nextExpires <= time) return undefined
      const caps = readCapabilitiesFromRow(row)
      touchPubKey.run(time, nextExpires, deviceId)
      const maxExp = Number(row.maxExpiresAtMs ?? Number(row.approvedAtMs) + maxLifetimeMs)
      const graceExp =
        typeof row.graceExpiresAtMs === 'number' && Number.isFinite(row.graceExpiresAtMs)
          ? row.graceExpiresAtMs
          : undefined
      return {
        deviceId,
        publicKey,
        fullTrust: row.fullTrust === 1,
        name: String(row.name),
        ...(typeof row.hubId === 'string' ? { hubId: row.hubId } : {}),
        ...(typeof row.canonicalHubKey === 'string' ? { canonicalHubKey: row.canonicalHubKey } : {}),
        hubName: typeof row.hubName === 'string' && row.hubName ? row.hubName : String(row.ip || 'Hub'),
        multiHost: caps.multiHost,
        capabilities: caps,
        approvedAtMs: Number(row.approvedAtMs),
        lastSeenAtMs: time,
        expiresAtMs: nextExpires,
        maxExpiresAtMs: maxExp,
        ...(graceExp !== undefined ? { graceExpiresAtMs: graceExp } : {})
      }
    },
    touchActiveDevice(deviceId: string, throttleMs = activeRenewThrottleMs): boolean {
      const time = now()
      const row = lookupActiveDevice.get(deviceId, time) as Record<string, unknown> | undefined
      if (!row || !isRowActive(row, time)) return false
      const lastSeen = typeof row.lastSeenAtMs === 'number' ? row.lastSeenAtMs : 0
      if (throttleMs > 0 && lastSeen > 0 && time - lastSeen < throttleMs) {
        return false
      }
      const effectiveMax = effectiveMaxExpiry(row)
      const currentExpires = Number(row.expiresAtMs)
      const nextExpires = row.fullTrust === 1 ? currentExpires : Math.min(time + lifetimeMs, effectiveMax)
      if (nextExpires <= currentExpires) {
        return false
      }
      touchPubKey.run(time, nextExpires, deviceId)
      return true
    },
    capabilities(id: string): DeviceCapabilities {
      const time = now()
      const row = access.get(id, time) as Record<string, unknown> | undefined
      if (!row || !isRowActive(row, time)) return DENY_ALL_DEVICE_CAPABILITIES
      return readCapabilitiesFromRow(row)
    },
    setDeviceCapabilities(id: string, caps: Partial<Record<DeviceCapability, boolean>>): boolean {
      const time = now()
      const normalized = normalizeDeviceCapabilities(caps)
      const res = setCapsStmt.run(JSON.stringify(normalized), normalized.multiHost ? 1 : 0, id, time, time)
      if (!res.changes) return false
      changed()
      return true
    },
    confirmDeviceTrust(id: string, approvedAtMs: number): boolean {
      const time = now()
      const row = lookupActiveDevice.get(id, time)
      if (!row || row.fullTrust !== 0 || row.approvedAtMs !== approvedAtMs) return false
      const result = db.prepare(`UPDATE devices SET fullTrust = 1, capabilities = ?, multiHost = 1
        WHERE deviceId = ? AND approvedAtMs = ? AND publicKey IS NOT NULL AND fullTrust = 0
        AND expiresAtMs > ? AND COALESCE(graceExpiresAtMs, maxExpiresAtMs) > ?`)
        .run(JSON.stringify(FULL_DEVICE_CAPABILITIES), id, approvedAtMs, time, time)
      if (!result.changes) return false
      changed()
      return true
    },
    setDeviceExpiry(id: string, expiresInDays?: number): boolean {
      const time = now()
      const expires = expiresInDays === undefined ? NO_DEVICE_EXPIRY_MS : time + expiresInDays * 86_400_000
      const result = setExpiry.run(expires, expires, id, time, time)
      if (!result.changes) return false
      changed()
      return true
    },
    multiHost(id: string) {
      const time = now()
      const row = access.get(id, time) as Record<string, unknown> | undefined
      if (!row || !isRowActive(row, time)) return false
      return readCapabilitiesFromRow(row).multiHost
    },
    setMultiHost(id: string, enabled: boolean) {
      const time = now()
      const row = access.get(id, time) as Record<string, unknown> | undefined
      if (!row || !isRowActive(row, time)) return false
      const current = readCapabilitiesFromRow(row)
      const next = normalizeDeviceCapabilities({ ...current, multiHost: enabled })
      const res = setCapsStmt.run(JSON.stringify(next), next.multiHost ? 1 : 0, id, time, time)
      if (!res.changes) return false
      changed()
      return true
    },
    pending(): readonly LanRequest[] {
      return [...pairs.values()].filter((p) => !p.decision && p.request.expiresAtMs > now()).map((p) => p.request)
    },
    request(name: string, ip: string, userAgent: string) {
      sweep()
      if (pairs.size >= 32 || [...pairs.values()].filter((p) => p.request.ip === ip).length >= 5) {
        throw new Error('Too many pairing attempts')
      }
      const token = secret()
      const request: LanRequest = {
        requestId: randomUUID(),
        name: label(name, 60) || 'Browser',
        ip,
        userAgent: label(userAgent, 180),
        code: String(randomInt(100000, 1000000)),
        expiresAtMs: now() + pairingMs
      }
      pairs.set(digest(token), { request })
      changed()
      return { secret: token, status: pending(request) }
    },
    decide(
      id: string,
      allow: boolean,
      multiHost = false,
      capabilities?: Partial<Record<DeviceCapability, boolean>>
    ) {
      sweep()
      const pair = [...pairs.values()].find((p) => p.request.requestId === id)
      if (!pair || pair.decision) return false
      const caps = resolveCapabilitiesInput({ multiHost, capabilities })
      pair.multiHost = caps.multiHost
      pair.capabilities = caps
      pair.decision = allow ? 'allow' : 'deny'
      changed()
      return true
    },
    poll(token: string): { status: LanAccess; deviceSecret?: string } {
      const key = digest(token)
      const pair = pairs.get(key)
      if (!pair || pair.request.expiresAtMs <= now()) return { status: { state: 'expired' } }
      if (!pair.decision) return { status: pending(pair.request) }
      pairs.delete(key)
      if (pair.decision === 'deny') return { status: { state: 'denied' } }
      const deviceSecret = secret()
      const time = now()
      const maxExpiresAtMs = time + maxLifetimeMs
      const expiresAtMs = Math.min(time + lifetimeMs, maxExpiresAtMs)
      const caps =
        pair.capabilities ??
        normalizeDeviceCapabilities({
          ...DEFAULT_DEVICE_CAPABILITIES,
          multiHost: Boolean(pair.multiHost)
        })
      insert.run(
        randomUUID(),
        digest(deviceSecret),
        pair.request.name,
        pair.request.ip,
        time,
        expiresAtMs,
        caps.multiHost ? 1 : 0,
        JSON.stringify(caps),
        maxExpiresAtMs,
        null
      )
      enforcePrivateDbPermissions(file)
      changed()
      return { status: { state: 'authorized' }, deviceSecret }
    },
    authorize(token: string): string | undefined {
      if (token.length !== 43) return
      const time = now()
      const row = lookup.get(digest(token), time) as Record<string, unknown> | undefined
      if (!row || !isRowActive(row, time)) return undefined
      return String(row.deviceId)
    },
    revoke(id: string) {
      if (!remove.run(id).changes) return false
      disconnect(id)
      changed()
      return true
    },
    cancelAll() {
      pairs.clear()
    },
    close() {
      pairs.clear()
      db.close()
    }
  }
}

export type DeviceRegistry = ReturnType<typeof createDeviceRegistry>
