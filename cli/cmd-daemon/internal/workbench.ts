import { confirmBrowser, localBrowserAccess } from './local-browser.js'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { isIPv4 } from 'node:net'
import { promisify } from 'node:util'
import { WebSocket, WebSocketServer } from 'ws'
import {
  extractWorkbenchHtmlBuildId, normalizeBuildId, workbenchAssetType, workbenchBuilds, createHarborError, decodeJsonPayload, encodeFrame, encodeJsonFrame, FRAME_KIND, FrameDecoder,
  HelloParamsSchema, MAX_FRAME_PAYLOAD_BYTES, RPC_METHOD, RpcRequestSchema, WorkbenchReleaseRequest, type RpcResponse
} from '@harbor/contracts'
import { connectRpcClient, probeDaemonSocket, readDaemonToken, resolveDaemonPaths, type HarborRpcClient } from '../../rpc-client/index.js'
import type { DaemonCommandInput, DaemonCommandResult } from './daemon-cmd.js'

const limit = MAX_FRAME_PAYLOAD_BYTES + 5
const secret = () => randomBytes(32).toString('hex')

function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false
  }
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.byteLength !== bufB.byteLength) return false
  return timingSafeEqual(bufA, bufB)
}

// The CLI and proxy derive the same one-time path without sending a credential
// to an unknown port. A fresh client nonce prevents replay of an old proof.
function launchProof(token: string, purpose: 'verify' | 'open', origin: string, nonce: string) {
  return createHmac('sha256', token).update('workbench:' + purpose + ':' + origin + ':' + nonce).digest('hex')
}

async function reopen(origin: string, token: string, open: (link: string) => Promise<void>) {
  const nonce = secret()
  const response = await fetch(origin + '/api/open', {
    method: 'POST', headers: { 'X-Harbor-Nonce': nonce }, redirect: 'error', signal: AbortSignal.timeout(1500)
  })
  if (response.status !== 204 || !safeEqual(response.headers.get('X-Harbor-Proof'), launchProof(token, 'verify', origin, nonce))) {
    return false
  }
  await open(origin + '/open/' + launchProof(token, 'open', origin, nonce))
  return true
}

function resolveWorkbenchBuildId(dist: URL, rawHtml?: string): string | undefined {
  const fromEnv = normalizeBuildId(process.env.HARBOR_BUILD_ID)
  if (fromEnv) return fromEnv
  try {
    const html = rawHtml ?? readFileSync(new URL('index.html', dist), 'utf8')
    return normalizeBuildId(extractWorkbenchHtmlBuildId(html))
  } catch {
    return undefined
  }
}

