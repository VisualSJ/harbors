import { createSqliteStorage } from '@harbor/core'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { decodeJsonPayload, encodeJsonFrame, FRAME_KIND, FrameDecoder, type RpcResponse } from '@harbor/contracts'
import { expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { createDeviceRegistry, prepareLanCertificate } from '../../../../server/auth/index.js'
import { startLanGateway, startWsTransport, type LanGateway } from '../../../../server/transport-ws/index.js'

it('keeps the local listener usable after a port conflict and rejects foreign browser origins', async () => {
  const options = {
    token: 'local-only',
    handler: { onRpcRequest: async () => ({ id: 'local' }) }
  }
  expect((await startWsTransport({ ...options, host: 'public.example.invalid' })).ok).toBe(false)
  const local = await startWsTransport(options)
  if (!local.ok) throw new Error(local.error.message)
  try {
    const conflict = await startWsTransport({ ...options, port: local.value.port })
    expect(conflict).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    const foreign = new WebSocket(local.value.wsUrl, { origin: 'https://other.invalid' })
    await expect(once(foreign, 'open')).rejects.toThrow('401')
    const trusted = new WebSocket(local.value.wsUrl, { origin: 'http://127.0.0.1:4231' })
    await once(trusted, 'open')
    trusted.close()
  } finally {
    await local.value.close()
  }
})

it('serves a confined app over verified TLS and revokes every socket of just the selected device', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-lan-'))
  const host = '127.0.0.1'
  let now = Date.now()
  let server: LanGateway | undefined
  const devices = createDeviceRegistry(':memory:', () => {}, id => server?.disconnect(id), () => now)
  const db = createSqliteStorage(join(dir, 'state.db'))
  for (const sessionId of ['one', 'two']) db.upsertSession({
    sessionId, workspaceId: 'ws', title: 'test', cwd: dir, agentKind: 'claude', agentMode: 'structured',
    status: 'idle', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
  })
  const workspace = join(dir, 'work')
  const distDir = join(dir, 'dist')
  const assets = join(distDir, 'assets')
  vi.stubEnv('HARBOR_LAN_CERT', undefined)
  vi.stubEnv('HARBOR_LAN_KEY', undefined)
  try {
    await mkdir(assets, { recursive: true })
    await mkdir(workspace)
    await writeFile(join(distDir, 'index.html'), '<head><script src="/assets/main.js"></script></head>')
    await writeFile(join(assets, 'main.js'), 'application')
    await writeFile(join(workspace, 'view.png'), 'image')
    await writeFile(join(dir, 'private.png'), 'not public')
    await symlink(join(dir, 'private.png'), join(assets, 'extra.js'))
    await symlink(join(dir, 'private.png'), join(workspace, 'leak.png'))
    await symlink(dir, join(dir, 'alias'), 'dir')
    const tls = await prepareLanCertificate(join(dir, 'cert'), host)
    const ca = await readFile(tls.certificatePath!)
    server = await startLanGateway({
      attachments: db.attachments, ...tls, devices, distDir, host, port: 0, bootId: 'boot',
      workspaceRoots: () => [workspace, join(dir, 'alias'), parse(dir).root],
      handler: {
        async onRpcRequest(conn, req) {
          return { id: req.id, result: { deviceId: conn.deviceId, kind: conn.clientKind } }
        }
      }
    })
    const origin = new URL(server.url).origin
    function http(path: string, body?: string, headers: Record<string, string> = {}) {
      return new Promise<{ code: number; text: string; cookies: string[] }>((resolve, reject) => {
        const req = request(origin + path, {
          ca, agent: false, method: body ? 'POST' : 'GET',
          headers: { 'Content-Type': 'application/json', Origin: origin, ...headers }
        }, res => {
          let text = ''
          res.setEncoding('utf8')
          res.on('error', reject)
          res.on('data', chunk => { text += chunk })
          res.on('end', () => resolve({ code: res.statusCode!, text, cookies: res.headers['set-cookie'] ?? [] }))
        })
        req.on('error', reject)
        req.end(body)
      })
    }
    const access = (action: string, Cookie = '') => http('/api/access', JSON.stringify({ action }), { Cookie })
    const image = (file: string, Cookie = '') =>
      http('/api/local-image?path=' + encodeURIComponent(join(workspace, file)), undefined, { Cookie })
    const socket = (Cookie: string, from = origin) =>
      new WebSocket(origin.replace('https:', 'wss:') + '/ws', { headers: { Cookie }, ca, origin: from })
    async function rpc(ws: WebSocket, method: string) {
      const frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: method, method,
        params: { token: 'paired-browser', protocolVersion: 1, clientKind: 'cli', deviceId: 'untrusted' }
      })
      if (!frame.ok) throw new Error(frame.error.message)
      ws.send(frame.value)
      const [message] = await once(ws, 'message')
      const frames = new FrameDecoder().push(message)
      if (!frames.ok) throw new Error(frames.error.message)
      const decoded = decodeJsonPayload<RpcResponse>(frames.value[0]!.payload)
      if (!decoded.ok) throw new Error(decoded.error.message)
      return decoded.value.result
    }

    expect((await http('/')).text).toContain('name="harbor-access" content="lan"')
    expect((await http('/assets/main.js')).text).toBe('application')
    expect((await http('/assets/extra.js')).code).toBe(404)
    expect((await http('/private.png')).code).toBe(404)
    expect((await http('/', undefined, { Host: host + ':1' })).code).toBe(403)
    expect((await http('/api/access', '{"action":"request"}', { Origin: 'https://other.invalid' })).code).toBe(403)
    expect((await http('/api/access', 'x'.repeat(3000))).code).toBe(413)
    expect((await image('view.png')).code).toBe(401)
    expect(devices.pending()).toHaveLength(0)

    const cookieValue = (value: string) => value.split(';')[0]!
    const first = await access('request')
    expect(first.cookies[0]).toContain('Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=120')
    const pending = cookieValue(first.cookies[0]!)
    expect(JSON.parse(first.text)).toMatchObject({ state: 'pending', code: devices.pending()[0]!.code })
    await expect(once(socket(pending), 'open')).rejects.toThrow('401')
    expect(devices.decide(devices.pending()[0]!.requestId, false)).toBe(true)
    expect(JSON.parse((await access('status', pending)).text)).toEqual({ state: 'denied' })
    const timeout = cookieValue((await access('request')).cookies[0]!)
    now += 121_000
    expect(JSON.parse((await access('status', timeout)).text)).toEqual({ state: 'expired' })

    async function pair() {
      const ticket = cookieValue((await access('request')).cookies[0]!)
      const issued = devices.pending()[0]!
      expect(devices.decide(issued.requestId, true)).toBe(true)
      expect(JSON.parse((await access('status')).text)).toEqual({ state: 'unpaired' })
      const response = await access('status', ticket)
      expect(JSON.parse(response.text)).toEqual({ state: 'authorized' })
      expect(JSON.parse((await access('status', ticket)).text)).toEqual({ state: 'expired' })
      const cookie = response.cookies.find(c => c.startsWith('__Host-harbors-device='))!
      expect(cookie).toContain('Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000')
      return cookieValue(cookie)
    }
    const one = await pair()
    const two = await pair()
    const path = '/api/sessions/one/attachments'
    const upload = { 'X-Attachment-Name': 'test.json', Cookie: one }
    expect((await http(path, '{}')).code).toBe(401)
    expect((await http(path, '{}', { ...upload, Origin: 'https://other.invalid' })).code).toBe(403)
    const posted = await http(path, '{}', upload)
    expect(posted.code).toBe(201)
    const file = path + '/' + JSON.parse(posted.text).id
    expect((await http(file)).code).toBe(401)
    expect((await http(file, undefined, { Cookie: one })).text).toBe('{}')
    expect((await http(file.replace('/one/', '/two/'), undefined, { Cookie: one })).code).toBe(404)
    expect((await http(path + '/..%2Fprivate', undefined, upload)).code).toBe(404)
    expect((await http(path, 'x'.repeat(10485761), upload)).code).toBe(413)
    expect((await image('view.png', one)).text).toBe('image')
    expect((await image('leak.png', one)).code).toBe(404)
    expect((await image('../private.png', one)).code).toBe(404)
    expect((await image('../alias/private.png', one)).code).toBe(404)
    await expect(once(socket(one, 'https://other.invalid'), 'open')).rejects.toThrow()
    const a = socket(one)
    const b = socket(one)
    const c = socket(two)
    await Promise.all([a, b, c].map(ws => once(ws, 'open')))
    const result = await rpc(a, 'hello') as { deviceId: string }
    expect(result).toMatchObject({ authenticated: true, bootId: 'boot', clientKind: 'remote' })
    expect(await rpc(a, 'inspect')).toEqual({ deviceId: result.deviceId, kind: 'remote' })
    await rpc(c, 'hello')
    const closed = Promise.all([once(a, 'close'), once(b, 'close')])
    expect(devices.revoke(result.deviceId)).toBe(true)
    expect((await closed).map(([code]) => code)).toEqual([4003, 4003])
    await expect(once(socket(one), 'open')).rejects.toThrow('401')
    expect((await image('view.png', one)).code).toBe(401)
    expect(await rpc(c, 'inspect')).toMatchObject({ kind: 'remote' })
    const expired = once(c, 'close')
    now += 31 * 86_400_000
    devices.sweep()
    expect((await expired)[0]).toBe(4003)
    await server.close()
    await expect(http('/')).rejects.toThrow()
  } finally {
    await server?.close()
    db.close()
    devices.close()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)
