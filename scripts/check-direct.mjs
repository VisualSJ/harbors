// After build:full, run with Chrome and PLAYWRIGHT_CORE pointing at a local
// playwright-core installation. All HTTP and WS routes terminate in this test.
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { hostDirect } from '../server/dist/nodes/internal/direct-host.js'
import { createBrowserE2eeManager } from '../server/dist/nodes/internal/browser-e2ee.js'
import {
  generateEd25519KeyPair,
  nodeIdFromPublicKey,
  officialBrowserOrigin,
  OFFICIAL_HUB_URL,
  deriveCanonicalHubKey,
  encodeBinaryRelay,
  decodeBinaryRelay,
  randomHex,
  HUB_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  MAX_HUB_FRAME_BYTES
} from '@harbor/contracts'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core')
const bundle = await build({
  entryPoints: ['frontend/protocol-client/index.ts'],
  bundle: true,
  write: false,
  globalName: 'api',
  platform: 'browser'
})
const key = generateEd25519KeyPair()
const nodeId = nodeIdFromPublicKey(key.publicKey)
const origin = officialBrowserOrigin(nodeId)
const blocked = process.argv.includes('--mdns-blocked')
const localOnly = process.argv.includes('--mdns-only') || blocked
// With --mdns-public the resolver blocks mDNS but the public candidates remain.
const withAlias = localOnly || process.argv.includes('--mdns-public')
const aliases = new Set()
const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--host-resolver-rules=MAP * ~NOTFOUND' + (localOnly && !blocked ? ', EXCLUDE *.local' : '')]
})
const page = await browser.newPage()
const caps = {
  compatTag: COMPAT_PROTOCOL_TAG,
  protocolVersion: COMPAT_PROTOCOL_VERSION,
  capabilities: [...HUB_CAPABILITIES],
  maxFrameBytes: MAX_HUB_FRAME_BYTES
}
let interrupt = false
let socket,
  clientId,
  enabled = false,
  active = false,
  rtc,
  direct = 0,
  relay = 0,
  attachment
