import { chmodSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { nodeIdFromPublicKey, type HubAuthorizedDevice } from '@harbor/contracts'

const NO_DEVICE_EXPIRY_MS = 8_640_000_000_000_000
const activeRenewThrottleMs = 24 * 60 * 60 * 1000
const label = (s: string, size: number) => s.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, size)

export interface AuthorizedPublicKeyDevice {
  readonly deviceId: string
  readonly publicKey: string
  readonly name: string
  readonly hubId?: string
  readonly canonicalHubKey?: string
  readonly hubName: string
  readonly approvedAtMs: number
  readonly lastSeenAtMs: number
  readonly expiresAtMs: number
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
  if (!cols.has('fullTrust')) {
    db.exec('ALTER TABLE devices ADD COLUMN fullTrust INTEGER NOT NULL DEFAULT 0')
  }

  // ADR-0021 security invariant: NEVER silently promote historical half-trusted
  // (`fullTrust != 1`) or pre-P-014 token-hash (`publicKey IS NULL`) records.
  // Purge unconfirmed legacy records so they must re-pair via 6-digit SAS.
  db.prepare(
    'DELETE FROM devices WHERE fullTrust != 1 OR publicKey IS NULL OR length(publicKey) != 64'
  ).run()

  enforcePrivateDbPermissions(file)

  const lookupPubKey = db.prepare(
    'SELECT deviceId, publicKey, name, ip, hubId, canonicalHubKey, hubName, approvedAtMs, lastSeenAtMs, expiresAtMs FROM devices WHERE deviceId = ? AND publicKey = ? AND fullTrust = 1 AND expiresAtMs > ?'
  )
  const lookupActiveDevice = db.prepare(
    'SELECT lastSeenAtMs, expiresAtMs FROM devices WHERE deviceId = ? AND fullTrust = 1 AND expiresAtMs > ?'
  )
  const touchPubKey = db.prepare(
    'UPDATE devices SET lastSeenAtMs = ? WHERE deviceId = ? AND fullTrust = 1'
  )
  const listHub = db.prepare(
    'SELECT deviceId, publicKey, name, ip, hubId, canonicalHubKey, hubName, approvedAtMs, lastSeenAtMs, expiresAtMs FROM devices WHERE fullTrust = 1 AND publicKey IS NOT NULL AND length(publicKey) = 64 AND expiresAtMs > ? ORDER BY approvedAtMs DESC'
  )
  const upsertPubKey = db.prepare(`
    INSERT INTO devices (deviceId, hash, publicKey, name, ip, hubId, canonicalHubKey, hubName, approvedAtMs, lastSeenAtMs, expiresAtMs, fullTrust)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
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
      fullTrust = 1
  `)
  const setExpiry = db.prepare(
    'UPDATE devices SET expiresAtMs = ? WHERE deviceId = ? AND fullTrust = 1 AND expiresAtMs > ?'
  )
  const remove = db.prepare('DELETE FROM devices WHERE deviceId = ?')
  const expire = db.prepare(
    'DELETE FROM devices WHERE expiresAtMs <= ? OR fullTrust != 1 OR publicKey IS NULL OR length(publicKey) != 64 RETURNING deviceId'
  )

  function sweep() {
    const time = now()
    let update = false
    for (const row of expire.all(time)) {
      disconnect(String(row.deviceId))
      update = true
    }
    if (update) changed()
  }

  return {
    sweep,
    listHubDevices(): readonly HubAuthorizedDevice[] {
      const time = now()
      return listHub.all(time).map((row) => {
        const rec = row as Record<string, unknown>
        return {
          deviceId: String(rec.deviceId),
          ...(typeof rec.publicKey === 'string' ? { publicKey: rec.publicKey } : {}),
          name: String(rec.name),
          ...(typeof rec.hubId === 'string' ? { hubId: rec.hubId } : {}),
          ...(typeof rec.canonicalHubKey === 'string' ? { canonicalHubKey: rec.canonicalHubKey } : {}),
          hubName:
            typeof rec.hubName === 'string' && rec.hubName
              ? rec.hubName
              : String(rec.ip || '局域网'),
          ...(typeof rec.ip === 'string' ? { ip: rec.ip } : {}),
          approvedAtMs: Number(rec.approvedAtMs),
          ...(typeof rec.lastSeenAtMs === 'number' ? { lastSeenAtMs: rec.lastSeenAtMs } : {}),
          expiresAtMs: Number(rec.expiresAtMs)
        }
      })
    },
    allowedDeviceIds(): readonly string[] {
      const time = now()
      return listHub.all(time).map((row) => String(row.deviceId))
    },
    approvePublicKey(input: {
      readonly publicKey: string
      readonly name: string
      readonly hubId: string
      readonly canonicalHubKey?: string
      readonly hubName: string
      readonly expiresInDays?: number
    }): HubAuthorizedDevice {
      const deviceId = nodeIdFromPublicKey(input.publicKey)
      const time = now()
      const expiresAtMs =
        input.expiresInDays === undefined
          ? NO_DEVICE_EXPIRY_MS
          : time + input.expiresInDays * 86_400_000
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
        expiresAtMs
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
        expiresAtMs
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
      if (!row) return undefined
      const expiresAtMs = Number(row.expiresAtMs)
      if (expiresAtMs <= time) return undefined
      touchPubKey.run(time, deviceId)
      return {
        deviceId,
        publicKey,
        name: String(row.name),
        ...(typeof row.hubId === 'string' ? { hubId: row.hubId } : {}),
        ...(typeof row.canonicalHubKey === 'string' ? { canonicalHubKey: row.canonicalHubKey } : {}),
        hubName:
          typeof row.hubName === 'string' && row.hubName
            ? row.hubName
            : String(row.ip || 'Hub'),
        approvedAtMs: Number(row.approvedAtMs),
        lastSeenAtMs: time,
        expiresAtMs
      }
    },
    touchActiveDevice(deviceId: string, throttleMs = activeRenewThrottleMs): boolean {
      const time = now()
      const row = lookupActiveDevice.get(deviceId, time) as Record<string, unknown> | undefined
      if (!row) return false
      const lastSeen = typeof row.lastSeenAtMs === 'number' ? row.lastSeenAtMs : 0
      if (throttleMs > 0 && lastSeen > 0 && time - lastSeen < throttleMs) {
        return false
      }
      touchPubKey.run(time, deviceId)
      return true
    },
    setDeviceExpiry(id: string, expiresInDays?: number): boolean {
      const time = now()
      const expires =
        expiresInDays === undefined ? NO_DEVICE_EXPIRY_MS : time + expiresInDays * 86_400_000
      const result = setExpiry.run(expires, id, time)
      if (!result.changes) return false
      changed()
      return true
    },
    revoke(id: string): boolean {
      if (!remove.run(id).changes) return false
      disconnect(id)
      changed()
      return true
    },
    close() {
      db.close()
    }
  }
}

export type DeviceRegistry = ReturnType<typeof createDeviceRegistry>
