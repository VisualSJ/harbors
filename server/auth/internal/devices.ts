import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  nodeIdFromPublicKey,
  type HubAuthorizedDevice,
  type LanAccess,
  type LanDevice,
  type LanRequest
} from '@harbor/contracts'

const pairingMs = 120_000
const lifetimeMs = 30 * 86_400_000
const activeRenewThrottleMs = 24 * 60 * 60 * 1000
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const label = (s: string, size: number) => s.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, size)

interface Pair {
  readonly request: LanRequest
  decision?: 'allow' | 'deny'
  multiHost?: boolean
}

export interface AuthorizedPublicKeyDevice {
  readonly deviceId: string
  readonly publicKey: string
  readonly name: string
  readonly hubId?: string
  readonly hubName: string
  readonly multiHost: boolean
  readonly approvedAtMs: number
  readonly lastSeenAtMs: number
  readonly expiresAtMs: number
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
  if (!cols.has('hubName')) {
    db.exec('ALTER TABLE devices ADD COLUMN hubName TEXT')
  }
  if (!cols.has('lastSeenAtMs')) {
    db.exec('ALTER TABLE devices ADD COLUMN lastSeenAtMs INTEGER')
  }

  const access = db.prepare('SELECT multiHost FROM devices WHERE deviceId = ? AND expiresAtMs > ?')
  const setAccess = db.prepare('UPDATE devices SET multiHost = ? WHERE deviceId = ? AND expiresAtMs > ?')
  const lookup = db.prepare('SELECT deviceId FROM devices WHERE hash = ? AND expiresAtMs > ?')
  const lookupPubKey = db.prepare(
    'SELECT deviceId, publicKey, name, ip, hubId, hubName, approvedAtMs, lastSeenAtMs, expiresAtMs, multiHost FROM devices WHERE deviceId = ? AND publicKey = ? AND expiresAtMs > ?'
  )
  const lookupActiveDevice = db.prepare(
    'SELECT lastSeenAtMs, expiresAtMs FROM devices WHERE deviceId = ? AND expiresAtMs > ?'
  )
  const touchPubKey = db.prepare(
    'UPDATE devices SET lastSeenAtMs = ?, expiresAtMs = ? WHERE deviceId = ?'
  )
  const list = db.prepare(
    'SELECT deviceId, name, ip, approvedAtMs, expiresAtMs, multiHost FROM devices WHERE expiresAtMs > ? ORDER BY approvedAtMs DESC'
  )
  const listHub = db.prepare(
    'SELECT deviceId, publicKey, name, ip, hubId, hubName, approvedAtMs, lastSeenAtMs, expiresAtMs, multiHost FROM devices WHERE expiresAtMs > ? ORDER BY approvedAtMs DESC'
  )
  const insert = db.prepare(
    'INSERT INTO devices (deviceId, hash, name, ip, approvedAtMs, expiresAtMs, multiHost) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  const upsertPubKey = db.prepare(`
    INSERT INTO devices (deviceId, hash, publicKey, name, ip, hubId, hubName, approvedAtMs, lastSeenAtMs, expiresAtMs, multiHost)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(deviceId) DO UPDATE SET
      hash = excluded.hash,
      publicKey = excluded.publicKey,
      name = excluded.name,
      ip = excluded.ip,
      hubId = excluded.hubId,
      hubName = excluded.hubName,
      approvedAtMs = excluded.approvedAtMs,
      lastSeenAtMs = excluded.lastSeenAtMs,
      expiresAtMs = excluded.expiresAtMs,
      multiHost = excluded.multiHost
  `)
  const remove = db.prepare('DELETE FROM devices WHERE deviceId = ?')
  const expire = db.prepare('DELETE FROM devices WHERE expiresAtMs <= ? RETURNING deviceId')
  const pairs = new Map<string, Pair>()

  function sweep() {
    const time = now()
    let update = false
    for (const [key, pair] of pairs) {
      if (pair.request.expiresAtMs <= time) {
        pairs.delete(key)
        update = true
      }
    }
    for (const row of expire.all(time)) {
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
      return list.all(now()).map((row) => ({ ...row, multiHost: row.multiHost === 1 })) as unknown as LanDevice[]
    },
    listHubDevices(): readonly HubAuthorizedDevice[] {
      return listHub.all(now()).map((row) => ({
        deviceId: String(row.deviceId),
        ...(typeof row.publicKey === 'string' ? { publicKey: row.publicKey } : {}),
        name: String(row.name),
        ...(typeof row.hubId === 'string' ? { hubId: row.hubId } : {}),
        hubName: typeof row.hubName === 'string' && row.hubName ? row.hubName : String(row.ip || '局域网'),
        ...(typeof row.ip === 'string' ? { ip: row.ip } : {}),
        approvedAtMs: Number(row.approvedAtMs),
        ...(typeof row.lastSeenAtMs === 'number' ? { lastSeenAtMs: row.lastSeenAtMs } : {}),
        expiresAtMs: Number(row.expiresAtMs),
        multiHost: row.multiHost === 1
      }))
    },
    allowedDeviceIds(): readonly string[] {
      return listHub
        .all(now())
        .filter((row) => typeof row.publicKey === 'string' && row.publicKey.length === 64)
        .map((row) => String(row.deviceId))
    },
    approvePublicKey(input: {
      readonly publicKey: string
      readonly name: string
      readonly hubId: string
      readonly hubName: string
      readonly multiHost?: boolean
    }): HubAuthorizedDevice {
      const deviceId = nodeIdFromPublicKey(input.publicKey)
      const time = now()
      const expiresAtMs = time + lifetimeMs
      const cleanName = label(input.name, 60) || 'Browser'
      const cleanHubName = label(input.hubName, 80) || 'Hub'
      upsertPubKey.run(
        deviceId,
        `ed25519:${deviceId}`,
        input.publicKey,
        cleanName,
        cleanHubName,
        input.hubId,
        cleanHubName,
        time,
        time,
        expiresAtMs,
        input.multiHost ? 1 : 0
      )
      changed()
      return {
        deviceId,
        publicKey: input.publicKey,
        name: cleanName,
        hubId: input.hubId,
        hubName: cleanHubName,
        approvedAtMs: time,
        lastSeenAtMs: time,
        expiresAtMs,
        multiHost: Boolean(input.multiHost)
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
      const nextExpires = time + lifetimeMs
      touchPubKey.run(time, nextExpires, deviceId)
      return {
        deviceId,
        publicKey,
        name: String(row.name),
        ...(typeof row.hubId === 'string' ? { hubId: row.hubId } : {}),
        hubName: typeof row.hubName === 'string' && row.hubName ? row.hubName : String(row.ip || 'Hub'),
        multiHost: row.multiHost === 1,
        approvedAtMs: Number(row.approvedAtMs),
        lastSeenAtMs: time,
        expiresAtMs: nextExpires
      }
    },
    touchActiveDevice(deviceId: string, throttleMs = activeRenewThrottleMs): boolean {
      const time = now()
      const row = lookupActiveDevice.get(deviceId, time) as
        | { lastSeenAtMs?: number | null; expiresAtMs?: number }
        | undefined
      if (!row) return false
      const lastSeen = typeof row.lastSeenAtMs === 'number' ? row.lastSeenAtMs : 0
      if (throttleMs > 0 && lastSeen > 0 && time - lastSeen < throttleMs) {
        return false
      }
      touchPubKey.run(time, time + lifetimeMs, deviceId)
      return true
    },
    multiHost(id: string) {
      return access.get(id, now())?.multiHost === 1
    },
    setMultiHost(id: string, enabled: boolean) {
      if (!setAccess.run(enabled ? 1 : 0, id, now()).changes) return false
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
    decide(id: string, allow: boolean, multiHost = false) {
      sweep()
      const pair = [...pairs.values()].find((p) => p.request.requestId === id)
      if (!pair || pair.decision) return false
      pair.multiHost = multiHost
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
      insert.run(
        randomUUID(),
        digest(deviceSecret),
        pair.request.name,
        pair.request.ip,
        time,
        time + lifetimeMs,
        pair.multiHost ? 1 : 0
      )
      changed()
      return { status: { state: 'authorized' }, deviceSecret }
    },
    authorize(token: string): string | undefined {
      if (token.length !== 43) return
      return lookup.get(digest(token), now())?.deviceId as string | undefined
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
