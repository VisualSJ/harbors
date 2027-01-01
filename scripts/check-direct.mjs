// After build:full, run with Chrome and PLAYWRIGHT_CORE pointing at a local
// playwright-core installation. All HTTP and WS routes terminate in this test.
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { createHostPeer } from '../server/dist/nodes/internal/direct-host.js'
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
  CONTINUITY, ROUTE_PROBE, DIRECT, DIRECT_FULL, DIRECT_ROAM, DIRECT_MDNS, HUB_CAPABILITIES, SERVER_CAPABILITIES,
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
const drop = process.argv.includes('--stun-drop')
const mapped = process.argv.includes('--synthetic-srflx')
const publicStun = process.argv.includes('--public-stun-loopback')
const fullIce = publicStun || process.argv.includes('--stun') || drop || mapped
const { methods, classes, Message, parseMessage } = createRequire(new URL('../server/package.json', import.meta.url))('werift')
async function bindingServer() {
  if (!fullIce) return
  let count = 0
  const socket = createSocket('udp4')
  socket.on('message', (bytes, source) => {
    const req = parseMessage(bytes)
    if (req?.messageMethod !== methods.BINDING || req.messageClass !== classes.REQUEST) return
    count++
    if (drop) return
    const res = new Message(methods.BINDING, classes.RESPONSE, req.transactionId)
    res.setAttribute('XOR-MAPPED-ADDRESS', [source.address, source.port])
    socket.send(res.bytes, source.port, source.address)
  })
  await new Promise(resolve => socket.bind(0, '127.0.0.1', resolve))
  socket.unref()
  return { port: socket.address().port, count: () => count, close: () => socket.close() }
}
const hostStun = await bindingServer()
const browserStun = await bindingServer()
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
const legacy = process.argv.includes('--legacy-host')
let interrupt = false
let routeRequests = 0
let routeReplies = 0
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
  capabilities: legacy ? [...SERVER_CAPABILITIES, DIRECT, DIRECT_ROAM, DIRECT_FULL, DIRECT_MDNS] :
    fullIce && !publicStun ? [...SERVER_CAPABILITIES, CONTINUITY, DIRECT, DIRECT_ROAM, DIRECT_FULL, DIRECT_MDNS] : undefined,
  identity: { ...key, nodeId },
  authz: { authorize: () => ({ allowed: true, code: 'ALLOWED', reason: 'fixture' }) },
  getCanonicalHubKey: () => deriveCanonicalHubKey({ url: OFFICIAL_HUB_URL }),
  getRelayNegotiation: () => ({ effectiveCapabilities: fullIce && !publicStun ? [...caps.capabilities, DIRECT_FULL] : caps.capabilities, maxFrameBytes: caps.maxFrameBytes }),
  devices: {
    authorizePublicKey: (publicKey) =>
      nodeIdFromPublicKey(publicKey) === clientId
        ? { deviceId: clientId, publicKey, name: 'test', hubId: 'official', hubName: 'test' }
        : undefined
  },
  bridge: {
    bootId: 'test',
    onConnect(conn) { assert.equal(conn.capabilities.includes(CONTINUITY), !legacy, 'RPC continuity negotiation') },
    onDisconnect() {},
    async onRpcRequest(_, req) {
      if (req.method === 'hub.status') return { id: req.id, result: { directEnabled: enabled } }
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
      if (payload.seq === ROUTE_PROBE) routeReplies++
      else relay += b.length
      socket.send(Buffer.from(b))
    } else socket.send(JSON.stringify({ type: 'hub.relay', fromId: nodeId, toId, channelId, payload }))
    return true
  },
  allowDirect: () => enabled,
  allowPublicStun: () => publicStun,
  directFactory: async (events) => {
    assert.equal(events.fullIce, fullIce)
    assert.equal(!!events.publicStun, publicStun)
    rtc = await createHostPeer({
      publicStun, provider: events.provider,
      fullIce,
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
          // The public provider wrapper suppresses callbacks from a deliberately retired
          // peer. Inject the transport failure separately from disposing its resources.
          if (publicStun) {
            active = false
            events.failed()
          }
          return
        }
        events.message(b)
      }
    }, hostStun?.port)
    if (mapped) {
      // Exercise Chrome's parser with ONLY srflx candidates on the offer.
      // Simulated identity mapping, no assertion of actual NAT traversal.
      const describe = rtc.describe.bind(rtc)
      rtc.describe = async () => (await describe()).replace(/ typ host/g, ' typ srflx raddr 10.0.0.1 rport 9999')
      const accept = rtc.accept
      rtc.accept = async sdp => {
        if (/raddr|rport|network-id|network-cost|\.local|ice-lite/.test(sdp)) throw Error('Unsafe answer')
        return accept(sdp)
      }
    }
    if (withAlias) {
      const original = rtc.describe.bind(rtc)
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
      const msg = typeof raw === 'string' ? JSON.parse(raw) : decodeBinaryRelay(raw, false, MAX_HUB_FRAME_BYTES)
      if (typeof raw !== 'string') {
        if (msg.payload.seq === ROUTE_PROBE) routeRequests++
        else relay += raw.length
      }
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
  await page.addInitScript(({ port, mapped, publicStun }) => {
    const Native = window.RTCPeerConnection
    window.RTCPeerConnection = class extends Native {
      async setRemoteDescription(description) {
        if (mapped && (!description.sdp.includes(' typ srflx') ||
          / typ host|raddr|rport|network-id|network-cost|10\.0\.0\.1|ice-lite/.test(description.sdp)))
          throw Error('Expected sanitized srflx offer')
        return super.setRemoteDescription(description)
      }
      constructor(config) {
        const urls = publicStun ? config.iceServers[0]?.urls : 'stun:relay.itharbors.com:3478'
        if (publicStun && !['stun:stun.cloudflare.com:3478', 'stun:global.stun.twilio.com:3478', 'stun:stun.l.google.com:19302'].includes(urls))
          throw Error('Unexpected public provider')
        const expected = port ? [{ urls }] : []
        if (JSON.stringify(config.iceServers) !== JSON.stringify(expected)) throw Error('Unexpected ICE service')
        super({ ...config, iceServers: port ? [{ urls: 'stun:127.0.0.1:' + port }] : [] })
      }
    }
  }, { port: browserStun?.port, mapped, publicStun })
  await page.goto(origin)
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const result = await page.evaluate(async (nodeId) => {
    const wsUrl = 'wss://' + location.host + '/ws'
    api.saveStoredHubTarget({ nodeId, hubWsUrl: wsUrl, pairedAtMs: Date.now() })
    window.client = api.createProtocolClient({ wsUrl, token: 'e2ee' })
    return (await client.connect()).ok
  }, nodeId)
  assert.ok(result, 'E2EE connection failed')
  await page.evaluate(() => {
    window.routeChanges = 0
    client.onServerEvent(event => { if (event.kind === 'hub') window.routeChanges++ })
  })
  async function checkRoute(expected, changes) {
    if (changes) await page.waitForFunction(count => window.routeChanges >= count, changes, { timeout: 5000 })
    const actual = await page.evaluate(async () => {
      const result = await client.call('hub.status', {}, 5000)
      return { path: result.value?.connectionPath, changes: window.routeChanges, stats: result.value?.directDiagnostics }
    })
    assert.equal(actual.changes, changes)
    if (expected === 'p2p-lan') {
      assert.deepEqual(actual.stats?.network, { family: 4, scope: 'lan' })
      assert.equal(actual.stats.mdnsQuery, true)
    }
    // Both endpoints here run on the same machine. Blocking mDNS still permits
    // a direct pair on the physical IPv6 prefix, independently of IPv4 discovery.
    if (expected === 'p2p' && actual.path === 'p2p-lan') {
      assert.deepEqual(actual.stats?.network, { family: 6, scope: 'lan' })
    } else assert.equal(actual.path, expected)
    if (actual.stats?.network) console.log('selected', actual.stats.network)
    if (publicStun && changes === 1) {
      assert.equal(actual.stats.hostProvider, 'Google')
      assert.equal(actual.stats.browserProvider, 'Google')
    }
    if (changes === 3) assert.equal(actual.stats?.attempts, 2)
  }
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
  await checkRoute('official', 0)
  assert.equal(rtc, undefined)
  if (fullIce) assert.equal(browserStun.count() + hostStun.count(), 0)
  enabled = true
  manager.updateDirect(true)
  for (let i = 0; i < 160 && !active; i++) await delay(100)
  if (blocked) {
    assert.equal(aliases.size, 1)
    assert.ok(!active)
    await round('blocked')
    await checkRoute('official', 0)
    assert.equal(direct, 0)
    console.log('Blocked mDNS stayed on relay')
  } else {
    assert.ok(active, 'No eligible address or ICE failed')
    await delay(100)
    const before = relay
    await round('direct')
    await checkRoute(localOnly ? 'p2p-lan' : 'p2p', 1)
    assert.equal(relay, before)
    assert.ok(direct > 262144)
    assert.equal(routeRequests > 0, !legacy)
    assert.equal(routeReplies > 0, !legacy)
    console.log('Negotiated continuity', !legacy, 'standby requests', routeRequests, 'replies', routeReplies)
    console.log('direct inbound bytes', direct, 'relay data bytes during direct', relay - before)
    interrupt = true
    await round('cut-mid-upload')
    for (let i = 0; i < 50 && active; i++) await delay(100)
    assert.ok(!active)
    await round('fallback')
    await checkRoute('official', 2)
    assert.ok(relay > before)
    assert.equal(interrupt, false)
    const automatic = process.argv.includes('--auto-retry')
    if (!automatic) await page.evaluate(() => {
      for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('online'))
    })
    for (let i = 0; i < (automatic ? 380 : 160) && !active; i++) await delay(100)
    assert.ok(active)
    if (fullIce) {
      console.log('Local STUN binding requests', hostStun.count(), browserStun.count())
      assert.ok(hostStun.count() && browserStun.count())
    }
    await checkRoute(localOnly ? 'p2p-lan' : 'p2p', 3)
    enabled = false
    manager.updateDirect(false)
    await round('disabled')
    await checkRoute('official', 4)
    const beforeRetry = (hostStun?.count() ?? 0) + (browserStun?.count() ?? 0)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await delay(1200)
    assert.equal((hostStun?.count() ?? 0) + (browserStun?.count() ?? 0), beforeRetry)
    assert.deepEqual(requests, ['relay', 'direct', 'cut-mid-upload', 'fallback', 'disabled'])
    if (legacy) assert.equal(routeRequests + routeReplies, 0)
    if (withAlias) assert.equal(aliases.size, 2)
  }
  await page.evaluate(() => client.disconnect())
} finally {
  hostStun?.close()
  browserStun?.close()
  manager.closeAll()
  await browser.close()
}
