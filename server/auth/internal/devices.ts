import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { LanAccess, LanDevice, LanRequest } from '@harbor/contracts'

const pairingMs = 120_000
const lifetimeMs = 30 * 86_400_000
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const label = (s: string, size: number) => s.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, size)
interface Pair {
  readonly request: LanRequest
  decision?: 'allow' | 'deny'
  multiHost?: boolean
}

// In-memory pairing tickets die on disable or restart. Only a hash of the
// *different* long-lived device credential is written to the private database.
export function createDeviceRegistry(file: string, changed: () => void, disconnect: (id: string) => void,
  now = Date.now) {
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE IF NOT EXISTS devices (
    deviceId TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    ip TEXT NOT NULL, approvedAtMs INTEGER NOT NULL, expiresAtMs INTEGER NOT NULL
  )`)
  if (!db.prepare("PRAGMA table_info(devices)").all().some(c=>c.name==='multiHost'))
    db.exec('ALTER TABLE devices ADD COLUMN multiHost INTEGER NOT NULL DEFAULT 0')
  const access = db.prepare('SELECT multiHost FROM devices WHERE deviceId = ? AND expiresAtMs > ?')
  const setAccess = db.prepare('UPDATE devices SET multiHost = ? WHERE deviceId = ? AND expiresAtMs > ?')
  const lookup = db.prepare('SELECT deviceId FROM devices WHERE hash = ? AND expiresAtMs > ?')
  const list = db.prepare('SELECT deviceId, name, ip, approvedAtMs, expiresAtMs, multiHost FROM devices WHERE expiresAtMs > ? ORDER BY approvedAtMs DESC')
  const insert = db.prepare('INSERT INTO devices (deviceId, hash, name, ip, approvedAtMs, expiresAtMs, multiHost) VALUES (?, ?, ?, ?, ?, ?, ?)')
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
      return list.all(now()).map(row=>({...row, multiHost:row.multiHost===1})) as unknown as LanDevice[]
    },
    multiHost(id: string) {
      return access.get(id,now())?.multiHost === 1
    },
    setMultiHost(id: string, enabled: boolean) {
      if (!setAccess.run(enabled ? 1 : 0,id,now()).changes) return false
      changed()
      return true
    },
    pending(): readonly LanRequest[] {
      return [...pairs.values()].filter(p => !p.decision && p.request.expiresAtMs > now()).map(p => p.request)
    },
    request(name: string, ip: string, userAgent: string) {
      sweep()
      if (pairs.size >= 32 || [...pairs.values()].filter(p => p.request.ip === ip).length >= 5) {
        throw new Error('Too many pairing attempts')
      }
      const token = secret()
      const request: LanRequest = { requestId: randomUUID(), name: label(name, 60) || 'Browser',
        ip, userAgent: label(userAgent, 180), code: String(randomInt(100000, 1000000)), expiresAtMs: now() + pairingMs }
      pairs.set(digest(token), { request })
      changed()
      return { secret: token, status: pending(request) }
    },
    decide(id: string, allow: boolean, multiHost = false) {
      sweep()
      const pair = [...pairs.values()].find(p => p.request.requestId === id)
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
      insert.run(randomUUID(), digest(deviceSecret), pair.request.name, pair.request.ip, time, time + lifetimeMs, pair.multiHost ? 1 : 0)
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
    cancelAll() { pairs.clear() },
    close() { pairs.clear(); db.close() }
  }
}
