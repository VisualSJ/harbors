// Isolated package experiment. Replace only the WebSocket dial in the temporary
// extracted transport, retaining the official origin and transcript bindings.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { plugin, writeTrustedSingleFilePlugin } from '../tests/e2e/task-fixture.ts'
import { WebSocket } from 'ws'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || 'playwright-core')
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

try {
  const gateway = extract('harbor-gateway-v' + version)
  const { createHubServer } = await import(gateway + '/hub/dist/index.js')
  const hub = await createHubServer({ publicMode: true, host: '127.0.0.1', port: 0, staticDir: null })
  cleanup.unshift(() => hub.close())
  assert.match(hub.wsUrl, /^ws:\/\/127\.0\.0\.1:/)
  const browser = await chromium.launch({
    channel: 'chrome',
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE *.local']
  })
  cleanup.unshift(() => browser.close())
  extract('harbor-bootstrap')
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const direct = process.argv.includes('--direct')
  if (!direct)
    await context.addInitScript(() => Object.defineProperty(window, 'RTCPeerConnection', { value: undefined }))
  const unexpected = []
  async function launch(name, release, existing, rollback = false, corrupt = false) {
    const stage = mkdtempSync(join(root, 'host-'))
    execFileSync(process.execPath, [
      'scripts/pack-release.mjs',
      '--target',
      'full',
      '--version',
      release,
      '--out-dir',
      stage
    ])
    execFileSync('tar', ['-xzf', join(stage, 'harbors-v' + release + '.tar.gz'), '-C', stage])
    const full = join(stage, 'harbors-v' + release)
    if (corrupt) writeFileSync(join(full, 'frontend/dist/workbench/app.js'), 'throw Error("unverified")')
    const connector = full + '/server/dist/nodes/internal/hub-connector.js'
    const original = readFileSync(connector, 'utf8')
    assert.ok(original.includes('new WebSocket(options.url,'))
    writeFileSync(
      connector,
      original.replace('new WebSocket(options.url,', 'new WebSocket(' + JSON.stringify(hub.wsUrl) + ',')
    )
    const { startHarborDaemon } = await import(full + '/server/dist/index.js')
    const { connectRpcClient } = await import(full + '/cli/dist/rpc-client/index.js')
    const harborHome = join(root, name)
    await writeTrustedSingleFilePlugin(join(harborHome, 'config/agents'), 'fixture.mjs', plugin)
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
    const page = await context.newPage()
    // Test driver multiplexes synthetic calls on the same unprivileged child port.
    await page.addInitScript(() => {
      if (window === top) {
        if (!window.RTCPeerConnection) return
        window.directBytes = 0
        const open = RTCPeerConnection.prototype.createDataChannel
        RTCPeerConnection.prototype.createDataChannel = function (...args) {
          const channel = open.apply(this, args)
          channel.addEventListener('message', (e) => {
            window.directBytes += e.data.byteLength
            if (window.directBytes > 65536 && !window.cut) {
              window.cut = true
              channel.close()
            }
          })
          return channel
        }
        return
      }
      let seq = 0
      const send = MessagePort.prototype.postMessage
      MessagePort.prototype.postMessage = function (data, ...rest) {
        if (data?.bytes instanceof Uint8Array && this === window.__harborSession?.port) data.seq = ++seq
        return send.call(this, data, ...rest)
      }
    })
    const origin = new URL(invite.url).origin
    page.on('pageerror', (error) => unexpected.push(error.name))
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
    await page.routeWebSocket('**/*', (client) => {
      assert.ok(client.url() === origin.replace('https:', 'wss:') + '/ws')
      const ws = new WebSocket(hub.wsUrl)
      const secret = new URLSearchParams(new URL(invite.url).hash.slice(1)).get('pair')?.split('.').at(-1)
      const inspect = (bytes) => {
        for (const marker of ['fixture goal', 'workbench-test', 'TEST_PASSED', 'app.js', 'oneTimeSecret', secret])
          if (marker && bytes.includes(marker)) unexpected.push('plaintext')
      }
      ws.on('message', (bytes, binary) => {
        inspect(bytes)
        setTimeout(() => client.send(binary ? bytes : bytes.toString()), existing && direct ? 70 : 0)
      })
      ws.on('close', () => client.close())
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
      assert.equal(await page.locator('output').innerText(), 'Harbors · ' + release)
      console.log(name, release, 'verified frame, downloaded', bytes)
      return bytes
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
    const bytes = await ready()
    assert.ok(rollback ? bytes === 0 : bytes > 0)
    return {
      page,
      bytes,
      origin,
      rpc,
      call,
      ready,
      async stop() {
        await page.close()
        await rpc.close()
        await daemon.shutdown()
        stopped = true
      }
    }
  }
  const a = await launch('A', '0.1.0-a')
  const b = await launch('B', '0.1.0-b')
  assert.notEqual(a.origin, b.origin)
  const { page, rpc, ready } = a
  const repoPath = join(root, 'fixture-repo')
  mkdirSync(repoPath)
  const workspace = await rpc.call('workspace.register', { repoPath, name: 'Fixture' })
  assert.ok(workspace.ok)
  await page.frames()[1].evaluate(async (workspaceId) => {
    const port = window.__harborSession.port
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const pending = new Map()
    let terminal = ''
    port.addEventListener('message', ({ data }) => {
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
          if (denied ? res.error?.code !== 'UNAUTHORIZED' : res.error)
            reject(Error(method + ' ' + res.error?.code))
          else resolve(res.result)
        })
        send(1, encoder.encode(JSON.stringify({ id, method, params })))
      })
    }
    await call('node.call', {}, true)
    await call('hub.manage', { action: 'setDirect', enabled: true }, true)
    const bot = await call('bot.create', { name: 'Fixture', agentKind: 'task-fixture' })
    const { sessionId } = await call('bot.createSession', { botId: bot.botId })
    await call('agent.sendTurn', { sessionId, content: 'fixture goal' })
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
    const term = await call('terminal.create', { workspaceId, cols: 80, rows: 24, command: '/bin/sh' })
    const sid = term.session.sessionId
    await call('terminal.attach', { sessionId: sid, cols: 80, rows: 24 })
    await call('terminal.control', { sessionId: sid, action: 'take' })
    const body = encoder.encode(sid + "printf '%s_%s' TEST PASSED\n")
    send(17, Uint8Array.from([0, sid.length, ...body]))
    for (let i = 0; i < 50 && !terminal.includes('TEST_PASSED'); i++) await new Promise((r) => setTimeout(r, 100))
    if (!terminal.includes('TEST_PASSED')) throw Error('PTY')
    await call('terminal.kill', { sessionId: sid })
  }, workspace.value.workspaceId)
  console.log('bridge denied cross-target and management; chat, attachment and terminal OK')
  await page.reload()
  assert.equal(await ready(), 0)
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
  await a.stop()
  const upgraded = await launch('A', '0.1.0-c', a)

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
  await child.evaluate(() => {
    window.__harborSession.port.postMessage({ seq: 0 })
  })
  await until(() => b.page.frames().length === 1)
  await b.page.reload()
  assert.equal(await b.ready(), 0)
  await upgraded.stop()
  await launch('A', '0.1.0-c', a, false, true)
  const rollback = await launch('A', '0.1.0-a', a, true)
  const { call } = rollback
  const deviceId = (await call()).devices[0].deviceId
  await call({ action: 'revokeDevice', deviceId })
  await until(() => rollback.page.frames().length === 1)
  await rollback.page.reload()
  await until(() => rollback.page.locator('button').isVisible())
  assert.equal(rollback.page.frames().length, 1)
  assert.deepEqual(unexpected, [])
  console.log('revoked, no unexpected HTTP requests')
} finally {
  for (const fn of cleanup) await fn()
  rmSync(root, { recursive: true, force: true })
}
