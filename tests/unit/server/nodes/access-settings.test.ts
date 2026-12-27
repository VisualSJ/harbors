import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as secrets from '../../../../server/nodes/internal/secrets.js'
import { createNodes } from '../../../../server/nodes/index.js'

const network = vi.hoisted(() => ({ vpn: true, starts: 0 }))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(),
  networkInterfaces: () => ({
    en0: [{ family: 'IPv4', internal: false, address: '192.168.1.102' }],
    utun1: network.vpn ? [{ family: 'IPv4', internal: false, address: '100.64.0.12' }] : []
  })
}))

// Exercise the real server and connector without exposing a test port to the network.
vi.mock('@harbor/hub', async original => {
  const hub = await original<typeof import('../../../../hub/index.js')>()
  return {
    ...hub,
    createHubServer(options: Parameters<typeof hub.createHubServer>[0]) {
      expect(options.host).toBe('0.0.0.0')
      network.starts++
      return hub.createHubServer({ ...options, host: '127.0.0.1', port: 0 })
    }
  }
})

function openHost(dataDir: string) {
  return createNodes({
    dataDir, loopbackOnly: false, lanLoopbackOnly: false,
    changed() {}, execute: async () => ({}),
    openWorkbench: () => ({ call: async () => ({}), close() {} })
  })
}

it('persists independent invitation addresses and guards both kinds on one listener', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'hb-access-'))
  network.vpn = true
  network.starts = 0
  const open = () => openHost(dataDir)
  let nodes = open()
  type Kind = 'device' | 'node'
  const toggle = (kind: Kind, enabled: boolean) => nodes.manageHub({ action: 'setAccess', kind, enabled })
  const choose = (kind: Kind, host: string | null) => nodes.manageHub({ action: 'setInviteHost', kind, host })
  const invite = (kind: Kind) => nodes.manageHub({ action: 'createInvite', kind, hubId: 'lan' })
  try {
    await nodes.restore()
    expect(await toggle('node', true)).toMatchObject({ ok: true, value: { accessEnabled: { node: true, device: false } } })
    expect((await invite('device')).ok).toBe(false)
    expect((await toggle('device', true)).ok).toBe(true)
    expect((await choose('node', '192.168.1.102')).ok).toBe(true)
    expect((await choose('device', '100.64.0.12')).ok).toBe(true)
    expect((await choose('device', '192.0.2.99')).ok).toBe(false)
    expect(await invite('node')).toMatchObject({ value: { invite: { url: expect.stringContaining('192.168.1.102:') } } })
    expect(await invite('device')).toMatchObject({ value: { invite: { url: expect.stringContaining('100.64.0.12:') } } })
    expect(network.starts).toBe(1)
    expect((await toggle('node', false)).ok).toBe(true)
    expect((await invite('node')).ok).toBe(false)
    expect((await invite('device')).ok).toBe(true)
    await nodes.close()
    nodes = open()
    await nodes.restore()
    expect(nodes.hubStatus()).toMatchObject({
      accessEnabled: { node: false, device: true },
      inviteHosts: { node: '192.168.1.102', device: '100.64.0.12' }
    })
    network.vpn = false
    expect((await invite('device')).ok).toBe(false)
    expect((await choose('device', null)).ok).toBe(true)
    expect(await invite('device')).toMatchObject({ value: { invite: { url: expect.stringContaining('192.168.1.102:') } } })
    expect(await toggle('device', false)).toMatchObject({ value: { allowLan: false } })
  } finally {
    await nodes.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('withdraws the device invitation on interface loss without silently changing its selected address', async () => {
  network.vpn = true
  const dataDir = mkdtempSync(join(tmpdir(), 'hb-access-'))
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const nodes = openHost(dataDir)
  const invite = () => nodes.manageHub({ action: 'createInvite', kind: 'device', hubId: 'lan' })
  try {
    await nodes.restore()
    expect((await nodes.manageHub({ action: 'setAccess', kind: 'device', enabled: true })).ok).toBe(true)
    expect((await nodes.manageHub({ action: 'setInviteHost', kind: 'device', host: '100.64.0.12' })).ok).toBe(true)
    expect(await invite()).toMatchObject({ value: { invite: { url: expect.stringContaining('100.64.0.12:') } } })
    const firstDeadline = nodes.hubStatus().lanInviteExpiresAtMs
    expect(firstDeadline).toEqual(expect.any(Number))
    network.vpn = false
    await vi.advanceTimersByTimeAsync(2000)
    expect(nodes.hubStatus().lanInviteExpiresAtMs).toBeUndefined()
    expect(nodes.hubStatus().inviteHosts?.device).toBe('100.64.0.12')
    expect((await invite()).ok).toBe(false)
    network.vpn = true
    await vi.advanceTimersByTimeAsync(2000)
    // Reading status issues a fresh invitation once the selected address returns.
    expect(nodes.hubStatus().lanInviteExpiresAtMs).toBeGreaterThan(firstDeadline!)
    expect(await invite()).toMatchObject({ value: { invite: { url: expect.stringContaining('100.64.0.12:') } } })
  } finally {
    network.vpn = true
    await nodes.close()
    vi.useRealTimers()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('rolls back failed address and access changes while leaving the other kind available', async () => {
  network.vpn = true
  const dataDir = mkdtempSync(join(tmpdir(), 'hb-access-'))
  const nodes = openHost(dataDir)
  const write = vi.spyOn(secrets, 'writeNodeSecrets')
  const fail = () => { throw Error('storage unavailable') }
  try {
    await nodes.restore()
    expect((await nodes.manageHub({ action: 'setAccess', kind: 'node', enabled: true })).ok).toBe(true)
    const choose = (host: string) => nodes.manageHub({ action: 'setInviteHost', kind: 'node', host })
    expect((await choose('192.168.1.102')).ok).toBe(true)
    write.mockImplementationOnce(fail)
    expect((await choose('100.64.0.12')).ok).toBe(false)
    expect(nodes.hubStatus().inviteHosts?.node).toBe('192.168.1.102')
    write.mockImplementationOnce(fail)
    expect((await nodes.manageHub({ action: 'setAccess', kind: 'device', enabled: true })).ok).toBe(false)
    expect(nodes.hubStatus().accessEnabled).toEqual({ node: true, device: false })
    const invite = (kind: 'node' | 'device') => nodes.manageHub({ action: 'createInvite', kind, hubId: 'lan' })
    expect((await invite('device')).ok).toBe(false)
    expect(await invite('node')).toMatchObject({ value: { invite: { url: expect.stringContaining('192.168.1.102:') } } })
  } finally {
    write.mockRestore()
    await nodes.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