// Only the first, authenticated frontend HELLO is rewritten, and local host module toggles
// (`daemon.plugins` status / setEnabled) are routed over the confirmed Unix control channel.
function bridge(
  browser: WebSocket,
  target: URL,
  session: string,
  token: string,
  getControl: () => HarborRpcClient,
  getBuildId: () => string | undefined
) {
  const timer = setTimeout(() => browser.terminate(), 10000)
  browser.once('close', () => clearTimeout(timer))
  browser.on('error', () => browser.terminate())
  browser.once('message', data => {
    clearTimeout(timer)
    const decoder = new FrameDecoder()
    const frames = decoder.push(data as Buffer)
    const frame = frames.ok && frames.value.length === 1 && frames.value[0]
    if (!frame || frame.kind !== FRAME_KIND.CTRL_RPC_REQ) return browser.terminate()
    const json = decodeJsonPayload(frame.payload)
    const request = RpcRequestSchema.safeParse(json.ok && json.value)
    if (!request.success || request.data.method !== RPC_METHOD.HELLO) return browser.terminate()
    const hello = HelloParamsSchema.safeParse(request.data.params)
    if (!hello.success || hello.data.clientKind !== 'frontend' || !hello.data.token || !safeEqual(hello.data.token, session)) {
      return browser.close(4001, 'Local session expired')
    }
    const message = encodeJsonFrame(frame.kind, { ...request.data, params: { ...hello.data, token } })
    if (!message.ok) return browser.terminate()
    const daemon = new WebSocket(target, { maxPayload: limit, handshakeTimeout: 5000 })
    browser.once('close', () => daemon.terminate())
    daemon.on('error', () => browser.terminate())
    daemon.once('close', () => browser.terminate())
    daemon.once('open', () => {
      daemon.send(message.value)
      browser.on('message', bytes => {
        if (daemon.bufferedAmount > limit) return daemon.terminate()
        const incoming = decoder.push(bytes as Buffer)
        if (!incoming.ok) return browser.terminate()
        for (const f of incoming.value) {
          if (f.kind === FRAME_KIND.CTRL_RPC_REQ) {
            const parsedJson = decodeJsonPayload(f.payload)
            const parsedReq = RpcRequestSchema.safeParse(parsedJson.ok && parsedJson.value)
            if (parsedReq.success && parsedReq.data.method === RPC_METHOD.DAEMON_PLUGINS) {
              const reqId = parsedReq.data.id
              if (!WorkbenchReleaseRequest.safeParse(parsedReq.data.params).success) {
                const errFrame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, {
                  id: reqId,
                  error: createHarborError('INVALID_ARGUMENT', 'Invalid workbench plugin operation')
                })
                if (errFrame.ok && browser.readyState === WebSocket.OPEN) browser.send(errFrame.value)
                continue
              }
              void getControl()
                .call(RPC_METHOD.DAEMON_PLUGINS, parsedReq.data.params ?? {})
                .then(res => {
                  const resFrame = encodeJsonFrame(
                    FRAME_KIND.CTRL_RPC_RES,
                    res.ok ? { id: reqId, result: res.value } : { id: reqId, error: res.error }
                  )
                  if (resFrame.ok && browser.readyState === WebSocket.OPEN) browser.send(resFrame.value)
                })
                .catch(() => {
                  const resFrame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, {
                    id: reqId,
                    error: createHarborError('UNAVAILABLE', 'Local daemon control unavailable')
                  })
                  if (resFrame.ok && browser.readyState === WebSocket.OPEN) browser.send(resFrame.value)
                })
              continue
            }
          }
          if (daemon.readyState === WebSocket.OPEN) {
            const rawFrame = encodeFrame(f.kind, f.payload)
            if (rawFrame.ok) daemon.send(rawFrame.value)
          }
        }
      })
      const helloReqId = request.data.id
      const clientBuildId = normalizeBuildId(hello.data.buildId)
      const outboundDecoder = new FrameDecoder()
      let helloSettled = false
      daemon.on('message', bytes => {
        if (browser.bufferedAmount > limit) return browser.terminate()
        if (helloSettled) {
          browser.send(bytes)
          return
        }
        const decoded = outboundDecoder.push(bytes as Buffer)
        if (!decoded.ok) {
          helloSettled = true
          browser.send(bytes)
          return
        }
        for (const df of decoded.value) {
          if (!helloSettled && df.kind === FRAME_KIND.CTRL_RPC_RES) {
            const parsedRes = decodeJsonPayload<RpcResponse>(df.payload)
            if (
              parsedRes.ok &&
              parsedRes.value &&
              parsedRes.value.id === helloReqId &&
              parsedRes.value.result &&
              typeof parsedRes.value.result === 'object'
            ) {
              helloSettled = true
              const resultObj = parsedRes.value.result as Record<string, unknown>
              const effectiveBuildId = normalizeBuildId(resultObj.buildId) ?? getBuildId()
              const buildIdMismatch =
                Boolean(resultObj.buildIdMismatch) ||
                Boolean(effectiveBuildId && clientBuildId && effectiveBuildId !== clientBuildId)
              const patched = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, {
                ...parsedRes.value,
                result: {
                  ...resultObj,
                  ...(effectiveBuildId ? { buildId: effectiveBuildId } : {}),
                  ...(buildIdMismatch ? { buildIdMismatch: true } : {})
                }
              })
              if (patched.ok) {
                browser.send(patched.value)
                continue
              }
            }
          }
          const rawOut = encodeFrame(df.kind, df.payload)
          if (rawOut.ok) browser.send(rawOut.value)
        }
      })
    })
  })
}

