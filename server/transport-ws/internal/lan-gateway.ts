import { serveChatAttachment } from './chat-attachments.js'
import { createServer } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIPv4 } from 'node:net'
import type { Duplex } from 'node:stream'
import { MAX_FRAME_PAYLOAD_BYTES, type LanAccess } from '@harbor/contracts'
import { WebSocket, WebSocketServer } from 'ws'
import { bindWsConnection, type WsTransportHandler } from './ws-transport.js'
import { loadLanApp, sendWorkspaceImage } from './lan-files.js'

export interface LanGatewayOptions {
  readonly attachments?: import('@harbor/core').ChatAttachmentStore
  readonly host: string
  readonly port: number
  readonly cert: string
  readonly key: string
  readonly bootId: string
  readonly distDir: string
  readonly handler: WsTransportHandler
  readonly workspaceRoots: () => readonly string[]
  readonly devices: {
    multiHost(id:string): boolean
    authorize(secret: string): string | undefined
    request(name: string, ip: string, userAgent: string): { secret: string; status: LanAccess }
    poll(secret: string): { status: LanAccess; deviceSecret?: string }
  }
}

export interface LanGateway {
  readonly url: string
  disconnect(deviceId: string, reconnect?:boolean): void
  close(restart?:boolean): Promise<void>
}

const DEVICE = '__Host-harbors-device'
const PAIR = '__Host-harbors-pair'
const MAX_BODY = 2048

function privateAddress(ip: string) {
  return isIPv4(ip) && (ip === '127.0.0.1' || /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip))
}

function cookie(req: IncomingMessage, key: string): string {
  const prefix = key + '='
  const parts = req.headers.cookie?.split(';').map(s => s.trim()).filter(s => s.startsWith(prefix))
  return parts?.length === 1 ? parts[0]!.slice(prefix.length) : ''
}

function setCookie(key: string, value: string, seconds: number) {
  return key + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + seconds
}

function reject(res: ServerResponse, status: number) {
  res.writeHead(status, { Connection: 'close' }).end()
}

// Bound even if many source addresses contact the host. All limits are local
// to the current listener, independent of the longer-lived device registry.
function rateLimiter() {
  let reset = Date.now() + 60_000
  const counts = new Map<string, number>()
  return (key: string, limit: number) => {
    if (Date.now() >= reset) {
      reset = Date.now() + 60_000
      counts.clear()
    }
    if (counts.size >= 4096 && !counts.has(key)) return false
    const n = (counts.get(key) ?? 0) + 1
    counts.set(key, n)
    return n <= limit
  }
}

async function access(
  req: IncomingMessage, res: ServerResponse, ip: string,
  devices: LanGatewayOptions['devices'], allow: ReturnType<typeof rateLimiter>
) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
    return reject(res, 415)
  }
  if (Number(req.headers['content-length']) > MAX_BODY) return reject(res, 413)
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_BODY) return reject(res, 413)
    chunks.push(chunk)
  }
  if (res.destroyed || req.socket.destroyed) return
  let body: { action?: unknown; name?: unknown } | null
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return reject(res, 400)
  }
  if (!body || (body.action !== 'status' && body.action !== 'request')) return reject(res, 400)
  const device = cookie(req, DEVICE)
  const pair = cookie(req, PAIR)
  const reply = (status: LanAccess) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(status))
  }
  if (device && devices.authorize(device)) return reply({ state: 'authorized' })
  const clearPair = setCookie(PAIR, '', 0)
  if (pair) {
    const { status, deviceSecret } = devices.poll(pair)
    if (deviceSecret && status.state === 'authorized') {
      res.setHeader('Set-Cookie', [clearPair, setCookie(DEVICE, deviceSecret, 30 * 86_400)])
      return reply(status)
    }
    if (status.state === 'pending') return reply(status)
    if (body.action === 'status') {
      res.setHeader('Set-Cookie', clearPair)
      return reply(status)
    }
  }
  if (body.action === 'status') return reply({ state: 'unpaired' })
  if (!allow('pair:' + ip, 10)) return reject(res, 429)
  const name = typeof body.name === 'string' ? body.name : ''
  const request = devices.request(name, ip, req.headers['user-agent'] ?? '')
  res.setHeader('Set-Cookie', setCookie(PAIR, request.secret, 120))
  reply(request.status)
}

