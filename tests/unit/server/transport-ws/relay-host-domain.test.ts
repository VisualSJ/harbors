import { once } from 'node:events'
import { get } from 'node:http'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  COMPAT_PROTOCOL_TAG, HUB_CAPABILITIES, generateEd25519KeyPair, nodeIdFromPublicKey,
  officialBrowserOrigin, OFFICIAL_HUB_URL, parsePairUrl, relayHostLabel, relayHostNodeId, signHubChallenge
} from '@harbor/contracts'
import { createNodes } from '../../../../server/nodes/index.js'
import * as browser from '../../../../server/nodes/internal/browser-e2ee.js'
import * as secrets from '../../../../server/nodes/internal/secrets.js'
import * as connector from '../../../../server/nodes/internal/hub-connector.js'
import { createHubServer, runHubCli, type HubServerHandle } from '../../../../hub/index.js'

it('encodes the complete raw public key digest and rejects noncanonical suffixes', () => {
  const id = nodeIdFromPublicKey(Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('hex'))
  const label = 'mmg42klgyqzwneiskrelxms3j72bfje4omw3fsflyg4fqg6xcdoq'
  expect(relayHostLabel(id)).toBe(label)
  expect(relayHostNodeId(label + '.relay.test', 'relay.test')).toBe(id)
  expect(relayHostNodeId(label.slice(0, -1) + 'r.relay.test', 'relay.test')).toBeUndefined()
  expect(() => relayHostLabel(id.slice(1))).toThrow()
})

it('pins HTTP, WS roles and signed client targets to the requested origin on a two-node public relay', async () => {
  const domain = 'relay.example.test'
  const dir = await mkdtemp(join(tmpdir(), 'hb-origin-'))
  const nodes = [generateEd25519KeyPair(), generateEd25519KeyPair()]
  const ids = nodes.map(key => nodeIdFromPublicKey(key.publicKey))
  const hosts = ids.map(id => relayHostLabel(id) + '.' + domain)
  const browser = generateEd25519KeyPair()
  const clientId = nodeIdFromPublicKey(browser.publicKey)
  let hub!: HubServerHandle
  const sockets: WebSocket[] = []
  function connect(host: string, origin?: string) {
    const ws = new WebSocket(hub.wsUrl, { headers: { Host: host }, origin })
    sockets.push(ws)
    return ws
  }
  function read(host: string, path = '/') {
    return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      get(hub.httpUrl + path, { headers: { Host: host } }, res => {
        let body = ''
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode, body }))
      }).on('error', reject)
    })
  }
  const hello = { compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: 1, capabilities: HUB_CAPABILITIES }
  async function authenticate(ws: WebSocket, target: string, node?: typeof browser) {
    const { nonce } = JSON.parse(String((await once(ws, 'message'))[0]))
    ws.send(JSON.stringify(node ? {
      ...hello, type: 'hub.auth', role: 'node', nodeId: target, publicKey: node.publicKey,
      signature: signHubChallenge('node', nonce, target, target, node.secretKey), allowedClients: [clientId]
    } : {
      ...hello, type: 'hub.auth_client', clientId, publicKey: browser.publicKey, targetNodeId: target,
      signature: signHubChallenge('client', nonce, clientId, target, browser.secretKey)
    }))
  }
  try {
    await expect(createHubServer({ publicMode: true, hostDomain: '*.relay.test' })).rejects.toThrow('host-domain')
    await writeFile(join(dir, 'index.html'), '<html><head></head></html>')
    expect(await runHubCli(['start', '--host', '127.0.0.1', '--port', '0', '--public', '--host-domain', domain,
      '--static-dir', dir], { stdout() {}, onServerStarted(server) { hub = server } })).toBe(0)
    expect((await read(domain, '/healthz')).status).toBe(200)
    for (const bad of [domain, 'bad.' + domain, hosts[0] + '.evil', 'extra.' + hosts[0]]) {
      expect((await read(bad)).status).toBe(404)
    }
    for (const [i, key] of nodes.entries()) {
      const page = await read(hosts[i]!)
      expect(page.status).toBe(200)
      expect(page.body).toContain('name="harbor-host-domain" content="relay.example.test"')
      const ws = connect(domain)
      await authenticate(ws, ids[i]!, key)
      expect(JSON.parse(String((await once(ws, 'message'))[0])).type).toBe('hub.welcome')
    }
    for (const [i, host] of hosts.entries()) {
      const ws = connect(host, 'https://' + host)
      await authenticate(ws, ids[i]!)
      expect(JSON.parse(String((await once(ws, 'message'))[0])).type).toBe('hub.welcome')
    }
    for (const [host, origin] of [[domain, 'https://' + domain], [hosts[0]!, undefined],
      [hosts[0]!, 'https://' + hosts[1]], [hosts[0]!, 'http://' + hosts[0]]] as const) {
      await expect(once(connect(host, origin), 'open')).rejects.toThrow('403')
    }
    for (const [host, role] of [[domain, 'client'], [hosts[0]!, 'client'], [hosts[0]!, 'node']] as const) {
      const ws = connect(host, host === domain ? undefined : 'https://' + host)
      await authenticate(ws, ids[1]!, role === 'node' ? nodes[1] : undefined)
      expect((await once(ws, 'close'))[0]).toBe(4001)
    }
  } finally {
    for (const ws of sockets) ws.close()
    await hub?.close()
    await rm(dir, { recursive: true, force: true })
  }
})

