import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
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

it('persists independent invitation addresses and guards both kinds on one listener', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'hb-access-'))
  const open = () => createNodes({
    dataDir, loopbackOnly: false, lanLoopbackOnly: false,
    changed() {}, execute: async () => ({}),
    openWorkbench: () => ({ call: async () => ({}), close() {} })
  })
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