const requests = []
const manager = createBrowserE2eeManager({
  identity: { ...key, nodeId },
  authz: { authorize: () => ({ allowed: true, code: 'ALLOWED', reason: 'fixture' }) },
  getCanonicalHubKey: () => deriveCanonicalHubKey({ url: OFFICIAL_HUB_URL }),
  getRelayNegotiation: () => ({ effectiveCapabilities: caps.capabilities, maxFrameBytes: caps.maxFrameBytes }),
  devices: {
    authorizePublicKey: (publicKey) =>
      nodeIdFromPublicKey(publicKey) === clientId
        ? { deviceId: clientId, publicKey, name: 'test', hubId: 'official', hubName: 'test' }
        : undefined
  },
  bridge: {
    bootId: 'test',
    onConnect() {},
    onDisconnect() {},
    async onRpcRequest(_, req) {
      requests.push(req.params.id)
      return { id: req.id, result: req.params }
    },
    transferAttachment(_, method, params, native) {
      assert.ok(native)
      if (method === 'attachment.upload') attachment = params.data
      const meta = { id: 'file', size: attachment.length, name: 'test.txt', mimeType: 'text/plain' }
      return method === 'attachment.upload' ? meta : { meta, data: attachment }
    }
  },
  getLocalName: () => 'Test',
  getHubName: () => 'Test',
  verifyAndBindInvite: () => false,
  onQueueSasApproval() {},
  onAuthPolicyChanged() {},
  sendRelay(_, toId, channelId, payload) {
    if (payload.kind === 'e2ee.frame' && typeof payload.data !== 'string') {
      const b = encodeBinaryRelay(toId, channelId, payload, nodeId)
      relay += b.length
      socket.send(Buffer.from(b))
    } else socket.send(JSON.stringify({ type: 'hub.relay', fromId: nodeId, toId, channelId, payload }))
    return true
  },
  allowDirect: () => enabled,
  directFactory: async (events) => {
    rtc = await hostDirect({
      localName: withAlias ? events.localName : undefined,
      current: events.current,
      open(pipe) {
        active = true
        events.open(pipe)
      },
      failed() {
        active = false
        events.failed()
      },
      message(b) {
        direct += b.length
        if (interrupt && b.length > 1024) {
          interrupt = false
          rtc.close()
          return
        }
        events.message(b)
      }
    })
    if (withAlias) {
      const original = rtc.describe
      rtc.describe = async () => {
        const raw = await original()
        const name = events.localName
        if (!name || aliases.has(name)) throw Error('Missing or reused mDNS alias')
        const lines = raw
          .split('\r\n')
          .filter((line) => !line.startsWith('a=candidate:') || line.split(' ')[4] === name)
        if (lines.filter((line) => line.startsWith('a=candidate:')).length !== 1) throw Error('No mDNS candidate')
        aliases.add(name)
        return localOnly ? lines.join('\r\n') : raw
      }
    }
    return rtc
  }
})
try {
  await page.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<meta name="harbor-access" content="hub">' })
  )
  await page.routeWebSocket('**/*', (ws) => {
    socket = ws
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') relay += raw.length
      const msg = typeof raw === 'string' ? JSON.parse(raw) : decodeBinaryRelay(raw, false, MAX_HUB_FRAME_BYTES)
      if (msg.type === 'hub.auth_client') {
        clientId = msg.clientId
        ws.send(
          JSON.stringify({
            ...caps,
            type: 'hub.welcome',
            connectionId: 'hc_1',
            actorId: clientId,
            role: 'client',
            serverTimeMs: Date.now(),
            wireVersion: COMPAT_PROTOCOL_VERSION,
            effectiveCapabilities: caps.capabilities
          })
        )
      } else if (msg.type === 'hub.relay') manager.handleRelay('official', clientId, msg.channelId, msg.payload)
      else if (msg.type === 'hub.ping') ws.send(JSON.stringify({ type: 'hub.pong', ts: msg.ts }))
    })
    ws.send(JSON.stringify({ ...caps, type: 'hub.challenge', nonce: randomHex(16), serverTimeMs: Date.now() }))
  })
  await page.goto(origin)
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const result = await page.evaluate(async (nodeId) => {
    const wsUrl = 'wss://' + location.host + '/ws'
    api.saveStoredHubTarget({ nodeId, hubWsUrl: wsUrl, pairedAtMs: Date.now() })
    window.client = api.createProtocolClient({ wsUrl, token: 'e2ee' })
    return (await client.connect()).ok
  }, nodeId)
  assert.ok(result, 'E2EE connection failed')
  async function round(id) {
    const elapsed = await page.evaluate(async (id) => {
      const start = performance.now()
      const response = await client.call('item.update', { id }, 5000)
      if (!response.ok || response.value.id !== id) throw Error('RPC failed')
      const data = new Uint8Array(262144)
      for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536))
      const uploaded = await client.uploadChatAttachment('s', new File([data], 'test.txt', { type: 'text/plain' }))
      if (!uploaded.ok) throw Error('upload failed')
      const read = await client.fetchChatAttachment('s', 'file')
      if (!read.ok) throw Error('read failed')
      const bytes = new Uint8Array(await read.value.blob.arrayBuffer())
      if (bytes.length !== data.length || !data.every((b, i) => b === bytes[i])) throw Error('corrupt attachment')
      return Math.round(performance.now() - start)
    }, id)
    console.log(id, elapsed, 'ms')
  }
  console.log(browser.version())
  await round('relay')
  assert.equal(rtc, undefined)
  enabled = true
  manager.updateDirect(true)
  for (let i = 0; i < 160 && !active; i++) await delay(100)
  if (blocked) {
    assert.equal(aliases.size, 1)
    assert.ok(!active)
    await round('blocked')
    assert.equal(direct, 0)
    console.log('Blocked mDNS stayed on relay')
  } else {
    assert.ok(active, 'No eligible address or ICE failed')
    await delay(100)
    const before = relay
    await round('direct')
    assert.equal(relay, before)
    assert.ok(direct > 262144)
    console.log('direct inbound bytes', direct, 'relay data bytes during direct', relay - before)
    interrupt = true
    await round('cut-mid-upload')
    for (let i = 0; i < 50 && active; i++) await delay(100)
    assert.ok(!active)
    await round('fallback')
    assert.ok(relay > before)
    assert.equal(interrupt, false)
    manager.updateDirect(true)
    for (let i = 0; i < 160 && !active; i++) await delay(100)
    assert.ok(active)
    enabled = false
    manager.updateDirect(false)
    await round('disabled')
    assert.deepEqual(requests, ['relay', 'direct', 'cut-mid-upload', 'fallback', 'disabled'])
    if (withAlias) assert.equal(aliases.size, 2)
  }
  await page.evaluate(() => client.disconnect())
} finally {
  manager.closeAll()
  await browser.close()
}