async function officialFixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'hb-official-address-'))
  vi.stubEnv('HARBOR_OFFICIAL_HUB_URL', '')
  const mock = vi.spyOn(connector, 'createHubConnector').mockImplementation(options => ({
    ...options, isOnline: () => true, waitUntilConnected: async () => true, getLinkState: () => 'connected',
    getRttMs: () => 1, getLastError: () => undefined, getLastCompatError: () => undefined,
    getNegotiation: () => undefined, syncPolicy() {}, queryDirectory() {}, sendRelay: () => false,
    measureRttNow() {}, close() {}
  }))
  const makeNodes = (overrides: Partial<Parameters<typeof createNodes>[0]> = {}) => createNodes({
    ...overrides,
    dataDir, loopbackOnly: true, pairWebBaseUrl: 'https://shared.example.test', changed() {}, execute: async () => ({}),
    openWorkbench: () => ({ call: async () => ({}), close() {} })
  })
  return {
    dataDir, makeNodes, mock,
    async cleanup() {
      mock.mockRestore()
      vi.unstubAllEnvs()
      await rm(dataDir, { recursive: true, force: true })
    }
  }
}

it('rotates official browser invitations on a stable address and keeps peer invitations on the public socket', async () => {
  const { makeNodes, cleanup, mock } = await officialFixture()
  let nodes = makeNodes()
  try {
    await nodes.restore()
    expect((await nodes.manageHub({ action: 'setOfficial', enabled: true })).ok).toBe(true)
    expect(mock).toHaveBeenCalledWith(expect.objectContaining({ url: OFFICIAL_HUB_URL }))
    expect(nodes.hubStatus().directEnabled).toBe(false)
    expect((await nodes.manageHub({ action: 'setDirect', enabled: true })).ok).toBe(true)
    expect(nodes.hubStatus().directEnabled).toBe(true)
    expect((await nodes.manageHub({ action: 'setDirect', enabled: false })).ok).toBe(true)
    expect(nodes.hubStatus().directEnabled).toBe(false)
    const status = nodes.hubStatus()
    const origin = officialBrowserOrigin(status.nodeId)
    expect(status.officialWebUrl).toBe(origin)
    async function invite(kind: 'device' | 'node') {
      const result = await nodes.manageHub({ action: 'createInvite', hubId: 'official', kind })
      if (!result.ok) throw Error(result.error.message)
      const parsed = parsePairUrl(result.value.invite!.url)
      if (!parsed.ok) throw Error(parsed.error.message)
      return parsed.value
    }
    const first = await invite('device')
    const next = await invite('device')
    for (const ticket of [first, next]) {
      expect(ticket).toMatchObject({ nodeId: status.nodeId, httpOrigin: origin, hubWsUrl: 'wss://' + new URL(origin).host + '/ws' })
    }
    expect(first.inviteId).not.toBe(next.inviteId)
    expect(first.oneTimeSecret).not.toBe(next.oneTimeSecret)
    expect((await invite('node')).hubWsUrl).toBe(OFFICIAL_HUB_URL)
    expect(nodes.hubStatus().officialInviteUrl).toBeUndefined()

    const enabling = nodes.manageHub({ action: 'setDirect', enabled: true })
    await nodes.manageHub({ action: 'setDirect', enabled: false })
    expect((await enabling).ok).toBe(false)
    expect(nodes.hubStatus().directEnabled).toBe(false)
    expect((await nodes.manageHub({ action: 'setDirect', enabled: true })).ok).toBe(true)
    await nodes.close()
    nodes = makeNodes()
    await nodes.restore()
    expect(nodes.hubStatus().directEnabled).toBe(true)

    const write = secrets.writePrivateJsonAtomic
    const failState = vi.spyOn(secrets, 'writePrivateJsonAtomic').mockImplementation((path, data, mode) => {
      if (path.endsWith('state.json')) throw Error('disk full')
      write(path, data, mode)
    })
    try {
      expect((await nodes.manageHub({ action: 'setDirect', enabled: false })).ok).toBe(false)
      expect(nodes.hubStatus().directEnabled).toBe(false)
    } finally { failState.mockRestore() }
    await nodes.close()
    nodes = makeNodes()
    await nodes.restore()
    expect(nodes.hubStatus().directEnabled).toBe(false)
  } finally {
    await nodes.close()
    await cleanup()
  }
})