export async function startLanGateway(options: LanGatewayOptions): Promise<LanGateway> {
  const { host, port, cert, key, devices, handler, bootId } = options
  if (!privateAddress(host)) throw new Error('A private IPv4 interface is required')
  const serveApp = await loadLanApp(options.distDir)
  const allow = rateLimiter()
  const sockets = new Set<Duplex>()
  const connections = new Map<WebSocket, { id: string; authorized(): boolean }>()
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_PAYLOAD_BYTES + 5 })
  let origin = ''
  let closed: Promise<void> | undefined

  function authorize(secret: string) {
    if (closed || !secret) return
    try { return devices.authorize(secret) } catch { return undefined }
  }

  function validRequest(req: IncomingMessage, strict: boolean) {
    if (closed || !privateAddress(req.socket.remoteAddress ?? '') || 'https://' + req.headers.host !== origin) return false
    // Top-level camera/manual navigation and same-origin GETs may omit Origin.
    return (!strict && req.headers.origin === undefined) || req.headers.origin === origin
  }

  async function respond(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Cache-Control', 'no-store')
    const url = req.url ?? ''
    if (!validRequest(req, req.method === 'POST')) return reject(res, 403)
    const ip = req.socket.remoteAddress!
    if (!allow('http:' + ip, 720)) return reject(res, 429)
    if (url === '/api/access') {
      if (req.method !== 'POST') return reject(res, 405)
      const deadline = setTimeout(() => req.destroy(), 10_000)
      try { return await access(req, res, ip, devices, allow) }
      finally { clearTimeout(deadline) }
    }
    if (url.startsWith('/api/sessions/')) {
      const secret = cookie(req, DEVICE)
      const id = authorize(secret)
      return serveChatAttachment(req, res, options.attachments, () => !!id && authorize(secret) === id)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return reject(res, 405)
    if (url.startsWith('/api/local-image?')) {
      const secret = cookie(req, DEVICE)
      const id = authorize(secret)
      if (!id) return reject(res, 401)
      return sendWorkspaceImage(res, new URL(url, origin), options.workspaceRoots(),
        () => authorize(secret) === id)
    }
    await serveApp(res, url, origin)
  }

  const server = createServer({
    cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 8000, headersTimeout: 8000,
    requestTimeout: 300_000, keepAliveTimeout: 5000, maxHeaderSize: 16_384
  }, (req, res) => {
    void respond(req, res).catch(() => res.headersSent ? res.destroy() : reject(res, 503))
  })
  server.maxConnections = 128
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })

  server.on('upgrade', (req, socket, head) => {
    if (!validRequest(req, true) || req.url !== '/ws' || !allow('ws:' + req.socket.remoteAddress, 60)) {
      socket.destroy()
      return
    }
    const secret = cookie(req, DEVICE)
    const id = authorize(secret)
    if (!id) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const multiHost = devices.multiHost(id)
      const device = {
        id, multiHost,
        authorized: () => {
          if (authorize(secret) === id && devices.multiHost(id) === multiHost) return true
          disconnect(id)
          return false
        }
      }
      connections.set(ws, device)
      ws.once('close', () => connections.delete(ws))
      bindWsConnection(ws, {
        token: 'paired-browser', handler, getServerInfo: () => ({ bootId, deviceId: id, multiHost, chatAttachments: !!options.attachments })
      }, device)
    })
  })

  await new Promise<void>((resolve, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.removeListener('error', rejectListen)
      const address = server.address()
      if (!address || typeof address === 'string') return rejectListen(new Error('Missing LAN address'))
      origin = new URL('https://' + host + ':' + address.port).origin
      resolve()
    })
  })

  function disconnect(id: string, reconnect=false) {
    for (const [ws, device] of connections) {
      if (device.id !== id || ws.readyState !== WebSocket.OPEN) continue
      ws.close(reconnect ? 1012 : 4003, reconnect ? 'permissions changed' : 'device access ended')
      const timer = setTimeout(() => ws.terminate(), 250)
      timer.unref()
      ws.once('close', () => clearTimeout(timer))
    }
  }

  // TCP can remain half-open after a phone switches networks. Bound the
  // lifetime of the old connection and its exclusive terminal attachment.
  const awaitingPong = new WeakSet<WebSocket>()
  const heartbeat = setInterval(() => {
    for (const ws of connections.keys()) {
      if (ws.readyState !== WebSocket.OPEN) continue
      if (awaitingPong.has(ws)) {
        ws.terminate()
        continue
      }
      awaitingPong.add(ws)
      ws.once('pong', () => awaitingPong.delete(ws))
      ws.ping()
    }
  }, 15_000)
  heartbeat.unref()
  const sweep = setInterval(() => {
    for (const device of connections.values()) device.authorized()
  }, 1000)
  sweep.unref()

  return {
    url: origin + '/',
    disconnect,
    close(restart=false) {
      if (closed) return closed
      clearInterval(sweep)
      clearInterval(heartbeat)
      // Deny new traffic immediately. Give connected browsers a bounded
      // chance to distinguish a deliberate stop from a temporary outage.
      closed = new Promise<void>(resolve => {
        const deadline = setTimeout(() => {
          for (const socket of sockets) socket.destroy()
        }, 250)
        server.close(() => {
          clearTimeout(deadline)
          resolve()
        })
      })
      for (const ws of connections.keys()) ws.close(restart ? 1012 : 4004, 'LAN listener stopped')
      wss.close()
      server.closeAllConnections()
      return closed
    }
  }
}
