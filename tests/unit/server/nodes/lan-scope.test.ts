import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection } from 'node:net'
import { expect, it } from 'vitest'
import { createHubServer } from '@harbor/hub'
import { createNodes } from '../../../../server/nodes/index.js'

function reachable(host: string, port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host, port })
    socket.on('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => resolve(false))
  })
}

it('listens only on the requested addresses, shares a port and closes all listeners', async () => {
  const options = { host: '127.0.0.1', port: 0, secret: 'a'.repeat(64) }
  const hub = await createHubServer({ ...options, additionalHosts: ['::1'] })
  try {
    for (const ip of ['127.0.0.1', '::1']) expect(await reachable(ip, hub.port)).toBe(true)
  } finally {
    await hub.close()
  }
  expect(await reachable('::1', hub.port)).toBe(false)
  const single = await createHubServer(options)
  try {
    expect(await reachable('::1', single.port)).toBe(false)
    await expect(
      createHubServer({ ...options, host: '::1', port: single.port, additionalHosts: [options.host] })
    ).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(await reachable('::1', single.port)).toBe(false)
  } finally {
    await single.close()
  }
})

it('persists the explicit LAN scope across restart and rejects unavailable addresses', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'hb-scope-'))
  const open = () =>
    createNodes({
      dataDir,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      changed() {},
      execute: async () => ({}),
      openWorkbench: () => ({ call: async () => ({}), close() {} })
    })
  let nodes = open()
  const hosts = ['127.0.0.1']
  try {
    await nodes.restore()
    for (const invalid of [[], ['0.0.0.0'], ['192.0.2.100']]) {
      expect((await nodes.manageHub({ action: 'setLan', enabled: true, hosts: invalid })).ok).toBe(false)
    }
    expect(
      await nodes.manageHub({ action: 'setAccess', enabled: true, kind: 'node', preserveLan: true })
    ).toMatchObject({ ok: true, value: { allowLan: false, accessEnabled: { node: true, device: false } } })
    expect(await nodes.manageHub({ action: 'setLan', enabled: true, hosts })).toMatchObject({
      ok: true,
      value: { allowLan: true, lanBindHosts: hosts }
    })
    expect((await nodes.manageHub({ action: 'createInvite', kind: 'device', hubId: 'lan' })).ok).toBe(false)
    expect(await nodes.manageHub({ action: 'createInvite', kind: 'node', hubId: 'lan', host: hosts[0] })).toMatchObject(
      { ok: true, value: { invite: { kind: 'node' } } }
    )
    await nodes.close()
    nodes = open()
    await nodes.restore()
    expect(nodes.hubStatus()).toMatchObject({ allowLan: true, lanBindHosts: hosts })
    expect((await nodes.manageHub({ action: 'createInvite', hubId: 'lan', host: '192.0.2.100' })).ok).toBe(false)
  } finally {
    await nodes.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it.each(['host', 'hosts'] as const)('initializes fresh LAN access for %s', async (key) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'hb-scope-'))
  const open = () =>
    createNodes({
      dataDir,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      changed() {},
      execute: async () => ({}),
      openWorkbench: () => ({ call: async () => ({}), close() {} })
    })
  const nodes = open()
  try {
    await nodes.restore()
    const scope = key === 'host' ? { host: '127.0.0.1' } : { hosts: ['127.0.0.1'] }
    expect(await nodes.manageHub({ action: 'setLan', enabled: true, ...scope })).toMatchObject({
      ok: true,
      value: { allowLan: true, accessEnabled: { node: key === 'host', device: key === 'host' } }
    })
  } finally {
    await nodes.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
