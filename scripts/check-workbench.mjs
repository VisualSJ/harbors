// Isolated package experiment. Patch only temporary extracted fixtures, replacing the dial and
// selected host startup IDs. Keep the real authenticated HELLO and channel in the
// extracted transport, retaining the official origin and transcript bindings.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { execFileSync, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { plugin, writeTrustedSingleFilePlugin } from '../tests/e2e/task-fixture.ts'
import { WebSocket } from 'ws'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || '@playwright/test')
const root = mkdtempSync(join(tmpdir(), 'wb-'))
const version = JSON.parse(readFileSync('package.json')).version
const cleanup = []
function extract(name) {
  execFileSync('tar', ['-xzf', 'dist-release/' + name + '.tar.gz', '-C', root])
  return join(root, name)
}
async function until(test) {
  for (let i = 0; i < 130; i++) {
    const result = await test()
    if (result) return result
    await delay(100)
  }
  throw Error('Timed out')
}

experiment: try {
  const gateway = extract('harbor-gateway-v' + version)
  const { createHubServer } = await import(gateway + '/hub/dist/index.js')
  let hub = await createHubServer({ publicMode: true, host: '127.0.0.1', port: 0, staticDir: null })
  cleanup.unshift(() => hub.close())
  assert.match(hub.wsUrl, /^ws:\/\/127\.0\.0\.1:/)
  // Playwright's default focus emulation keeps background pages visible and prevents freezing.
  const chrome = spawn(
    process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    [
      '--headless',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--user-data-dir=' + join(root, 'chrome'),
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE *.local',
      'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] }
  )
  cleanup.unshift(async () => {
    chrome.stderr?.destroy()
    if (chrome.exitCode !== null || chrome.signalCode !== null || !chrome.pid) return
    await new Promise((resolve) => {
      chrome.once('exit', resolve)
      chrome.kill()
    })
  })
  // stderr chunks may split the endpoint, even in the middle of its UUID.
  const endpoint = await new Promise((resolve, reject) => {
    const lines = createInterface({ input: chrome.stderr })
    let count = 0
    const timer = setTimeout(() => finish(new Error(`Chrome launch timed out (${count} stderr lines)`)), 30000)
    const exited = (code, signal) => finish(new Error(`Chrome exited before DevTools was ready (${code ?? signal})`))
    function finish(error, url) {
      clearTimeout(timer)
      chrome.off('error', finish)
      chrome.off('exit', exited)
      lines.close()
      chrome.stderr.resume()
      if (error) reject(error)
      else resolve(url)
    }
    chrome.once('error', finish)
    chrome.once('exit', exited)
    lines.on('line', line => {
      count++
      const url = line.match(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+/)
      if (url) finish(null, url[0])
    })
  })
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true })
  cleanup.unshift(() => browser.close())
  extract('harbor-bootstrap')
  const context = browser.contexts()[0]
  await context.addInitScript(() => Object.defineProperty(navigator, 'language', { value: 'en-US' }))
  const expiry = process.argv.includes('--continuity-expiry')
  const disable = process.argv.includes('--continuity-disable')
  const continuity = expiry || disable || process.argv.includes('--continuity')
  const direct = continuity || process.argv.includes('--direct')
  if (!direct)
    await context.addInitScript(() =>
      Object.defineProperty(window, 'RTCPeerConnection', { value: undefined })
    )
  const unexpected = []
  const sensitive = [
    'fixture goal',
    'workbench-test',
    'TEST_PASSED',
    'unsent-private-fixture',
    'oneTimeSecret',
    'BEGIN PRIVATE KEY',
    'private-test-error',
    '#pair='
  ]
  function inspect(value) {
    if (sensitive.some((marker) => value.includes(marker))) unexpected.push('plaintext')
  }
  // The local gateway and extracted daemons run in this process. Never print matching log content.
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream)
    stream.write = (data, ...args) => {
      if (sensitive.some((marker) => data.includes(marker))) {
        unexpected.push('process log')
        return write('[redacted]\n', ...args)
      }
      return write(data, ...args)
    }
  }
  const legacy = process.env.LEGACY_FULL
  async function oldPage(page, base, full) {
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== base || url.search || url.hash || !/^\/[A-Za-z0-9._/-]*$/.test(url.pathname)) {
        unexpected.push('legacy external')
        return route.abort()
      }
      const dir = join(full, 'frontend/dist')
      if (url.pathname === '/')
        return route.fulfill({
          contentType: 'text/html',
          body: readFileSync(join(dir, 'index.html'), 'utf8').replace(
            '<head>',
            '<head><meta name="harbor-access" content="hub">'
          )
        })
      return route.fulfill({ path: join(dir, url.pathname) })
    })
    await page.goto(base)
    await page.locator('.hb-mobile-nav-trigger:visible').first().waitFor()
    console.log('legacy frontend authenticated')
  }
  async function launch(name, release, existing, rollback = false, corrupt = false) {
    const stage = mkdtempSync(join(root, 'host-'))
    if (name !== 'Legacy')
      execFileSync(process.execPath, [
        'scripts/pack-release.mjs',
        '--target',
        'full',
        '--version',
        release,
        '--out-dir',
        stage
      ])
    execFileSync('tar', [
      '-xzf',
      name === 'Legacy' ? legacy : join(stage, 'harbors-v' + release + '.tar.gz'),
      '-C',
      stage
    ])
    const full = join(stage, 'harbors-v' + release)
    if (corrupt) writeFileSync(join(full, 'frontend/dist/workbench/app.js'), 'throw Error("unverified")')
    // This experiment exercises continuity of an existing channel only.
    // Do not publish mDNS records or contact a STUN service on the test network.
    if (direct) {
      const nodes = join(full, 'server/dist/nodes/internal/nodes.js')
      const code = readFileSync(nodes, 'utf8')
      assert.ok(code.includes('allowPublicStun,'))
      writeFileSync(nodes, code.replace('allowPublicStun,', 'allowPublicStun: () => false,'))
    }
    if (continuity) {
      const hostPeer = join(full, 'server/dist/nodes/internal/direct-host.js')
      const source = readFileSync(hostPeer, 'utf8')
      const factory = 'events => createHostPeer(events);'
      assert.ok(source.includes(factory))
      writeFileSync(hostPeer, source.replace(factory,
        'events => { if (events.fullIce) throw Error("Unexpected STUN"); return createHostPeer({...events,localName:undefined}) };'))
    }
    const connector = full + '/server/dist/nodes/internal/hub-connector.js'
    const original = readFileSync(connector, 'utf8')
    assert.ok(original.includes('new WebSocket(options.url,'))
    writeFileSync(
      connector,
      original.replace('new WebSocket(options.url,', 'new WebSocket(' + JSON.stringify(hub.wsUrl) + ',')
        .replace('socket = new WebSocket(', continuity ? 'fixtureSocket = socket = new WebSocket(' : 'socket = new WebSocket(')
        + (continuity ? '\nexport let fixtureSocket;\n' : '')
    )
    // Only change the startup IDs queued by this isolated test host.
    let identityProbe
    if (name === 'A' && !existing) {
      const host = join(full, 'server/dist/nodes/internal/browser-e2ee.js')
      let source = readFileSync(host, 'utf8')
      if (expiry) {
        const trust = 'function isLiveTrustedDevice(rec, deviceId) {'
        assert.ok(source.includes(trust))
        source = source.replace(trust, trust + ' if (rec && expired) rec = {...rec, expiresAtMs: now() - 1};')
          + '\nlet expired = false; export function expireFixture() { expired = true }\n'
      }
      const branch = 'if (req.method === RPC_METHOD.HELLO) {'
      const field = 'bootId: deps.bridge.bootId,'
      const resource = "if (req.method === 'workbench.resource') {"
      assert.ok(source.includes(branch) && source.includes(field) && source.includes(resource))
      writeFileSync(host, source.replace(branch, branch + ' fixtureHellos++;')
        .replace(resource, resource + ' fixtureResources++;')
        .replace(field, 'bootId: fixtureIds.length ? fixtureIds.shift() : deps.bridge.bootId,')
        + '\nexport let fixtureHellos = 0, fixtureResources = 0; export const fixtureIds = [undefined, "invalid", "invalid"];\n')
      identityProbe = await import(host)
    }
    const { startHarborDaemon } = await import(full + '/server/dist/index.js')
    const { connectRpcClient } = await import(full + '/cli/dist/rpc-client/index.js')
    const harborHome = join(root, name)
    await writeTrustedSingleFilePlugin(
      join(harborHome, 'config/agents'),
      'fixture.mjs',
      // The upgrade restarts the daemon. Only a bound, resumable chat can restore an editable draft.
      plugin
        .replace('supportsPty:false', 'supportsPty:false,supportsResume:true,attachmentCapabilities:{files:true,images:false}')
        .replace('emit=listener;', "emit=listener; emit({type:'agent.session_bound',externalSessionId:'ext_'+sessionId,resumable:true});")
        .replace("summary:'delivered'", "summary:'[FixtureLink](https://external.invalid/preview)'")
        .replace(
          ' return {ok:true}\n }}}',
          " emit({type:'approval.requested',requestId:'req-1',turnId,action:'read',title:'Review fixture',detail:'private-test-error'})\n return {ok:true}\n }}}"
        )
    )
    const daemon = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      nodeLoopbackOnly: true,
      lanLoopbackOnly: true
    })
    let stopped = false
    cleanup.unshift(() => stopped || daemon.shutdown())
    const result = await connectRpcClient({ harborHome, autoStart: false })
    assert.ok(result.ok)
    const rpc = result.value
    cleanup.unshift(() => stopped || rpc.close())
    async function call(params) {
      const res = await rpc.call(params ? 'hub.manage' : 'hub.status', params)
      if (!res.ok) throw Error('Management ' + res.error.code)
      return res.value
    }
    await call({ action: 'setOfficial', enabled: true })
    await until(async () => (await call()).officialOnline)
    if (existing && direct) await call({ action: 'setDirect', enabled: true })
    const { invite } = existing
      ? { invite: { url: existing.origin } }
      : await call({ action: 'createInvite', hubId: 'official', kind: 'device' })
    const page = existing?.reuse || (await context.newPage())
    await page.setViewportSize({ width: 390, height: 844 })
    await page.bringToFront()
    page.setDefaultTimeout(10000)
    page.slowRelay = !!existing && direct
    page.cutDownload = !!existing?.reuse && !direct
    page.chunks = 0
    // Test driver multiplexes synthetic calls on the same unprivileged child port.
    if (!existing?.reuse)
      await page.addInitScript((keep) => {
        if (window === top) {
          if (!window.RTCPeerConnection) return
          window.directBytes = 0
          const open = RTCPeerConnection.prototype.createDataChannel
          RTCPeerConnection.prototype.createDataChannel = function (...args) {
            const channel = open.apply(this, args)
            window.rtc = channel
            channel.receivedPong = false
            channel.sentPong = false
            const send = channel.send
            channel.send = function (data) {
              const result = send.call(this, data)
              if (data.byteLength === 45 && data[4] === 2) this.sentPong = true
              return result
            }
            channel.addEventListener('message', (e) => {
              if (e.data.byteLength === 45 && new Uint8Array(e.data)[4] === 130) channel.receivedPong = true
              window.directBytes += e.data.byteLength
              if (!keep && window.directBytes > 65536 && !window.cut) {
                window.cut = true
                channel.close()
              }
            })
            return channel
          }
          return
        }
        const sequences = new WeakMap()
        const send = MessagePort.prototype.postMessage
        MessagePort.prototype.postMessage = function (data, ...rest) {
          if (data?.bytes instanceof Uint8Array && this === window.__harborSession?.port) {
            if (new TextDecoder().decode(data.bytes).includes('unsent-private-fixture'))
              throw Error('Draft left composer')
            data.seq = (sequences.get(this) ?? 0) + 1
            sequences.set(this, data.seq)
          }
          return send.call(this, data, ...rest)
        }
      }, continuity)
    const origin = new URL(invite.url).origin
    const secret = new URLSearchParams(new URL(invite.url).hash.slice(1)).get('pair')?.split('.').at(-1)
    if (secret) sensitive.push(secret)
    page.on('pageerror', (error) => {
      inspect(error.message)
      unexpected.push(error.name)
    })
    page.on('console', (msg) => inspect(msg.text()))
    page.on('request', (req) => {
      inspect(req.url())
      inspect(JSON.stringify(req.headers()))
    })
    await page.route('**/*', (route) => {
      const url = route.request().url()
      if (url.includes('#') || url.includes('?') || route.request().headers().referer)
        unexpected.push('request metadata')
      if (url === origin + '/' || url === origin + '/boot.js')
        return route.fulfill({
          path: join(root, url.endsWith('/') ? 'index.html' : 'boot.js')
        })
      unexpected.push(true)
      return route.abort()
    })
    if (!existing?.reuse)
      await page.routeWebSocket('**/*', (client) => {
        page.dials = (page.dials ?? 0) + 1
        assert.ok(client.url() === origin.replace('https:', 'wss:') + '/ws')
        const ws = new WebSocket(hub.wsUrl)
        page.blackholeSocket = () => { page.blackhole = ws }
        page.interrupt = () => client.close({ code: 1012 })
        if (continuity) ws.on('error', () => ws.terminate())
        ws.on('message', (bytes, binary) => {
          if (page.blackhole === ws) return
          if (binary && bytes.readBigUInt64BE(4) === BigInt(Number.MAX_SAFE_INTEGER))
            page.routeReplies = (page.routeReplies ?? 0) + 1
          inspect(bytes)
          if (bytes.includes('app.js')) unexpected.push('asset plaintext')
          if (page.cutDownload && bytes.length > 98000 && ++page.chunks === 2) {
            page.cutDownload = false
            ws.terminate()
            return
          }
          setTimeout(() => client.send(binary ? bytes : bytes.toString()), page.slowRelay ? 70 : 0)
        })
        // A WebSocket close follows queued frames, including the host's revocation.
        ws.on('close', (code) =>
          setTimeout(
            () => client.close({ code: code >= 3000 && code < 5000 ? code : continuity && code === 1006 ? 1012 : 1000 }),
            page.slowRelay ? 70 : 0
          )
        )
        client.onMessage((data) => {
          inspect(data)
          ws.send(data)
        })
        client.onClose(() => ws.close())
      })
    await page.goto(invite.url)
    assert.equal(new URL(page.url()).hash, '')
    if (!existing) {
      const pending = await until(async () => (await call()).pending[0])
      assert.match(pending.name, /^Browser-[a-f0-9]{8}$/)
      await until(async () => (await page.locator('output').innerText()).includes(pending.code))
      await call({ action: 'decidePairing', requestId: pending.requestId, allow: true })
      console.log('SAS verified')
    }
    async function ready() {
      await until(async () => {
        if (await page.locator('button').isVisible()) throw Error(await page.locator('output').innerText())
        return page.locator('output').getAttribute('data-bytes')
      })
      const child = page.frames()[1]
      await until(() => child.evaluate(() => document.querySelector('#root')?.childElementCount))
      assert.equal(
        await child.evaluate(() => {
          try {
            return !!parent.localStorage
          } catch {
            return false
          }
        }),
        false
      )
      assert.equal(await child.evaluate(() => document.documentElement.dataset.harborRelease), release)
      const bytes = Number(await page.locator('output').getAttribute('data-bytes'))
      assert.equal(await page.locator('output').getAttribute('data-version'), release)
      assert.equal(await page.locator('output').isVisible(), false)
      assert.deepEqual(await page.locator('iframe').boundingBox(), await page.evaluate(() => ({
        x: 0, y: 0, width: innerWidth, height: innerHeight
      })))
      console.log(name, release, 'verified frame, downloaded', bytes)
      return bytes
    }
    if (name === 'Legacy') {
      await until(() => page.locator('button').isVisible())
      assert.match(await page.locator('output').innerText(), /Update host or use LAN/)
      assert.equal(page.frames().length, 1)
      console.log('old host rejected by new bootstrap')
      await oldPage(page, origin, full)
      return full
    }
    if (existing?.reuse && !direct) {
      await until(() => page.locator('button').isVisible())
      assert.equal(page.cutDownload, false)
      assert.equal(page.frames().length, 1)
      assert.deepEqual(
        await page.evaluate(async () => {
          const db = await new Promise((resolve) => {
            const req = indexedDB.open('harbor-workbench-v1')
            req.onsuccess = () => resolve(req.result)
          })
          const keys = db.transaction('versions').objectStore('versions').getAllKeys()
          db.close()
          return new Promise((resolve) => {
            keys.onsuccess = () => resolve(keys.result.map((k) => JSON.parse(k).version))
          })
        }),
        ['0.1.0-a']
      )
      console.log('interrupted upgrade preserved previous cache')
      await page.reload()
    }
    if (corrupt) {
      await until(() => page.locator('button').isVisible())
      assert.match(await page.locator('output').innerText(), /Transfer interrupted|Verification failed/)
      assert.equal(page.frames().length, 1)
      console.log('corrupt release rejected before sandbox creation')
      await page.close()
      await rpc.close()
      await daemon.shutdown()
      stopped = true
      return
    }
    if (identityProbe) {
      const start = Date.now()
      let point
      for (const [offset, expected] of [[0, 1], [275, 2], [1100, 2], [1750, 3], [2200, 3]]) {
        await until(async () => (await page.locator('output').innerText()).includes('Invalid host startup identity'))
        assert.equal(page.frames().length, 1)
        assert.equal(identityProbe.fixtureHellos, expected)
        assert.equal(identityProbe.fixtureResources, 0)
        assert.equal(page.dials, expected)
        const button = page.locator('button').first()
        const box = await button.boundingBox()
        point ??= { x: box.x + box.width / 2, y: box.y + box.height / 2 }
        // Control only the clock seen by this click. Chrome still performs
        // real mouse hit testing and navigation on the packaged page.
        await button.evaluate((el, { point, now }) => {
          if (document.elementFromPoint(point.x, point.y) !== el) throw Error('Retry moved')
          el.addEventListener('click', e => {
            if (!e.isTrusted) throw Error('Expected mouse input')
            const original = Date.now
            Date.now = () => now
            window.clickTime = Date.now()
            setTimeout(() => { Date.now = original }, 0)
          }, { capture: true, once: true })
        }, { point, now: start + offset })
        const blocked = offset === 275 || offset === 1750
        const navigation = blocked ? null : page.waitForEvent('load')
        await page.mouse.click(point.x, point.y)
        if (blocked) {
          assert.equal(await page.evaluate(() => window.clickTime), start + offset)
          assert.equal(await page.evaluate(() => sessionStorage.getItem('harbor.boot.manual')), null)
          assert.equal(page.dials, expected)
          assert.equal(identityProbe.fixtureHellos, expected)
        } else await navigation
        console.log('Mouse retry offset ms', offset, blocked ? 'coalesced' : 'reloaded')
      }
    }
    const bytes = await ready()
    if (identityProbe) {
      assert.ok(identityProbe.fixtureResources > 0)
      assert.equal(identityProbe.fixtureHellos, 4)
      assert.equal(page.dials, 4)
      console.log('4 dials and 4 HELLOs including initial. Only valid identity received a frame.')
    }
    assert.ok(rollback ? bytes === 0 : bytes > 0)
    return {
      page,
      identityProbe,
      connector: continuity && await import(connector),
      bytes,
      origin,
      rpc,
      call,
      ready,
      async stop(reuse = false) {
        if (reuse) {
          await page.goto('about:blank')
          this.reuse = page
        } else await page.close()
        await rpc.close()
        await daemon.shutdown()
        stopped = true
      }
    }
  }
  if (legacy) {
    const old = await launch('Legacy', version)
    const modern = await launch('Modern', '0.1.0-modern')
    await oldPage(modern.page, modern.origin, old)
    assert.deepEqual(unexpected, [])
  }
  const a = await launch('A', '0.1.0-a')
  const b = await launch('B', '0.1.0-b')
  assert.notEqual(a.origin, b.origin)
  const { page, rpc, ready } = a
  const repoPath = join(root, 'fixture-repo')
  mkdirSync(repoPath)
  const workspace = await rpc.call('workspace.register', { repoPath, name: 'Fixture' })
  assert.ok(workspace.ok)
  const prompts = []
  let approveSettingsFor = null
  page.on('dialog', async (dialog) => {
    prompts.push(dialog.message())
    if (approveSettingsFor && dialog.message().includes(approveSettingsFor) &&
        dialog.message().includes('settings.save')) {
      approveSettingsFor = null
      await dialog.accept()
    } else await dialog.dismiss()
  })
  const remote = await rpc.call('task.change', {
    action: 'create', fields: { title: 'Blocked delegation', assigneeBotId: '@' + 'b'.repeat(64) + '/bot' }
  })
  assert.ok(remote.ok)
  await page.frames()[1].evaluate(async ({ workspaceId, task }) => {
    const port = window.__harborSession.port
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const pending = new Map()
    let terminal = ''
    window.taskEvents = 0
    port.addEventListener('message', ({ data }) => {
      if (data[4] === 3) {
        const event = JSON.parse(decoder.decode(data.slice(5)))
        if (event.payload?.type === 'node.changed' && event.payload.topic === 'tasks') window.taskEvents++
      }
      if (data[4] === 129) terminal += decoder.decode(data.slice(5))
      if (data[4] !== 2 && data[4] !== 5) return
      const len = data[4] === 5 ? new DataView(data.buffer).getUint32(5) : 0
      const response = JSON.parse(decoder.decode(len ? data.slice(9, 9 + len) : data.slice(5)))
      if (len) response.result.data = decoder.decode(data.slice(9 + len))
      pending.get(response.id)?.(response)
    })
    function send(kind, bytes) {
      const msg = new Uint8Array(5 + bytes.length)
      new DataView(msg.buffer).setUint32(0, bytes.length)
      msg[4] = kind
      msg.set(bytes, 5)
      port.postMessage({ bytes: msg })
    }
    function call(method, params, denied = false) {
      return new Promise((resolve, reject) => {
        const id = crypto.randomUUID()
        const timer = setTimeout(() => reject(Error('Timeout ' + method)), 6000)
        pending.set(id, (res) => {
          clearTimeout(timer)
          pending.delete(id)
          if (denied ? res.error?.code !== (denied === true ? 'UNAUTHORIZED' : denied) : res.error)
            reject(Error(method + ' ' + res.error?.code))
          else resolve(res.result)
        })
        send(1, encoder.encode(JSON.stringify({ id, method, params })))
      })
    }
    await call('task.change', { action: 'start', ...task }, 'INVALID_ARGUMENT')
    const rows = await call('daemon.plugins', { action: 'status', businessVersion: 1 })
    if (rows.length !== 2 || !rows.every(row => row.business.enabled && !row.revision && !row.business.generation))
      throw Error('Unsafe module response')
    const adapters = await call('agent.plugins', { action: 'list' })
    if (adapters.canManageLocal || adapters.agentsDir || adapters.registryUrl || adapters.linkedDirs.length)
      throw Error('Unsafe plugin response')
    await call('agent.plugins', { action: 'list', dir: '/tmp' }, true)
    await call('daemon.plugins', { action: 'setEnabled' }, true)
    await call('node.call', {}, true)
    await call('worker.start', { targetHost: 'peer' }, true)
    await call('agent.sendTurn', { payload: { targetNodeId: 'peer' } }, true)
    await call('workbench.resource', { manifest: true }, true)
    await call('unknown.method', { input: 'private-test-error' }, true)
    await call('hub.manage', { action: 'setDirect', enabled: true }, true)
    const bot = await call('bot.create', { name: 'Fixture', agentKind: 'task-fixture' })
    const { sessionId } = await call('bot.createSession', { botId: bot.botId })
    await call('agent.sendTurn', { sessionId, content: 'fixture goal' })
    await call('settings.save', { safetyMode: 'private-test-error' }, true)
    const snapshot = await call('agent.subscribe', { sessionId, paged: true, limit: 1 })
    const requestId = snapshot.pendingApprovals[0].event.requestId
    for (const decision of ['deny', 'allow'])
      await call('agent.approve', { sessionId, requestId, decision }, true)
    const file = await call('attachment.upload', {
      sessionId,
      id: 'att_1',
      name: 'test.txt',
      mimeType: 'text/plain',
      offset: 0,
      data: btoa('workbench-test'),
      final: true
    })
    const read = await call('attachment.read', { sessionId, id: file.id, offset: 0 })
    if (![btoa('workbench-test'), 'workbench-test'].includes(read.data)) throw Error('Attachment')
    window.checkCall = call
    window.checkRead = async () => {
      const result = await call('attachment.read', { sessionId, id: file.id, offset: 0 })
      if (![btoa('workbench-test'), 'workbench-test'].includes(result.data)) throw Error('Attachment')
    }
    const term = await call('terminal.create', { workspaceId, cols: 80, rows: 24, command: '/bin/sh' })
    const sid = term.session.sessionId
    await call('terminal.attach', { sessionId: sid, cols: 80, rows: 24 })
    await call('terminal.control', { sessionId: sid, action: 'take' })
    const body = encoder.encode(sid + "printf '%s_%s' TEST PASSED\n")
    send(17, Uint8Array.from([0, sid.length, ...body]))
    for (let i = 0; i < 50 && !terminal.includes('TEST_PASSED'); i++)
      await new Promise((r) => setTimeout(r, 100))
    if (!terminal.includes('TEST_PASSED')) throw Error('PTY')
    await call('terminal.kill', { sessionId: sid })
  }, { workspaceId: workspace.value.workspaceId, task: { id: remote.value.id, version: remote.value.version } })
  async function verifyContinuity() {
    await page.bringToFront()
    const child = page.frames()[1]
    await page.setViewportSize({ width: 1280, height: 850 })
    await child.locator('[data-settings-entry]:visible').first().click()
    await child.getByText(/^(Devices & connections|设备与连接)$/).first().click()
    const badge = child.locator('.hb-network-title .hb-current-connection b')
    const expectPath = async direct => {
      const label = direct
        ? /^(?:P2P direct|Public direct|LAN direct \(P2P\)|P2P 直连|公网直连|局域网直连（P2P）)(?: · IPv[46])?$/
        : /^(?:Official relay|官方中继)$/
      await until(async () => label.test(await badge.innerText()))
      assert.equal(page.frames()[1], child)
    }
    await expectPath(false)
    const enable = async ({ afterRtcCut = false } = {}) => {
      await a.call({ action: 'setDirect', enabled: true })
      const isOpen = () => window.rtc?.readyState === 'open'
      if (afterRtcCut) {
        // Match the private single-attempt TTL in contracts/wire/internal/direct.ts.
        const negotiationMs = 15_000
        try {
          await page.waitForFunction(isOpen, undefined, { polling: 100, timeout: negotiationMs })
        } catch (error) {
          if (error.name !== 'TimeoutError') throw error
          throw Error(`RTC reopen timed out after ${negotiationMs}ms waiting for DataChannel open (routeReply=${page.routeReplies > 0}, pageClosed=${page.isClosed()})`)
        }
      } else {
        await until(() => page.evaluate(isOpen))
      }
      await until(() => page.routeReplies > 0)
      await expectPath(true)
      await until(() => page.evaluate(() => window.rtc.sentPong && window.rtc.receivedPong))
      console.log('Both RTC pongs observed')
      await delay(500)
    }
    const read = () => child.evaluate(() => window.checkRead())
    await enable()
    const before = await page.evaluate(() => window.directBytes)
    await read()
    assert.ok(await page.evaluate(() => window.directBytes) > before)
    if (expiry || disable) {
      if (disable) {
        await a.call({ action: 'setDirect', enabled: false })
        await until(() => page.evaluate(() => window.rtc.readyState === 'closed'))
        await expectPath(false)
        await read()
        page.routeReplies = 0
        await enable()
      }
      await hub.close()
      await until(async () => !(await a.call()).officialOnline)
      await read()
      if (expiry) a.identityProbe.expireFixture()
      else await a.call({ action: 'setOfficial', enabled: false })
      await until(() => page.frames().length === 1)
      const text = await page.locator('output').innerText()
      assert.match(text, expiry ? /Check device authorization/ : /Session ended/)
      const after = page.dials
      await delay(2000)
      assert.equal(page.dials, after)
      assert.equal(a.identityProbe.fixtureHellos, 4)
      assert.deepEqual(unexpected, [])
      console.log(expiry ? 'Injected grant expiry terminated offline session' : 'P2P fallback and offline official shutdown verified')
      return
    }
    const interrupted = page.dials
    page.routeReplies = 0
    page.interrupt()
    await until(() => page.dials > interrupted && page.routeReplies > 0)
    await read()
    console.log('Browser WSS replaced, same child and RTC')
    page.routeReplies = 0
    a.connector.fixtureSocket.terminate()
    await until(() => page.routeReplies > 0)
    await read()
    console.log('Host WSS replaced')
    page.routeReplies = 0
    const dials = page.dials
    page.blackholeSocket()
    for (let i = 0; i < 40 && !page.routeReplies; i++) {
      await delay(1000)
      await read()
    }
    assert.ok(page.dials > dials && page.routeReplies > 0)
    console.log('Blackholed WSS replaced')
    const port = Number(new URL(hub.wsUrl).port)
    const stop = async () => {
      await hub.close()
      await until(async () => !(await a.call()).officialOnline)
      page.routeReplies = 0
    }
    await stop()
    const started = Date.now()
    const events = await child.evaluate(() => window.taskEvents)
    const id = await child.evaluate(async () => (await window.checkCall('task.change',
      { action: 'create', fields: { title: 'continuity-once' } })).id)
    await until(() => child.evaluate(n => window.taskEvents > n, events))
    console.log('Task event delivered without gateway')
    const outage = 90000
    while (Date.now() - started < outage) {
      await delay(3000)
      await read()
    }
    await expectPath(true)
    console.log('Gateway stopped, P2P badge and attachment reads verified for ms', Date.now() - started)
    hub = await createHubServer({ publicMode: true, host: '127.0.0.1', port, staticDir: null })
    for (let i = 0; !page.routeReplies && i < 100; i++) await delay(1000)
    assert.ok(page.routeReplies)
    await delay(300)
    const bytes = await page.evaluate(() => window.directBytes)
    await read()
    assert.ok(await page.evaluate(() => window.directBytes) > bytes)
    await page.evaluate(() => window.rtc.close())
    await until(() => page.evaluate(() => window.rtc.readyState === 'closed'))
    await read()
    await expectPath(false)
    const rows = await child.evaluate(() => window.checkCall('task.list', {}))
    assert.deepEqual(rows.filter(row => row.title === 'continuity-once').map(row => row.id), [id])
    assert.equal(a.identityProbe.fixtureHellos, 4)
    console.log('New gateway route, RTC cut, WSS attachment and single task verified')
    await a.call({ action: 'setDirect', enabled: false })
    page.routeReplies = 0
    await enable({ afterRtcCut: true })
    const deviceId = (await a.call()).devices[0].deviceId
    await stop()
    await read()
    const atLoss = page.dials
    await page.evaluate(() => window.rtc.close())
    await page.locator('body[data-retained] iframe[inert]').waitFor()
    for (let i = 1; i <= 5; i++) {
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await until(() => page.dials >= atLoss + i)
      await page.locator('button').first().waitFor()
      assert.equal(page.dials, atLoss + i)
    }
    assert.match(await page.locator('output').innerText(), /Automatic reconnect paused/)
    hub = await createHubServer({ publicMode: true, host: '127.0.0.1', port, staticDir: null })
    await until(async () => (await a.call()).officialOnline)
    assert.equal(page.dials, atLoss + 5)
    await page.locator('button').first().click()
    await page.locator('body[data-state="ready"] iframe:not([inert])').waitFor()
    assert.equal(page.frames()[1], child)
    await ready()
    assert.equal(page.dials, atLoss + 6)
    assert.equal(a.identityProbe.fixtureHellos, 5)
    await until(() => page.routeReplies > 0)
    await delay(500)
    console.log('Both lost, paused after five attempts, one manual HELLO')
    await stop()
    await a.call({ action: 'revokeDevice', deviceId })
    await until(() => page.frames().length === 1)
    assert.ok((await page.locator('output').innerText()).includes('Check device authorization'))
    assert.deepEqual(unexpected, [])
    console.log('Offline revocation removed child')
  }

  if (continuity) {
    await verifyContinuity()
    break experiment
  }

  if (process.argv.includes('--peers')) {
    // Exercise the packaged parent bridge, not just the local CLI or the LAN UI.
    async function run(host, method, params = {}) {
      const reply = await host.rpc.call(method, params)
      if (!reply.ok) throw Error(method + ' ' + reply.error.code)
      return reply.value
    }
    const { nodeId } = await run(b, 'node.status')
    const { invite } = await a.call({ action: 'createInvite', hubId: 'official', kind: 'node' })
    await Promise.all([
      run(b, 'node.manage', { action: 'pair', link: invite.url, confirmNewHub: true }),
      (async () => {
        const pending = await until(async () => (await a.call()).pending.find(p => p.kind === 'node'))
        await a.call({ action: 'decidePairing', requestId: pending.requestId, allow: true })
      })()
    ])
    await until(async () => (await run(a, 'node.status')).peers.some(p => p.nodeId === nodeId && p.online && p.workbench))
    // Remote task RPC requires bilateral sharing. Wait for the permission exchange.
    const localId = (await run(a, 'node.status')).nodeId
    const shared = async (host, id) => (await run(host, 'node.status')).peers.some(p =>
      p.nodeId === id && p.online && p.workbench && p.syncTasks && p.peerSyncTasks)
    await until(async () => await shared(a, nodeId) && await shared(b, localId))
    const { botId } = await run(b, 'bot.create', { name: 'Peer Research', agentKind: 'task-fixture' })
    const { sessionId } = await run(b, 'bot.createSession', { botId })
    const child = page.frames()[1]
    await page.bringToFront()
    const peerTask = await child.evaluate(async ({ nodeId, botId, sessionId }) => {
      const remote = async (method, params = {}, denied = false) => {
        const reply = await window.checkCall('node.call', { nodeId, input: { op: 'workbench', method, params } }, denied)
        if (denied) return
        if (reply.error) throw Error(method + ' ' + reply.error.code)
        return reply.result
      }
      if (!(await remote('bot.list')).some(b => b.botId === botId)) throw Error('Missing peer Bot')
      await remote('workspace.list')
      if (!(await remote('session.list', { includeArchived: true })).some(s => s.sessionId === sessionId))
        throw Error('Missing peer session')
      await remote('session.rename', { sessionId, title: 'Remote rename' })
      const metadata = await remote('agent.plugins', { action: 'list' })
      if (metadata.canManageLocal || metadata.agentsDir || !metadata.catalog.some(a => a.kind === 'task-fixture'))
        throw Error('Expected read-only peer catalog')
      const ref = '@' + nodeId + '/' + sessionId
      const local = await window.checkCall('task.change', {
        action: 'create', fields: { title: 'Local assignment', assigneeBotId: '@' + nodeId + '/' + botId }
      })
      await window.checkCall('task.change', {
        action: 'link', id: local.id, version: local.version, sessionId: ref, sessionSnapshot: { hostId: nodeId }
      })
      await remote('agent.sendTurn', { sessionId, content: 'peer fixture' })
      const snapshot = await remote('agent.subscribe', { sessionId, paged: true, limit: 1 })
      const requestId = snapshot.pendingApprovals[0].event.requestId
      const settings = { scope: 'bot', id: botId, version: 0, values: { safetyMode: 'plan' } }
      await remote('settings.save', settings, true)
      if ((await remote('settings.read')).rows.some(row => row.scope === 'bot' && row.id === botId))
        throw Error('Cancelled change wrote peer Bot defaults')
      await remote('agent.approve', { sessionId, requestId, decision: 'allow' }, true)
      await remote('agent.quota')
      await remote('agent.usage', { startDay: 20000, days: 1 })
      const created = await remote('task.change', { action: 'create', fields: { title: 'Shared peer task' } })
      if (!(await remote('task.list', { compact: true })).some(t => t.id === created.id && t.title === 'Shared peer task'))
        throw Error('Missing peer task')
      await remote('node.call', {}, true)
      await remote('agent.plugins', { action: 'reload' }, true)
      await remote('hub.manage', { action: 'setDirect', enabled: false }, true)
      return created
    }, { nodeId, botId, sessionId })
    assert.ok(prompts.at(-2).includes(nodeId) && prompts.at(-2).includes('settings.save') && prompts.at(-2).includes('safetyMode'))
    assert.ok(prompts.at(-1).includes(nodeId) && prompts.at(-1).includes('Review fixture'))
    approveSettingsFor = nodeId
    await child.evaluate(async ({ nodeId, botId }) => {
      const params = { scope: 'bot', id: botId, version: 0, values: { safetyMode: 'plan' } }
      const result = await window.checkCall('node.call', {
        nodeId, input: { op: 'workbench', method: 'settings.save', params }
      })
      if (result.error) throw Error(result.error.code)
    }, { nodeId, botId })
    assert.equal(approveSettingsFor, null)
    assert.ok((await run(b, 'settings.read')).rows.some(row =>
      row.scope === 'bot' && row.id === botId && row.values.safetyMode === 'plan'))
    assert.ok((await run(a, 'task.list')).some(t => t.sessionIds?.includes('@' + nodeId + '/' + sessionId)))
    assert.ok((await run(b, 'session.list')).some(s => s.sessionId === sessionId && s.title === 'Remote rename'))
    assert.equal(peerTask.originNodeId, nodeId)
    const sharedTask = t => t.id === peerTask.id && t.title === 'Shared peer task' && t.originNodeId === nodeId
    assert.ok((await run(b, 'task.list')).some(sharedTask))
    await until(async () => (await run(a, 'task.list')).some(sharedTask))

    // Opt-out retains synced history. Only fresh writes can prove isolation.
    const status = await run(a, 'node.manage', { action: 'syncTasks', nodeId, enabled: false })
    assert.equal(status.peers.find(p => p.nodeId === nodeId)?.syncTasks, false)
    await until(async () => (await run(b, 'node.status')).peers.some(p =>
      p.nodeId === localId && p.online && p.workbench && p.peerSyncTasks === false))
    await child.evaluate(async nodeId => {
      await window.checkCall('node.call', {
        nodeId, input: { op: 'workbench', method: 'task.change',
          params: { action: 'create', fields: { title: 'Denied peer task' } } }
      }, 'UNAVAILABLE')
    }, nodeId)
    const isolated = await run(b, 'task.change', { action: 'create', fields: { title: 'Peer task' } })
    const peerTasks = await run(b, 'task.list')
    assert.ok(peerTasks.some(t => t.id === isolated.id && t.title === 'Peer task'))
    assert.ok(!peerTasks.some(t => t.title === 'Denied peer task'))
    assert.ok(!(await run(a, 'task.list')).some(t => t.title === 'Peer task'))
    await child.locator('.hb-mobile-nav-trigger:visible').first().click()
    await child.locator('.hb-rail-btn[aria-label="Bots"]:visible').click()
    await child.getByText('Peer Research', { exact: true }).first().waitFor()
    await child.getByRole('button', { name: 'Agents', exact: true }).press('Enter')
    const peerToggle = child.locator('.hb-agent-host').filter({ hasText: /远程|Remote/ }).locator('[aria-expanded]')
    if (await peerToggle.getAttribute('aria-expanded') === 'false') await peerToggle.click()
    const panelId = await peerToggle.getAttribute('aria-controls')
    await child.locator('[id="' + panelId + '"]').getByText('Fixture', { exact: true }).first().waitFor()
    await child.locator('.hb-rail-btn[aria-label="Bots"]:visible').click()
    const row = child.locator('.hb-resource:has(.hb-bot-row)').filter({ hasText: 'Peer Research' }).first()
    const expandPeer = row.locator('.hb-resource__head [aria-expanded]').first()
    if (await expandPeer.getAttribute('aria-expanded') === 'false') await expandPeer.click()
    await row.locator('.hb-session-picker__list .hb-sidebar__item').filter({ hasText: 'Remote rename' }).first().click()
    const peerRoute = () => decodeURIComponent(new URL(page.url()).hash).includes('/session/@' + nodeId + '/' + sessionId)
    await until(peerRoute)
    await page.reload()
    await ready()
    const resumed = page.frames()[1]
    await resumed.locator('.hb-mobile-nav-trigger:visible').first().click()
    await resumed.getByRole('button', { name: /任务中心|Tasks/ }).first().click()
    // The task plugin keeps its own route when opening the linked session.
    await resumed.locator('.task-tree__session').filter({ hasText: 'Remote rename' }).first().click()
    await resumed.getByText('peer fixture', { exact: true }).first().waitFor()
    const localTasks = await run(a, 'task.list')
    assert.ok(localTasks.some(sharedTask))
    assert.ok(!localTasks.some(t => t.id === isolated.id || t.title === 'Denied peer task'))
    assert.deepEqual(unexpected, [])
    console.log('Authenticated mobile bridge to paired peer verified')
    break experiment
  }

  const unchanged = await rpc.call('task.list', {})
  assert.ok(unchanged.ok)
  assert.deepEqual(unchanged.value.find(row => row.id === remote.value.id), remote.value)
  console.log('stored remote assignee blocked before commit and startup reads projected')
  assert.equal(prompts.length, 3)
  assert.ok(prompts[0].includes('safetyMode') && prompts.every((p) => !p.includes('private-test-error')))
  for (const [i, d] of [
    [1, 'DENY'],
    [2, 'ALLOW']
  ])
    assert.ok([d, 'Session:', 'req-1', 'Review fixture'].every((v) => prompts[i].includes(v)))
  console.log('trusted approval and redaction verified')
  console.log('bridge denied cross-target and management; chat, attachment and terminal OK')
  const hiddenDials = page.dials
  await page.reload()
  assert.ok(await page.evaluate(() => document.hidden))
  assert.equal(page.dials, hiddenDials)
  await page.bringToFront()
  assert.equal(await ready(), 0)
  const ui = page.frames()[1]
  await ui.locator('.hb-mobile-nav-trigger:visible').first().click()
  await ui.locator('.hb-rail-btn[aria-label="Bots"]:visible').click()
  const botRow = ui.locator('.hb-resource:has(.hb-bot-row)').filter({ hasText: 'Fixture' }).first()
  const expand = botRow.locator('.hb-resource__head [aria-expanded]').first()
  if ((await expand.getAttribute('aria-expanded')) === 'false') await expand.click()
  await botRow.locator('.hb-session-picker__list .hb-sidebar__item').first().click()
  async function verifyTab() {
    const frame = page.frames()[1]
    await until(async () => {
      const title = await frame.title()
      const hash = await frame.evaluate(() => location.hash)
      return title.endsWith(' · Harbors') && await page.title() === title &&
        hash.includes('/session/') && new URL(page.url()).hash === hash
    })
  }
  await verifyTab()
  const sessionHash = new URL(page.url()).hash
  console.log('verified top-level host title and session route')
  await ui.locator('.hb-copy-btn:visible').first().click()
  assert.ok(
    await ui
      .locator('dialog textarea[readonly]')
      .evaluate((e) => e.value.length > 0 && e.selectionEnd - e.selectionStart === e.value.length)
  )
  assert.equal(await ui.evaluate(() => document.featurePolicy.allowsFeature('clipboard-write')), false)
  await ui.locator('dialog button').click()
  const downloads = join(root, 'saved')
  mkdirSync(downloads)
  const control = await context.newCDPSession(page)
  await control.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
  assert.ok(
    await ui.evaluate(async () => {
      const wav = new Uint8Array(844)
      const view = new DataView(wav.buffer)
      const tag = (i, s) => wav.set(new TextEncoder().encode(s), i)
      tag(0, 'RIFF')
      tag(8, 'WAVEfmt ')
      tag(36, 'data')
      for (const [i, v] of [
        [4, 836],
        [16, 16],
        [24, 8000],
        [28, 8000],
        [40, 800]
      ])
        view.setUint32(i, v, true)
      for (const [i, v] of [
        [20, 1],
        [22, 1],
        [32, 1],
        [34, 8]
      ])
        view.setUint16(i, v, true)
      const audio = document.createElement('audio')
      audio.muted = true
      return new Promise((resolve) => {
        audio.onloadedmetadata = () => resolve(audio.duration > 0)
        audio.onerror = () => resolve(false)
        audio.src = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }))
      })
    })
  )
  await ui.evaluate(() => {
    const a = document.createElement('a')
    a.download = 'forbidden.txt'
    a.href = URL.createObjectURL(new Blob(['blocked']))
    a.click()
  })
  await ui.locator('a.hb-md__link[href="https://external.invalid/preview"]').first().click()
  const action = page.locator('dialog a')
  assert.equal(await action.getAttribute('rel'), 'noopener noreferrer')
  assert.equal(await action.getAttribute('href'), 'https://external.invalid/preview')
  const linkDialog = page.getByRole('dialog')
  await linkDialog.getByRole('button', { name: /^(复制链接|Copy link)$/ }).waitFor()
  await linkDialog.getByRole('button', { name: /^(取消|Cancel)$/ }).click()
  await linkDialog.waitFor({ state: 'hidden' })
  await ui
    .locator('.hb-chat__composer-card:visible input[type=file]')
    .first()
    .setInputFiles({ name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture-file') })
  await ui
    .locator('.hb-chat__chip[data-status=ready] .hb-chat__chip-preview')
    .first()
    .evaluate((button) => button.click())
  await ui
    .getByText(/^(下载文件|Download)$/)
    .first()
    .evaluate((button) => button.click())
  await action.click()
  await until(() => {
    try {
      return readFileSync(join(downloads, 'fixture.txt'), 'utf8') === 'fixture-file'
    } catch {
      return false
    }
  })
  assert.throws(() => readFileSync(join(downloads, 'forbidden.txt')), { code: 'ENOENT' })
  await ui
    .getByText(/^(关闭|Close)$/)
    .first()
    .evaluate((button) => button.click())
  console.log('copy selection, isolated link and disk download verified')
  const draft = 'unsent-private-fixture'
  const composer = (frame) => frame.locator('.hb-chat__textarea:visible').first()
  await composer(ui).fill(draft)
  await until(() =>
    page.evaluate((text) => sessionStorage.getItem('harbor.boot.resume.v1')?.includes(text), draft)
  )
  async function restored() {
    const editor = composer(page.frames()[1])
    await editor.waitFor()
    assert.ok(await editor.isEditable())
    assert.equal(await editor.inputValue(), draft)
    const box = await editor.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= 390)
    await verifyTab()
    assert.equal(new URL(page.url()).hash, sessionHash)
    console.log('narrow composer, host title and session route restored')
  }
  const savedDraft = () => page.evaluate(() => sessionStorage.getItem('harbor.boot.resume.v1'))
  const originalDraft = await savedDraft()
  const initialHellos = a.identityProbe.fixtureHellos
  const initialResources = a.identityProbe.fixtureResources
  a.identityProbe.fixtureIds.push('', null, 'x'.repeat(129))
  for (let i = 1; i <= 3; i++) {
    await page.reload()
    await until(async () => (await page.locator('output').innerText()).includes('Invalid host startup identity'))
    assert.equal(a.identityProbe.fixtureHellos, initialHellos + i)
    assert.equal(page.frames().length, 1)
    assert.equal(a.identityProbe.fixtureResources, initialResources)
    assert.equal(await savedDraft(), originalDraft)
  }
  await page.reload()
  assert.equal(await ready(), 0)
  await restored()
  console.log('Empty, null and oversized startup IDs isolated, zero resource requests; original draft and deadlines preserved')
  const liveFrame = page.frames()[1]
  const liveEditor = await composer(liveFrame).elementHandle()
  const route = liveFrame.url()
  async function covered() {
    await page.locator('body[data-retained] iframe[inert]').waitFor()
    assert.equal(page.frames()[1], liveFrame)
    assert.equal(await page.locator('button').first().isVisible(), true)
  }
  async function reconnected() {
    await page.locator('body[data-state="ready"] iframe:not([inert])').waitFor()
    assert.equal(page.frames()[1], liveFrame)
    assert.equal(liveFrame.url(), route)
    assert.equal(await liveEditor.evaluate(el => el.isConnected), true)
    assert.equal(await ready(), 0)
    await restored()
  }
  const attempts = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('harbor.boot.retry'))?.[1])
  for (let i = 1; i <= 2; i++) {
    const hellos = a.identityProbe.fixtureHellos
    await page.interrupt()
    await covered()
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await reconnected()
    assert.equal(a.identityProbe.fixtureHellos, hellos + 1)
    assert.equal(await attempts(), i)
  }
  await until(async () => (await attempts()) === undefined)
  console.log('relay reconnect, short flap and stable reset verified')
  const cdp = await context.newCDPSession(page)
  await b.page.bringToFront()
  await until(() => page.evaluate(() => document.hidden))
  await page.evaluate(() => document.addEventListener('freeze', () => sessionStorage.setItem('frozen', '1')))
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' })
  await delay(500)
  await cdp.send('Page.setWebLifecycleState', { state: 'active' })
  await page.bringToFront()
  await until(() => page.evaluate(() => sessionStorage.getItem('frozen') === '1'))
  await reconnected()
  // Model a just-approved fifth attempt with real Chrome lifecycle events.
  // The existing fixture above exercises the stable, uncharged restore.
  const beforeFreeze = page.dials
  await page.evaluate(() => document.addEventListener('freeze', () => {
    sessionStorage.setItem('harbor.boot.retry', JSON.stringify([Date.now() - 15000, 5]))
  }, { once: true }))
  await b.page.bringToFront()
  await until(() => page.evaluate(() => document.hidden))
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' })
  await delay(300)
  await cdp.send('Page.setWebLifecycleState', { state: 'active' })
  await page.bringToFront()
  await until(async () => (await page.locator('output').innerText()).includes('Automatic reconnect paused'))
  assert.equal(page.dials, beforeFreeze)
  await covered()
  await page.locator('button').first().click()
  await reconnected()
  assert.equal(page.dials, beforeFreeze + 1)
  console.log('seeded fifth attempt frozen: zero automatic dials, one manual, draft restored')
  await page.evaluate(async () => {
    const db = await new Promise((resolve) => {
      const open = indexedDB.open('harbor-workbench-v1')
      open.onsuccess = () => resolve(open.result)
    })
    const tx = db.transaction('versions', 'readwrite')
    const cursor = tx.objectStore('versions').openCursor()
    cursor.onsuccess = () => {
      const files = cursor.result.value
      files[0][0] ^= 1
      cursor.result.update(files)
    }
    await new Promise((resolve) => {
      tx.oncomplete = resolve
    })
    db.close()
  })
  await page.reload()
  const repaired = await ready()
  assert.ok(repaired > 0 && repaired < a.bytes)
  await a.stop(true)
  await page.goto(a.origin)
  await until(() => page.locator('button').isVisible())
  assert.equal(page.frames().length, 1)
  assert.ok(await page.evaluate(text => sessionStorage.getItem('harbor.boot.resume.v1')?.includes(text), draft))
  assert.match(await page.locator('output').innerText(), /Host or authorization unavailable/)
  const before = page.dials
  const wake = () => page.evaluate(() => {
    for (let i = 0; i < 10; i++) window.dispatchEvent(new Event('online'))
  })
  const retry = page.locator('button').first()
  for (let i = 1; i <= 5; i++) {
    const loaded = page.waitForEvent('load')
    await wake()
    await loaded
    await retry.waitFor()
    assert.equal(page.dials - before, i)
    assert.equal(page.frames().length, 1)
  }
  assert.match(await page.locator('output').innerText(), /Automatic reconnect paused/)
  await page.getByText(/Later/).click()
  await wake()
  await delay(1600)
  assert.equal(page.dials - before, 5)
  const manual = page.waitForEvent('load')
  await retry.evaluate(button => { button.click(); button.click() })
  await manual
  await retry.waitFor()
  assert.equal(page.dials - before, 6)
  assert.equal(page.frames().length, 1)
  assert.ok(await page.evaluate(text => sessionStorage.getItem('harbor.boot.resume.v1')?.includes(text), draft))
  console.log('offline quarantine: 5 automatic dials, 0 after Later, 1 manual')
  await page.goto('about:blank')
  const upgraded = await launch('A', '0.1.0-c', a)

  await restored()
  if (direct) {
    const count = await upgraded.page.evaluate(() => window.directBytes)
    console.log('DataChannel bytes before cut', count)
    assert.ok(count > 65536)
  }
  assert.equal(await b.ready(), b.bytes)
  const child = b.page.frames()[1]
  assert.ok(
    await child.evaluate(async () => {
      let denied = false
      try {
        await fetch('https://external.invalid/probe')
      } catch {
        denied = true
      }
      return denied && typeof RTCPeerConnection === 'undefined' && window.origin === 'null'
    })
  )
  assert.ok(
    await child.evaluate(async () => {
      const old = document.body
      let isolated = false
      try {
        parent.document.body = old
      } catch {
        isolated = true
      }
      const image = new Image()
      const failed = await new Promise((resolve) => {
        image.onload = () => resolve(false)
        image.onerror = () => resolve(true)
        image.src = 'https://external.invalid/test.png'
      })
      return isolated && failed && !Object.keys(localStorage).includes('harbor.boot.resume.v1')
    })
  )
  assert.equal(
    await b.page.evaluate(
      (text) => sessionStorage.getItem('harbor.boot.resume.v1')?.includes(text) ?? false,
      draft
    ),
    false
  )
  assert.equal(
    await b.page.evaluate(async () => {
      try {
        await fetch('https://external.invalid/parent')
        return false
      } catch {
        return true
      }
    }),
    true
  )
  await child.evaluate(() => {
    window.__harborSession.port.postMessage({ seq: 0 })
  })
  await until(() => b.page.frames().length === 1)
  await b.page.bringToFront()
  await b.page.reload()
  assert.equal(await b.ready(), 0)
  // A frozen tab misses the close notification. Recovery must authorize again before restoring anything.
  const sleepy = await context.newCDPSession(b.page)
  await b.page.frames()[1].evaluate(() => localStorage.setItem('harbor.draft.sleep', 'sleep-test'))
  await until(() =>
    b.page.evaluate(() => sessionStorage.getItem('harbor.boot.resume.v1')?.includes('sleep-test'))
  )
  await upgraded.page.bringToFront()
  await until(() => b.page.evaluate(() => document.hidden))
  await sleepy.send('Page.setWebLifecycleState', { state: 'frozen' })
  await delay(300)
  await b.call({ action: 'revokeDevice', deviceId: (await b.call()).devices[0].deviceId })
  await sleepy.send('Page.setWebLifecycleState', { state: 'active' })
  await b.page.bringToFront()
  await until(async () => (await b.page.locator('output').innerText()).includes('Host or authorization unavailable'))
  assert.equal(b.page.frames().length, 1)
  assert.match(await b.page.locator('output').innerText(), /Host or authorization unavailable/)
  assert.ok(await b.page.evaluate(() => sessionStorage.getItem('harbor.boot.resume.v1')?.includes('sleep-test')))
  for (const id of ['task', 'bot']) {
    const rows = await b.rpc.call('daemon.plugins', { action: 'status', businessVersion: 1 })
    assert.ok(rows.ok)
    const { revision, business } = rows.value.find(row => row.id === id)
    const disabled = await b.rpc.call('daemon.plugins', {
      action: 'setEnabled', id, enabled: false, revision, generation: business.generation, businessVersion: 1
    })
    assert.ok(disabled.ok)
  }
  const { invite } = await b.call({ action: 'createInvite', hubId: 'official', kind: 'device' })
  sensitive.push(new URLSearchParams(new URL(invite.url).hash.slice(1)).get('pair').split('.').at(-1))
  await b.page.bringToFront()
  await b.page.goto(invite.url)
  const pending = await until(async () => (await b.call()).pending[0])
  await b.call({ action: 'decidePairing', requestId: pending.requestId, allow: true })
  assert.equal(await b.ready(), 0)
  const renewed = b.page.frames()[1]
  assert.equal(await renewed.evaluate(() => localStorage.getItem('harbor.draft.sleep')), null)
  assert.ok(await b.page.evaluate(() => !sessionStorage.getItem('harbor.boot.resume.v1')?.includes('sleep-test')))
  await renewed.locator('.hb-mobile-nav-trigger:visible').first().click()
  await renewed.locator('.hb-rail-btn:visible').first().waitFor()
  assert.equal(await renewed.locator('.hb-rail-btn[aria-label="Bots"],.hb-rail-btn[aria-label="任务中心"]').count(), 0)
  console.log('re-pair isolated old grant and disabled navigation')
  console.log('frozen revocation blocked restoration')
  await upgraded.stop()
  delete a.reuse
  await launch('A', '0.1.0-c', a, false, true)
  const rollback = await launch('A', '0.1.0-a', a, true)
  await rollback.page.frames()[1].evaluate(() => localStorage.setItem('harbor.draft.revoke', 'test-revoke'))
  await until(() =>
    rollback.page.evaluate(() => sessionStorage.getItem('harbor.boot.resume.v1')?.includes('test-revoke'))
  )
  const { call } = rollback
  const deviceId = (await call()).devices[0].deviceId
  await call({ action: 'revokeDevice', deviceId })
  await until(() => rollback.page.frames().length === 1)
  assert.ok(await rollback.page.evaluate(() => sessionStorage.getItem('harbor.boot.resume.v1') === null))
  await rollback.page.reload()
  await until(() => rollback.page.locator('button').isVisible())
  assert.equal(rollback.page.frames().length, 1)
  assert.deepEqual(unexpected, [])
  console.log('revoked, no unexpected HTTP requests')
} finally {
  for (const fn of cleanup) await fn()
  // Chrome helpers may still flush profile files after the browser process exits.
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
