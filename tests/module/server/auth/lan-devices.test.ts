import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { generateEd25519KeyPair, nodeIdFromPublicKey } from '@harbor/contracts'
import { expect, it, vi } from 'vitest'
import { createDeviceRegistry } from '../../../../server/auth/index.js'

const NO_DEVICE_EXPIRY_MS = 8_640_000_000_000_000

it('registers Ed25519 personal devices, sanitizes names, supports optional expiry, and rejects unpaired keys', () => {
  let time = 1_700_000_000_000
  const changed = vi.fn()
  const disconnected: string[] = []
  const devices = createDeviceRegistry(':memory:', changed, (id) => disconnected.push(id), () => time)
  try {
    const phoneKey = generateEd25519KeyPair()
    const tempKey = generateEd25519KeyPair()
    const strangerKey = generateEd25519KeyPair()

    expect(devices.authorizePublicKey(strangerKey.publicKey)).toBeUndefined()

    const phone = devices.approvePublicKey({
      publicKey: phoneKey.publicKey,
      name: '\u202ephone\n',
      hubId: 'lan',
      hubName: 'LAN'
    })
    expect(phone.name).toBe('phone')
    expect(phone.expiresAtMs).toBe(NO_DEVICE_EXPIRY_MS)
    expect(devices.authorizePublicKey(phoneKey.publicKey)?.deviceId).toBe(phone.deviceId)

    const temp = devices.approvePublicKey({
      publicKey: tempKey.publicKey,
      name: 'Guest Laptop',
      hubId: 'lan',
      hubName: 'LAN',
      expiresInDays: 7
    })
    expect(temp.expiresAtMs).toBe(time + 7 * 86_400_000)

    expect(devices.setDeviceExpiry(phone.deviceId, 30)).toBe(true)
    expect(devices.authorizePublicKey(phoneKey.publicKey)?.expiresAtMs).toBe(time + 30 * 86_400_000)
    expect(devices.setDeviceExpiry(phone.deviceId)).toBe(true)
    expect(devices.authorizePublicKey(phoneKey.publicKey)?.expiresAtMs).toBe(NO_DEVICE_EXPIRY_MS)
    expect(devices.setDeviceExpiry('missing-device', 7)).toBe(false)

    time += 8 * 86_400_000
    expect(devices.authorizePublicKey(tempKey.publicKey)).toBeUndefined()
    expect(devices.authorizePublicKey(phoneKey.publicKey)?.deviceId).toBe(phone.deviceId)
    devices.sweep()
    expect(disconnected).toEqual([temp.deviceId])
    expect(devices.listHubDevices().map((d) => d.deviceId)).toEqual([phone.deviceId])
    expect(changed).toHaveBeenCalled()
  } finally {
    devices.close()
  }
})