async function preview(res: ServerResponse, target: URL, path: string, token: string) {
  const url = new URL('/api/local-image', target)
  url.protocol = 'http:'
  url.searchParams.set('path', path)
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' })
  if (!response.ok || !response.body) return void res.writeHead(response.status).end()
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
  res.setHeader('Content-Type', response.headers.get('content-type') ?? 'application/octet-stream')
  res.end(Buffer.from(await response.arrayBuffer()))
}

function forwardAttachment(req: IncomingMessage, res: ServerResponse, target: URL, token: string) {
  const url = new URL(req.url!, target)
  url.protocol = 'http:'
  const headers: Record<string, string> = { Authorization: 'Bearer ' + token }
  for (const name of ['content-type', 'x-attachment-name']) {
    const value = req.headers[name]
    if (typeof value === 'string') headers[name] = value
  }
  const upstream = request(url, { method: req.method, headers }, reply => {
    for (const name of ['content-type', 'content-disposition']) {
      const value = reply.headers[name]
      if (value) res.setHeader(name, value)
    }
    res.writeHead(reply.statusCode ?? 502)
    reply.on('error', () => res.destroy())
    reply.pipe(res)
  })
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502).end()
    else res.destroy()
  })
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
}

function forwardLocalResource(req: IncomingMessage, res: ServerResponse, target: URL, token: string) {
  const url = new URL('/api/local-resource', target)
  url.protocol = 'http:'
  const headers: Record<string, string> = { Authorization: 'Bearer ' + token }
  if (typeof req.headers['content-type'] === 'string') {
    headers['content-type'] = req.headers['content-type']
  }
  const upstream = request(url, { method: 'POST', headers }, reply => {
    if (reply.headers['content-type']) {
      res.setHeader('content-type', reply.headers['content-type'])
    }
    res.writeHead(reply.statusCode ?? 502)
    reply.on('error', () => res.destroy())
    reply.pipe(res)
  })
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502).end()
    else res.destroy()
  })
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
}

async function openBrowser(url: string) {
  await promisify(execFile)(process.platform === 'darwin' ? 'open' : 'xdg-open', [url])
}

export function frontendBuild(configured = process.env.HARBOR_FRONTEND_DIST): URL {
  if (configured?.trim()) return pathToFileURL(resolve(configured.trim()) + sep)
  const candidates = workbenchBuilds(import.meta.url)
  return candidates.find(url => existsSync(new URL('index.html', url))) ?? candidates[0]!
}

