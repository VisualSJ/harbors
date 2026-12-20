import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDeviceRegistry } from '../../../../server/auth/index.js'

it('binds an approval to one short-lived ticket and never grants authority to a comparison code', () => {
  let time = 100
  const changed = vi.fn()
  const devices = createDeviceRegistry(':memory:', changed, vi.fn(), () => time)
  try {
    const a = devices.request('\u202ephone\n', '10.1.2.3', 'ua')
    const b = devices.request('tablet', '10.1.2.3', 'ua')
    const [phone, tablet] = devices.pending()
    expect(phone?.name).toBe('phone')
    expect(phone?.code).toMatch(/^\d{6}$/)
    expect(devices.decide(phone!.requestId, true, true)).toBe(true)
    expect(devices.decide(phone!.requestId, false)).toBe(false)
    expect(devices.poll(phone!.code).status.state).toBe('expired')
    expect(devices.authorize(a.secret)).toBeUndefined()
    expect(devices.poll(b.secret).status.state).toBe('pending')
    expect(devices.decide(tablet!.requestId, false)).toBe(true)
    expect(devices.poll(b.secret)).toEqual({ status: { state: 'denied' } })
    const grant = devices.poll(a.secret)
    expect(grant.deviceSecret).toBeTruthy()
    expect(devices.list()[0]?.multiHost).toBe(true)
    expect(devices.poll(a.secret).status.state).toBe('expired')
    expect(devices.authorize(grant.deviceSecret!)).toBe(devices.list()[0]?.deviceId)

    const late = devices.request('late', '10.1.2.3', 'ua')
    const request = devices.pending()[0]!
    devices.decide(request.requestId, true)
    time += 120_000
    expect(devices.poll(late.secret).status.state).toBe('expired')
    const cancelled = devices.request('cancelled', '10.1.2.3', 'ua')
    devices.cancelAll()
    expect(devices.poll(cancelled.secret).status.state).toBe('expired')
    expect(devices.list()).toHaveLength(1)
    expect(changed).toHaveBeenCalled()
  } finally { devices.close() }
})

it('persists only a digest, invalidates before disconnect and expires independently after 30 days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harbor-device-'))
  const file = join(dir, 'devices.db')
  let time = 1000
  const credentials = new Map<string, string>()
  const disconnected: string[] = []
  const open = (): ReturnType<typeof createDeviceRegistry> => createDeviceRegistry(file, vi.fn(), id => {
    expect(devices.authorize(credentials.get(id)!)).toBeUndefined()
    disconnected.push(id)
  }, () => time)
  let devices = open()
  function pair(name: string) {
    const req = devices.request(name, '192.168.1.5', 'ua')
    devices.decide(devices.pending()[0]!.requestId, true)
    const grant = devices.poll(req.secret).deviceSecret!
    const id = devices.authorize(grant)!
    credentials.set(id, grant)
    return { grant, id }
  }
  try {
    const a = pair('A')
    const b = pair('B')
    const pending = devices.request('C', '192.168.1.6', 'ua')
    devices.close()
    devices = open()
    expect(devices.authorize(a.grant)).toBe(a.id)
    expect(devices.poll(pending.secret).status.state).toBe('expired')
    expect(JSON.stringify(devices.list())).not.toContain(a.grant)
    for (const value of [a.grant, b.grant, pending.secret]) expect(readFileSync(file).includes(value)).toBe(false)
    expect(devices.revoke(a.id)).toBe(true)
    expect(devices.revoke(a.id)).toBe(false)
    expect(disconnected).toEqual([a.id])
    expect(devices.authorize(b.grant)).toBe(b.id)
    time += 30 * 86_400_000
    expect(devices.authorize(b.grant)).toBeUndefined()
    devices.sweep()
    devices.sweep()
    expect(devices.list()).toEqual([])
    expect(disconnected).toEqual([a.id, b.id])
  } finally {
    devices.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('slides 30-day expiry forward for active Ed25519 devices with 24h throttling while immediate revoke always disconnects', async () => {
  const { generateEd25519KeyPair } = await import('@harbor/contracts')
  let time = 1_700_000_000_000
  const disconnected: string[] = []
  const devices = createDeviceRegistry(':memory:', vi.fn(), (id) => disconnected.push(id), () => time)
  try {
    const activeKey = generateEd25519KeyPair()
    const idleKey = generateEd25519KeyPair()
    const activeDev = devices.approvePublicKey({
      publicKey: activeKey.publicKey,
      name: 'Always-On iPad',
      hubId: 'lan',
      hubName: 'LAN',
      multiHost: true
    })
    const idleDev = devices.approvePublicKey({
      publicKey: idleKey.publicKey,
      name: 'Offline Phone',
      hubId: 'lan',
      hubName: 'LAN',
      multiHost: false
    })

    const initialExpiry = activeDev.expiresAtMs

    // Within 24h throttle window, touchActiveDevice is a no-op
    time += 12 * 3_600_000
    expect(devices.touchActiveDevice(activeDev.deviceId)).toBe(false)
    expect(devices.listHubDevices().find((d) => d.deviceId === activeDev.deviceId)?.expiresAtMs).toBe(initialExpiry)

    // Slide forward across 35 days with periodic daily activity; active device survives sweep, idle device expires
    for (let day = 1; day <= 35; day += 1) {
      time += 24 * 3_600_000
      expect(devices.touchActiveDevice(activeDev.deviceId)).toBe(true)
      devices.sweep()
    }

    expect(disconnected).toEqual([idleDev.deviceId])
    const remaining = devices.listHubDevices()
    expect(remaining.map((d) => d.deviceId)).toEqual([activeDev.deviceId])
    expect(remaining[0]!.expiresAtMs).toBe(time + 30 * 86_400_000)

    // Explicit admin revoke immediately removes & disconnects and prevents future touchActiveDevice resurrection
    expect(devices.revoke(activeDev.deviceId)).toBe(true)
    expect(disconnected).toEqual([idleDev.deviceId, activeDev.deviceId])
    time += 48 * 3_600_000
    expect(devices.touchActiveDevice(activeDev.deviceId)).toBe(false)
    expect(devices.authorizePublicKey(activeKey.publicKey)).toBeUndefined()
  } finally {
    devices.close()
  }
})