it('includes public STUN with official P2P and revokes it with direct or device access', async () => {
  const { makeNodes, cleanup } = await officialFixture()
  let nodes = makeNodes()
  const grant = { action: 'setDirect', enabled: true }
  const restart = async () => {
    await nodes.close()
    nodes = makeNodes()
    await nodes.restore()
  }
  try {
    await nodes.restore()
    expect((await nodes.manageHub(grant)).ok).toBe(false)
    await nodes.manageHub({ action: 'setOfficial', enabled: true })
    expect((await nodes.manageHub(grant, () => false)).ok).toBe(false)
    expect((await nodes.manageHub({ ...grant, publicStun: 'true' })).ok).toBe(false)
    expect((await nodes.manageHub(grant)).ok).toBe(true)
    await restart()
    expect(nodes.hubStatus()).toMatchObject({ directEnabled: true, publicStunEnabled: true })
    await nodes.manageHub({ action: 'setDirect', enabled: true })
    expect(nodes.hubStatus()).toMatchObject({ directEnabled: true, publicStunEnabled: true })
    await nodes.manageHub({ ...grant, enabled: false })
    expect(nodes.hubStatus()).toMatchObject({ directEnabled: false, publicStunEnabled: false })
    expect((await nodes.manageHub(grant)).ok).toBe(true)
    expect(nodes.hubStatus().publicStunEnabled).toBe(true)
    await nodes.manageHub({ action: 'setAccess', kind: 'device', enabled: false, preserveLan: true })
    expect(nodes.hubStatus().publicStunEnabled).toBe(false)
    expect((await nodes.manageHub(grant)).ok).toBe(false)
    await nodes.manageHub({ action: 'setAccess', kind: 'device', enabled: true, preserveLan: true })
    expect(nodes.hubStatus().publicStunEnabled).toBe(false)
    const pending = nodes.manageHub(grant)
    await nodes.manageHub({ action: 'setOfficial', enabled: false })
    expect((await pending).ok).toBe(false)
    await restart()
    await nodes.manageHub({ action: 'setOfficial', enabled: true })
    expect(nodes.hubStatus()).toMatchObject({ directEnabled: false, publicStunEnabled: false })
  } finally {
    await nodes.close()
    await cleanup()
  }
})

it('ignores the legacy public STUN flag and stops both paths synchronously on disable', async () => {
  const { makeNodes, cleanup } = await officialFixture()
  const manager = vi.spyOn(browser, 'createBrowserE2eeManager')
  type Options = Parameters<typeof createNodes>[0]
  const nodes = makeNodes({
    devices: { listHubDevices: () => [], allowedDeviceIds: () => [] } as unknown as Options['devices'],
    authz: {} as Options['authz'],
    getBrowserBridge: () => ({} as browser.BrowserE2eeManagerDeps['bridge'])
  })
  try {
    await nodes.restore()
    await nodes.manageHub({ action: 'setOfficial', enabled: true })
    nodes.disconnectDevice('test')
    const { allowPublicStun } = manager.mock.calls[0]![0]
    const created = manager.mock.results[0]!
    if (created.type !== 'return') throw Error('Browser manager unavailable')
    const update = vi.spyOn(created.value, 'updateDirect')
    expect(allowPublicStun?.()).toBe(false)
    expect((await nodes.manageHub({ action: 'setDirect', enabled: true, publicStun: true })).ok).toBe(true)
    expect(allowPublicStun?.()).toBe(true)
    await nodes.manageHub({ action: 'setDirect', enabled: true, publicStun: false })
    expect(allowPublicStun?.()).toBe(true)
    const switching = nodes.manageHub({ action: 'setDirect', enabled: false })
    expect(allowPublicStun?.()).toBe(false)
    expect(update).toHaveBeenLastCalledWith(false)
    expect((await switching).ok).toBe(true)
    expect(update).toHaveBeenLastCalledWith(false)
    expect(allowPublicStun?.()).toBe(false)
  } finally {
    await nodes.close()
    manager.mockRestore()
    await cleanup()
  }
})