it('persists paired devices across reopen, invalidates before disconnect on revoke, and purges legacy fullTrust=0 rows without promoting them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harbor-device-'))
  const file = join(dir, 'devices.db')
  let time = 1_700_000_000_000
  const disconnected: string[] = []

  const trustedKey = generateEd25519KeyPair()
  const trustedId = nodeIdFromPublicKey(trustedKey.publicKey)
  const legacyHalfTrustKey = generateEd25519KeyPair()
  const legacyHalfTrustId = nodeIdFromPublicKey(legacyHalfTrustKey.publicKey)

  // Pre-seed a legacy database containing both a fullTrust=1 device and an unconfirmed fullTrust=0 device
  const seedDb = new DatabaseSync(file)
  seedDb.exec(
    'CREATE TABLE devices(deviceId TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL, ip TEXT NOT NULL, approvedAtMs INTEGER NOT NULL, expiresAtMs INTEGER NOT NULL, publicKey TEXT, hubId TEXT, canonicalHubKey TEXT, hubName TEXT, lastSeenAtMs INTEGER, fullTrust INTEGER NOT NULL DEFAULT 0)'
  )
  seedDb
    .prepare(
      'INSERT INTO devices(deviceId, hash, name, ip, approvedAtMs, expiresAtMs, publicKey, hubId, hubName, lastSeenAtMs, fullTrust) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(trustedId, `ed25519:${trustedId}`, 'Owner Mac', 'LAN', time, NO_DEVICE_EXPIRY_MS, trustedKey.publicKey, 'lan', 'LAN', time, 1)
  seedDb
    .prepare(
      'INSERT INTO devices(deviceId, hash, name, ip, approvedAtMs, expiresAtMs, publicKey, hubId, hubName, lastSeenAtMs, fullTrust) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(legacyHalfTrustId, `ed25519:${legacyHalfTrustId}`, 'Legacy Half-Trust Phone', 'LAN', time, time + 30 * 86_400_000, legacyHalfTrustKey.publicKey, 'lan', 'LAN', time, 0)
  seedDb.close()

  let devices: ReturnType<typeof createDeviceRegistry>
  devices = createDeviceRegistry(
    file,
    vi.fn(),
    (id) => {
      // Authorization MUST already return undefined inside the disconnect callback
      expect(devices.authorizePublicKey(trustedKey.publicKey)).toBeUndefined()
      disconnected.push(id)
    },
    () => time
  )

  try {
    // Legacy fullTrust=0 row MUST NEVER be silently promoted to full trust!
    expect(devices.authorizePublicKey(legacyHalfTrustKey.publicKey)).toBeUndefined()
    expect(devices.listHubDevices().map((d) => d.deviceId)).toEqual([trustedId])
    expect(devices.authorizePublicKey(trustedKey.publicKey)?.deviceId).toBe(trustedId)

    // Reopen verifies the legacy fullTrust=0 record was purged from SQLite as well
    devices.close()
    devices = createDeviceRegistry(
      file,
      vi.fn(),
      (id) => {
        expect(devices.authorizePublicKey(trustedKey.publicKey)).toBeUndefined()
        disconnected.push(id)
      },
      () => time
    )
    expect(devices.authorizePublicKey(legacyHalfTrustKey.publicKey)).toBeUndefined()
    expect(devices.listHubDevices().map((d) => d.deviceId)).toEqual([trustedId])

    expect(devices.revoke(trustedId)).toBe(true)
    expect(devices.revoke(trustedId)).toBe(false)
    expect(disconnected).toEqual([trustedId])
    expect(devices.listHubDevices()).toEqual([])
  } finally {
    devices.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('throttles lastSeenAtMs updates to 24h without imposing automatic expiry on permanent devices and never resurrects revoked keys', () => {
  let time = 1_700_000_000_000
  const disconnected: string[] = []
  const devices = createDeviceRegistry(':memory:', vi.fn(), (id) => disconnected.push(id), () => time)
  try {
    const activeKey = generateEd25519KeyPair()
    const activeDev = devices.approvePublicKey({
      publicKey: activeKey.publicKey,
      name: 'Always-On iPad',
      hubId: 'lan',
      hubName: 'LAN'
    })
    expect(activeDev.expiresAtMs).toBe(NO_DEVICE_EXPIRY_MS)

    // Within 24h throttle window, touchActiveDevice is a no-op
    time += 12 * 3_600_000
    expect(devices.touchActiveDevice(activeDev.deviceId)).toBe(false)

    // Across 120 days, permanent paired personal device stays valid without any 30/90-day forced ceiling
    for (let day = 1; day <= 120; day += 1) {
      time += 24 * 3_600_000
      expect(devices.touchActiveDevice(activeDev.deviceId)).toBe(true)
      devices.sweep()
    }
    expect(disconnected).toEqual([])
    const current = devices.listHubDevices()[0]!
    expect(current.deviceId).toBe(activeDev.deviceId)
    expect(current.lastSeenAtMs).toBe(time)
    expect(current.expiresAtMs).toBe(NO_DEVICE_EXPIRY_MS)

    // Explicit revoke immediately removes & disconnects and prevents future touchActiveDevice resurrection
    expect(devices.revoke(activeDev.deviceId)).toBe(true)
    expect(disconnected).toEqual([activeDev.deviceId])
    time += 48 * 3_600_000
    expect(devices.touchActiveDevice(activeDev.deviceId)).toBe(false)
    expect(devices.authorizePublicKey(activeKey.publicKey)).toBeUndefined()
  } finally {
    devices.close()
  }
})