export async function runWorkbench(
  input: DaemonCommandInput,
  open = openBrowser,
  dist = frontendBuild(),
  confirm = confirmBrowser
): Promise<DaemonCommandResult> {
  if (input.subcommand) {
    return { exitCode: 2, error: createHarborError('INVALID_ARGUMENT', 'Usage: harbor start [--home <path>]') }
  }
  const fail = (message: string) => ({ exitCode: 1, error: createHarborError('UNAVAILABLE', message) })
  const configuredPort = process.env.HARBOR_WEB_PORT?.trim() || '4310'
  const port = Number(configuredPort)
  if (!/^\d+$/.test(configuredPort) || port > 65535) return fail('Invalid HARBOR_WEB_PORT')
  const html = await readFile(new URL('index.html', dist), 'utf8').catch(() => '')
  if (!html.includes('/assets/')) return fail('Missing frontend build. Run pnpm build:full first.')
  const client = await connectRpcClient({ harborHome: input.harborHome })
  if (!client.ok) return { exitCode: 1, error: client.error }
  let control = client.value
  const paths = resolveDaemonPaths(input.harborHome)
  let stopped = false
  let ready = false
  const server = createServer()
  const sockets = new WebSocketServer({ noServer: true, maxPayload: limit })
  function stop() {
    if (stopped) return
    stopped = true
    for (const socket of sockets.clients) socket.terminate()
    server.close()
    server.closeAllConnections()
    void control.close()
  }
  async function endpoint() {
    const status = await control.call<{ wsUrl: string }>(RPC_METHOD.DAEMON_STATUS)
    const credential = await readDaemonToken(paths.tokenPath)
    if (!status.ok || !credential.ok) throw new Error()
    const target = new URL(status.value.wsUrl)
    if (target.hostname === '0.0.0.0') target.hostname = '127.0.0.1'
    else if (target.hostname === '[::]') target.hostname = '[::1]'
    if (target.protocol !== 'ws:' || target.username || target.password ||
        !(target.hostname === '[::1]' || (isIPv4(target.hostname) && target.hostname.startsWith('127.')))) {
      throw new Error()
    }
    return { target, token: credential.value }
  }
  try {
    let backend = await endpoint()
    // While the detached host is alive, wait for a verified control connection.
    // Never forward credentials to a port left behind by a stopped daemon.
    async function reconnect() {
      ready = false
      for (const socket of sockets.clients) socket.terminate()
      while (!stopped) {
        if (await probeDaemonSocket(join(paths.runDir, 'process-host.sock')) === 'dead') break
        await delay(500)
        if (stopped) return
        const next = await connectRpcClient({ harborHome: input.harborHome, autoStart: false })
        if (!next.ok) continue
        control = next.value
        try {
          backend = await endpoint()
          control.onClose(reconnect)
          ready = true
          return
        } catch {
          await control.close()
        }
      }
      stop()
    }
    control.onClose(reconnect)
    ready = true
    const session = secret()
    // Separate grants for different Harbor homes using the same loopback port.
    const scope = createHmac('sha256', backend.token).update('harbor-workbench-scope').digest('hex')
    const ticket = '/open/' + secret()
    const tickets = new Map([[ticket, Date.now() + 60000]])
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', resolve)
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
      stop()
      const opened = await reopen('http://127.0.0.1:' + port, backend.token, open).catch(() => false)
      if (!opened) throw error
      return { exitCode: 0, text: 'Opened the existing Harbor workbench.', data: { wsUrl: backend.target.href } }
    }
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error()
    const host = '127.0.0.1:' + address.port
    const origin = 'http://' + host
    const browsers = localBrowserAccess(origin, backend.token, session, confirm)
    server.on('upgrade', (req, socket, head) => {
      if (!ready || req.headers.host !== host || req.headers.origin !== origin || req.url !== '/ws') {
        return socket.destroy()
      }
      sockets.handleUpgrade(req, socket, head, ws =>
        bridge(ws, backend.target, session, backend.token, () => control, () => resolveWorkbenchBuildId(dist))
      )
    })
    server.on('request', (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-Frame-Options', 'DENY')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()')
      if (req.headers.host !== host ||
          (req.headers.origin && req.headers.origin !== origin)) return void res.writeHead(403).end()
      const path = req.url ?? '/'
      if (!ready && path.startsWith('/api/')) return void res.writeHead(503).end()
      const rawScopeHeader = typeof req.headers['x-harbor-scope'] === 'string' ? req.headers['x-harbor-scope'] : undefined
      if (path === '/api/local-browser' || path.startsWith('/api/local-browser?')) {
        if (!safeEqual(rawScopeHeader, scope)) return void res.writeHead(412).end()
        if (req.method === 'DELETE' && !safeEqual(req.headers.authorization, 'Bearer ' + session)) {
          return void res.writeHead(401).end()
        }
        void browsers.serve(req, res).catch(() => res.writeHead(503).end())
        return
      }
      if (path === '/api/open' && req.method === 'POST') {
        const nonce = req.headers['x-harbor-nonce']
        if (req.headers.origin || typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) {
          return void res.writeHead(403).end()
        }
        for (const [path, expires] of tickets) if (expires <= Date.now()) tickets.delete(path)
        if (tickets.size >= 16) return void res.writeHead(429).end()
        tickets.set('/open/' + launchProof(backend.token, 'open', origin, nonce), Date.now() + 60000)
        res.setHeader('X-Harbor-Proof', launchProof(backend.token, 'verify', origin, nonce))
        return void res.writeHead(204).end()
      }
      if (path === '/api/local-resource') {
        if (!safeEqual(req.headers.authorization, 'Bearer ' + session)) return void res.writeHead(401).end()
        if (req.method !== 'POST') return void res.writeHead(405).end()
        return forwardLocalResource(req, res, backend.target, backend.token)
      }
      if (/^\/api\/sessions\/[\w-]{1,128}\/attachments(?:\/[\w-]{1,128})?$/.test(path)) {
        if (!safeEqual(req.headers.authorization, 'Bearer ' + session)) return void res.writeHead(401).end()
        if (req.method !== 'GET' && req.method !== 'POST') return void res.writeHead(405).end()
        return forwardAttachment(req, res, backend.target, backend.token)
      }
      if (req.method !== 'GET') return void res.writeHead(403).end()
      if (path === '/' || Date.now() < (tickets.get(path) ?? 0)) {
        // The launcher can outlive multiple frontend builds.
        let html: string
        try {
          html = readFileSync(new URL('index.html', dist), 'utf8')
        } catch {
          return void res.writeHead(503).end()
        }
        const grant = path === '/' ? '' : session
        if (grant) tickets.delete(path)
        const browser = grant ? browsers.issue() : ''
        const buildId = resolveWorkbenchBuildId(dist, html)
        const buildMeta =
          buildId && !html.includes('name="harbor-build-id"')
            ? '<meta name="harbor-build-id" content="' + buildId + '">'
            : ''
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Content-Security-Policy', [
          "default-src 'self'",
          "frame-ancestors 'none'",
          "base-uri 'none'",
          "object-src 'none'",
          "form-action 'none'",
          "manifest-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "media-src 'self' blob:",
          "font-src 'self' data:",
          "connect-src 'self' ws://" + host,
          "script-src 'self'"
        ].join('; '))
        return void res.end(html
          .replace('<head>', '<head><meta name="harbor-local" content="' + grant + '" data-scope="' + scope + '" data-browser="' + browser + '">' + buildMeta)
          .replaceAll('src="./assets/', 'src="/assets/')
          .replaceAll('href="./assets/', 'href="/assets/')
          .replaceAll('src="./theme-init.js"', 'src="/theme-init.js"')
          .replaceAll('href="./favicon.svg"', 'href="/favicon.svg"')
          .replaceAll('href="./manifest.webmanifest"', 'href="/manifest.webmanifest"'))
      }
      if (path.startsWith('/api/local-image?')) {
        const params = new URL(path, origin).searchParams
        if (params.has('token')) return void res.writeHead(401).end()
        const authHeader = req.headers.authorization
        const headerToken =
          typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
            ? authHeader.slice('Bearer '.length).trim()
            : ''
        if (!safeEqual(headerToken, session)) return void res.writeHead(401).end()
        void preview(res, backend.target, params.get('path') ?? '', backend.token)
          .catch(() => res.writeHead(502).end())
        return
      }
      const type = path === '/favicon.svg' ? 'image/svg+xml'
        : path === '/manifest.webmanifest' ? 'application/manifest+json; charset=utf-8'
        : path === '/theme-init.js' ? 'text/javascript; charset=utf-8'
        : path.startsWith('/assets/') ? workbenchAssetType(path.slice('/assets/'.length)) : undefined
      if (!type) return void res.writeHead(404).end()
      res.setHeader('Content-Type', type)
      void readFile(new URL(path.slice(1), dist)).then(data => res.end(data), () => res.writeHead(404).end())
    })
    await open(origin + ticket)
    return { exitCode: 0, text: 'Opened Harbor workbench. Ctrl+C closes this connection only.', data: { wsUrl: backend.target.href } }
  } catch (cause) {
    stop()
    if ((cause as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      return fail(`Workbench port ${port} is in use. Set HARBOR_WEB_PORT to another port.`)
    }
    return fail('Could not open the local workbench. Check harbor daemon status and the default browser.')
  }
}