it('upgrades valid legacy direct grants and rejects mismatched or exposed nonces', async () => {
  const { dataDir, makeNodes, cleanup } = await officialFixture()
  const path = join(dataDir, 'nodes', 'direct-consent.json')
  let nodes = makeNodes()
  try {
    await nodes.restore()
    await nodes.manageHub({ action: 'setOfficial', enabled: true })
    for (const variant of ['legacy', 'mismatch', 'exposed']) {
      if (variant === 'exposed' && process.platform === 'win32') continue
      expect((await nodes.manageHub({ action: 'setDirect', enabled: true, publicStun: true })).ok).toBe(true)
      await nodes.close()
      const { nonce } = secrets.readPrivateJsonFile<{ nonce: string }>(path)
      if (variant === 'legacy') secrets.writePrivateJsonAtomic(path, { nonce })
      if (variant === 'mismatch') secrets.writePrivateJsonAtomic(path, { nonce: '0'.repeat(32), publicStun: true })
      if (variant === 'exposed') await chmod(path, 0o644)
      nodes = makeNodes()
      await nodes.restore()
      expect(nodes.hubStatus()).toMatchObject({ directEnabled: variant === 'legacy', publicStunEnabled: variant === 'legacy' })
    }
  } finally {
    await nodes.close()
    await cleanup()
  }
})

it.each(['direct-consent.json', 'state.json'])('fails closed across restart when %s cannot be saved', async file => {
  const { makeNodes, cleanup } = await officialFixture()
  let nodes = makeNodes()
  const grant = { action: 'setDirect', enabled: true }
  try {
    await nodes.restore()
    await nodes.manageHub({ action: 'setOfficial', enabled: true })
    expect((await nodes.manageHub(grant)).ok).toBe(true)
    const write = secrets.writePrivateJsonAtomic
    const fail = vi.spyOn(secrets, 'writePrivateJsonAtomic').mockImplementation((path, data, mode) => {
      if (path.endsWith(file)) throw Error('disk full')
      write(path, data, mode)
    })
    try {
      expect((await nodes.manageHub({ ...grant, publicStun: false })).ok).toBe(false)
      expect((await nodes.manageHub(grant)).ok).toBe(false)
      expect(nodes.hubStatus()).toMatchObject({ directEnabled: false, publicStunEnabled: false })
    } finally { fail.mockRestore() }
    await nodes.close()
    nodes = makeNodes()
    await nodes.restore()
    expect(nodes.hubStatus()).toMatchObject({ directEnabled: false, publicStunEnabled: false })
  } finally {
    await nodes.close()
    await cleanup()
  }
})

it('advertises full ICE only on the explicitly configured official public Hub', async () => {
  for (const [domain, enabled, advertised] of [
    ['relay.example.test', '1', false], ['relay.itharbors.com', '', false], ['relay.itharbors.com', '1', true]
  ] as const) {
    vi.stubEnv('HARBOR_DIRECT_STUN', enabled)
    const hub = await createHubServer({ host: '127.0.0.1', port: 0, publicMode: true, hostDomain: domain })
    const socket = new WebSocket(hub.wsUrl, { headers: { Host: domain } })
    try {
      const challenge = JSON.parse(String((await once(socket, 'message'))[0]))
      expect(challenge.capabilities.includes('direct-full-v1')).toBe(advertised)
    } finally {
      socket.terminate()
      await hub.close()
      vi.unstubAllEnvs()
    }
  }
})
