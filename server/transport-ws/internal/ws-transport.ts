import { serveChatAttachment } from './chat-attachments.js'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { isIP, isIPv4, type AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkCompatChainRange,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  COMPAT_STEPS,
  createHarborError,
  createProtocolCompatError,
  decodeJsonPayload,
  err,
  FRAME_KIND,
  FrameDecoder,
  HelloParamsSchema,
  isSensitiveResourcePath,
  MAX_FRAME_PAYLOAD_BYTES,
  negotiateProtocol,
  normalizeBuildId,
  ok,
  parseAllowedOrigins,
  parseCompatHello,
  RPC_METHOD,
  RpcRequestSchema,
  runCompatDown,
  SERVER_CAPABILITIES,
  type CompatSecurityFloor,
  type CompatStep,
  type Result,
  type RpcResponse,
  type SecurityAuditPort,
  type WireFrame
} from '@harbor/contracts'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { verifyBearerToken } from '../../auth/index.js'
import {
  createTransportRouter, frameSender, writeRpcResponse,
  type RpcDeliveryObserver, type TransportConnection, type TransportHandler
} from '../../transport-common/index.js'

export type WsClientKind = TransportConnection['clientKind']
export type WsTransportConnection = TransportConnection
export type WsTransportHandler = TransportHandler

export interface WsTransportOptions {
  readonly attachments?: import('@harbor/core').ChatAttachmentStore
  readonly localResourceAction?: (query: {sessionId: string; turnId: string; path: string; parent?: string}, action: 'open' | 'reveal') => Promise<void>
  readonly getLocalImageRoots?: () => readonly string[]
  readonly harborHome?: string
  readonly host?: string
  readonly port?: number
  readonly allowedOrigins?: readonly string[]
  readonly token: string
  readonly handler: WsTransportHandler
  readonly getServerInfo?: () => Readonly<Record<string, unknown>>
  readonly securityAudit?: SecurityAuditPort
  readonly authTimeoutMs?: number
  readonly heartbeatIntervalMs?: number
  readonly maxMissedPongs?: number
  readonly buildId?: string
  readonly protocolVersion?: number
  readonly capabilities?: readonly string[]
  readonly securityFloor?: CompatSecurityFloor
  readonly sameOriginDeployment?: boolean
  readonly compatSteps?: readonly CompatStep<any, any>[]
}

export interface WsTransportServer {
  readonly host: string
  readonly port: number
  readonly wsUrl: string
  close(): Promise<void>
}

function rawDataToUint8Array(raw: RawData): Uint8Array {
  if (Buffer.isBuffer(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw)
  }
  if (Array.isArray(raw)) {
    const joined = Buffer.concat(raw)
    return new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength)
  }
  return new Uint8Array(0)
}

function sendWsRpcResponse(
  ws: WebSocket, response: RpcResponse, closeCode?: number, closeReason?: string,
  observer?: RpcDeliveryObserver, active = () => ws.readyState === WebSocket.OPEN
): void {
  writeRpcResponse(response, {
    active,
    write(bytes, done) {
      ws.send(bytes, error => {
        done(error)
        if (!error && closeCode !== undefined && ws.readyState === WebSocket.OPEN) ws.close(closeCode, closeReason)
      })
    },
    abort: () => ws.terminate()
  }, observer)
}

export const MAX_LOCAL_IMAGE_BYTES = 25 * 1024 * 1024

export const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
}

function normalizeLocalImagePath(rawPath: string): string | null {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0 || trimmed.includes('\0')) return null
  let resolved = trimmed
  if (/^file:\/\//i.test(trimmed)) {
    try {
      resolved = fileURLToPath(trimmed)
    } catch {
      return null
    }
  }
  if (!path.isAbsolute(resolved)) {
    return null
  }
  return path.normalize(resolved)
}

function isPathInsideRoot(rootDir: string, targetPath: string): boolean {
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32'
  const a = caseInsensitive ? rootDir.toLowerCase() : rootDir
  const b = caseInsensitive ? targetPath.toLowerCase() : targetPath
  const rel = path.relative(a, b)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

async function resolveAllowedRoots(getRoots?: () => readonly string[]): Promise<string[]> {
  if (!getRoots) return []
  const rawRoots = getRoots()
  const resolved: string[] = []
  const seen = new Set<string>()
  for (const root of rawRoots) {
    if (!root || !path.isAbsolute(root)) continue
    let canonical: string
    try {
      canonical = await realpath(root)
    } catch {
      canonical = path.resolve(root)
    }
    if (!seen.has(canonical)) {
      seen.add(canonical)
      resolved.push(canonical)
    }
  }
  return resolved
}

function buildCorsHeaders(req: IncomingMessage, attachments = false): Record<string, string> {
  const origin = req.headers.origin
  if (origin === undefined) return {}
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': attachments ? 'Authorization, Content-Type, X-Attachment-Name' : 'Authorization',
    'Access-Control-Allow-Methods': attachments ? 'GET, POST, OPTIONS' : 'GET, HEAD, OPTIONS',
    Vary: 'Origin'
  }
}

async function handleLocalMediaHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  expectedToken: string,
  getLocalImageRoots?: () => readonly string[],
  securityAudit?: SecurityAuditPort,
  harborHome?: string
): Promise<void> {
  const corsHeaders = buildCorsHeaders(req)
  const auditDeny = (denialReason: string, status: number, requestedPath?: string): void => {
    void securityAudit?.record({
      actionClass: 'informational',
      category: 'http',
      action: 'local-image.denied',
      outcome: 'denied',
      subject: `http:${req.socket.remoteAddress ?? 'unknown'}`,
      target: '/api/local-image',
      denialReason,
      meta: {
        status,
        method: req.method,
        ...(req.headers.origin ? { origin: req.headers.origin } : {}),
        ...(requestedPath ? { path: requestedPath } : {})
      }
    })
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Invalid URL')
    return
  }

  if (parsedUrl.pathname !== '/api/local-image') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Not Found')
    return
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...corsHeaders,
      'Access-Control-Max-Age': '600'
    })
    res.end()
    return
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Method Not Allowed')
    return
  }

  if (parsedUrl.searchParams.has('token')) {
    auditDeny('Query token authentication is not allowed', 401)
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Query token authentication is not allowed')
    return
  }

  const authHeader = req.headers.authorization
  const headerToken =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : ''
  if (!verifyBearerToken(headerToken, expectedToken)) {
    auditDeny('Invalid or missing bearer token', 401)
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Unauthorized')
    return
  }

  const rawPath = parsedUrl.searchParams.get('path') ?? ''
  const filePath = normalizeLocalImagePath(rawPath)
  if (!filePath) {
    auditDeny('Absolute image path is required', 400, rawPath)
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Absolute image path is required')
    return
  }

  const ext = path.extname(filePath).toLowerCase()
  const mime = IMAGE_MIME_BY_EXT[ext]
  if (!mime) {
    auditDeny('Only image files may be previewed', 403, filePath)
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Only image files may be previewed')
    return
  }

  const sensitiveOpts = harborHome ? { harborHome } : undefined
  if (isSensitiveResourcePath(filePath, sensitiveOpts)) {
    auditDeny('Sensitive file is protected by security policy', 403, filePath)
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Sensitive file is protected by security policy')
    return
  }

  const allowedRoots = await resolveAllowedRoots(getLocalImageRoots)
  if (allowedRoots.length === 0) {
    auditDeny('Image path is outside allowed directories', 403, filePath)
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Image path is outside allowed directories')
    return
  }

  let canonicalFilePath: string
  try {
    canonicalFilePath = await realpath(filePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      let parentCanonical: string | null = null
      try {
        parentCanonical = await realpath(path.dirname(filePath))
      } catch {
        parentCanonical = null
      }
      const lexicalCandidate = parentCanonical
        ? path.join(parentCanonical, path.basename(filePath))
        : path.resolve(filePath)
      const inside = allowedRoots.some((rootDir) => isPathInsideRoot(rootDir, lexicalCandidate))
      if (!inside) {
        auditDeny('Image path is outside allowed directories', 403, filePath)
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
        res.end('Image path is outside allowed directories')
        return
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
      res.end('Image not found')
      return
    }
    auditDeny('Image path resolution failed or outside allowed directories', 403, filePath)
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Image path is outside allowed directories')
    return
  }

  if (!allowedRoots.some((rootDir) => isPathInsideRoot(rootDir, canonicalFilePath))) {
    auditDeny('Canonical image path is outside allowed directories', 403, canonicalFilePath)
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Image path is outside allowed directories')
    return
  }

  if (isSensitiveResourcePath(canonicalFilePath, sensitiveOpts)) {
    auditDeny('Canonical sensitive file is protected by security policy', 403, canonicalFilePath)
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Sensitive file is protected by security policy')
    return
  }

  const canonicalExt = path.extname(canonicalFilePath).toLowerCase()
  const canonicalMime = IMAGE_MIME_BY_EXT[canonicalExt]
  if (!canonicalMime) {
    auditDeny('Canonical target is not an allowed image extension', 403, canonicalFilePath)
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Only image files may be previewed')
    return
  }

  let fileHandle: Awaited<ReturnType<typeof open>>
  try {
    fileHandle = await open(canonicalFilePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Image not found')
    return
  }

  let fileStat: Awaited<ReturnType<typeof fileHandle.stat>>
  try {
    fileStat = await fileHandle.stat()
  } catch {
    await fileHandle.close().catch(() => {})
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Image not found')
    return
  }

  if (!fileStat.isFile()) {
    await fileHandle.close().catch(() => {})
    auditDeny('Not a regular file', 403, canonicalFilePath)
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Not a regular file')
    return
  }

  if (fileStat.size > MAX_LOCAL_IMAGE_BYTES) {
    await fileHandle.close().catch(() => {})
    auditDeny('Image exceeds 25 MiB preview limit', 413, canonicalFilePath)
    res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Image exceeds 25 MiB preview limit')
    return
  }

  const headers: Record<string, string | number> = {
    'Content-Type': canonicalMime,
    'Content-Length': fileStat.size,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=30',
    ...corsHeaders
  }
  if (canonicalExt === '.svg') {
    headers['Content-Security-Policy'] = "default-src 'none'; sandbox"
    headers['Content-Disposition'] = 'attachment'
  }

  res.writeHead(200, headers)
  if (req.method === 'HEAD') {
    await fileHandle.close().catch(() => {})
    res.end()
    return
  }

  const stream = fileHandle.createReadStream({ autoClose: true })
  stream.on('error', () => {
    void fileHandle.close().catch(() => {})
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    }
    res.end()
  })
  res.on('close', () => {
    stream.destroy()
  })
  stream.pipe(res)
}

function loopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '[::1]' || (isIPv4(host) && host.startsWith('127.'))
}

function normalizeListenHost(rawHost?: string): string | null {
  const trimmed = (rawHost ?? '127.0.0.1').trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  if (!unbracketed) return null
  if (unbracketed === 'localhost') return '127.0.0.1'
  if (isIP(unbracketed) !== 0) return unbracketed
  if (
    unbracketed.length <= 253 &&
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(
      unbracketed
    )
  ) {
    return unbracketed
  }
  return null
}

function isValidHostHeader(rawHost: string | undefined, requireLoopback: boolean): boolean {
  if (!rawHost || /\s/.test(rawHost) || rawHost.includes('/')) return false
  try {
    const host = new URL(`http://${rawHost}`)
    if (
      host.pathname !== '/' ||
      host.search ||
      host.hash ||
      host.username ||
      host.password ||
      host.hostname.length === 0
    ) {
      return false
    }
    const normalizedRaw = rawHost.toLowerCase()
    const matchesHost =
      normalizedRaw === host.host ||
      (host.port === '' && normalizedRaw === `${host.hostname}:80`)
    if (!matchesHost) return false
    return requireLoopback ? loopback(host.hostname) : true
  } catch {
    return false
  }
}

function isAllowedOrigin(rawOrigin: string | undefined, allowedOrigins: ReadonlySet<string>): boolean {
  // Native CLI / Electron main / non-browser clients omit Origin.
  if (rawOrigin === undefined) return true
  if (rawOrigin === 'null' || rawOrigin === 'file://') {
    return allowedOrigins.has('file://')
  }
  let parsed: URL
  try {
    parsed = new URL(rawOrigin)
  } catch {
    return false
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || rawOrigin.endsWith('/')) return false

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (parsed.origin !== rawOrigin) return false
    if (loopback(parsed.hostname)) return true
    return allowedOrigins.has(parsed.origin)
  }

  const canonical = `${parsed.protocol}//${parsed.host.toLowerCase()}`
  return canonical === rawOrigin.toLowerCase() && allowedOrigins.has(canonical)
}

function isAllowedRequest(
  req: IncomingMessage,
  requireLoopbackHost: boolean,
  allowedOrigins: ReadonlySet<string>
): boolean {
  return (
    isValidHostHeader(req.headers.host, requireLoopbackHost) &&
    isAllowedOrigin(req.headers.origin, allowedOrigins)
  )
}

export async function startWsTransport(
  options: WsTransportOptions
): Promise<Result<WsTransportServer>> {
  const host = normalizeListenHost(options.host)
  if (!host) {
    return err(createHarborError('INVALID_ARGUMENT', `Invalid WebSocket listen host "${options.host ?? ''}"`))
  }
  const port = options.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return err(createHarborError('INVALID_ARGUMENT', `Invalid WebSocket listen port "${String(options.port)}"`))
  }
  const requireLoopbackHost = loopback(host)
  const parsedOrigins = parseAllowedOrigins(options.allowedOrigins ?? [])
  if (parsedOrigins.invalid.length > 0) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid allowed origin(s): ${parsedOrigins.invalid.join(', ')}`
      )
    )
  }
  const allowedOrigins = new Set(parsedOrigins.origins)

  const httpServer = createServer((req, res) => {
    if (!isAllowedRequest(req, requireLoopbackHost, allowedOrigins)) return void res.writeHead(403).end()
    if (req.url === '/api/local-resource') {
      if (!requireLoopbackHost || !loopback(req.socket.remoteAddress ?? '') || !options.localResourceAction)
        return void res.writeHead(403).end()
      for (const [key, value] of Object.entries(buildCorsHeaders(req, true))) res.setHeader(key, value)
      if (req.method === 'OPTIONS') return void res.writeHead(204).end()
      if (req.method !== 'POST') return void res.writeHead(405).end()
      const auth = req.headers.authorization
      if (!auth?.startsWith('Bearer ') || !verifyBearerToken(auth.slice(7).trim(), options.token))
        return void res.writeHead(401).end()
      const run = options.localResourceAction
      void (async () => {
        const bytes: Buffer[] = []
        let size = 0
        for await (const part of req) {
          size += part.length
          if (size > 32768) return void res.writeHead(413).end()
          bytes.push(part)
        }
        const data = new URLSearchParams(Buffer.concat(bytes).toString())
        const action = data.get('action'), sessionId = data.get('sessionId'), turnId = data.get('turnId'), path = data.get('path')
        if ((action !== 'open' && action !== 'reveal') || !sessionId || !turnId || !path) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: '缺少必要的文件操作参数' }))
          return
        }
        await run({sessionId, turnId, path, parent: data.get('parent') || undefined}, action)
        res.writeHead(204).end()
      })().catch((error: unknown) => {
        const errObj = error as { name?: string; message?: string; code?: string; resourceCode?: string }
        const isNotFound = errObj?.code === 'ENOENT' || errObj?.resourceCode === 'NOT_FOUND'
        const status = isNotFound ? 404 : 403
        const message =
          errObj?.name === 'ResourceError' && errObj.message
            ? errObj.message
            : isNotFound
              ? '原文件不存在，请检查文件是否已被移动或删除'
              : '无法打开原文件，请检查文件是否存在、磁盘挂载和目录授权。'
        if (!res.headersSent) {
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: message, ...(errObj?.resourceCode ? { code: errObj.resourceCode } : {}) }))
        }
      })
      return
    }
    if (req.url?.startsWith('/api/sessions/')) {
      for (const [key, value] of Object.entries(buildCorsHeaders(req, true))) res.setHeader(key, value)
      if (req.method === 'OPTIONS') return void res.writeHead(204).end()
      const auth = req.headers.authorization
      void serveChatAttachment(req, res, options.attachments,
        () => !!auth?.startsWith('Bearer ') && verifyBearerToken(auth.slice(7).trim(), options.token))
        .catch(() => res.headersSent ? res.destroy() : res.writeHead(500).end())
      return
    }
    void handleLocalMediaHttpRequest(
      req,
      res,
      options.token,
      options.getLocalImageRoots,
      options.securityAudit,
      options.harborHome
    )
  })
  const listenRes = await new Promise<Result<AddressInfo>>((resolveListen) => {
    const onError = (cause: Error): void => {
      httpServer.removeListener('listening', onListening)
      resolveListen(
        err(
          createHarborError(
            'UNAVAILABLE',
            `Failed to start WebSocket transport on ${host}:${port}: ${cause.message}`
          )
        )
      )
    }

    const onListening = (): void => {
      httpServer.removeListener('error', onError)
      const addr = httpServer.address()
      if (!addr || typeof addr === 'string') {
        resolveListen(
          err(createHarborError('INTERNAL', 'WebSocket server did not return a TCP address'))
        )
        return
      }
      resolveListen(ok(addr))
    }

    httpServer.once('error', onError)
    httpServer.once('listening', onListening)
    httpServer.listen(port, host)
  })

  if (!listenRes.ok) {
    await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()))
    return listenRes
  }

  // ws forwards HTTP 'error' events. Bind first so a busy port is returned
  // through listenRes instead of becoming an unhandled WebSocketServer error.
  const wss = new WebSocketServer({
    server: httpServer, maxPayload: MAX_FRAME_PAYLOAD_BYTES + 5,
    verifyClient: ({ req }: { req: IncomingMessage }) =>
      isAllowedRequest(req, requireLoopbackHost, allowedOrigins)
  })

  const boundAddr = listenRes.value
  const actualHost = host
  const actualPort = boundAddr.port
  const formattedHost = actualHost.includes(':') ? `[${actualHost}]` : actualHost
  const wsUrl = `ws://${formattedHost}:${actualPort}/ws`

  wss.on('connection', (ws, req) => bindWsConnection(ws, options, undefined,
    requireLoopbackHost && loopback(req.socket.remoteAddress ?? '')))

  return ok({
    host: actualHost,
    port: actualPort,
    wsUrl,
    async close(): Promise<void> {
      for (const client of wss.clients) {
        client.terminate()
      }
      await new Promise<void>((resolveClose) => {
        wss.close(() => resolveClose())
      })
      await new Promise<void>((resolveClose) => {
        httpServer.close(() => resolveClose())
      })
    }
  })
}

// Both listeners share framing, authentication sequencing and dispatcher cleanup.
// Device identity comes only from the HTTPS upgrade and can expire mid-connection.
export function bindWsConnection(
  ws: WebSocket,
  options: WsTransportOptions,
  device?: {
    readonly id: string
    authorized(): boolean
  },
  localAdminSource = false
): void {
  const { token } = options
  const authTimeoutMs = options.authTimeoutMs ?? 10_000
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000
  const maxMissedPongs = options.maxMissedPongs ?? 3

  function active() {
    if (ws.readyState !== WebSocket.OPEN) return false
    if (device && !device.authorized()) return false
    if (ws.bufferedAmount > MAX_FRAME_PAYLOAD_BYTES) {
      ws.terminate()
      return false
    }
    return true
  }

  const decoder = new FrameDecoder()
  let router: ReturnType<typeof createTransportRouter> | undefined
  let missedPongs = 0
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined

  const authTimer = setTimeout(() => {
    if (!router && ws.readyState === WebSocket.OPEN) {
      ws.close(4001, 'authentication timeout')
    }
  }, authTimeoutMs)
  authTimer.unref?.()

  const startHeartbeat = (): void => {
    if (heartbeatTimer || heartbeatIntervalMs <= 0) return
    heartbeatTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (missedPongs >= maxMissedPongs) {
        ws.terminate()
        return
      }
      missedPongs += 1
      try {
        ws.ping()
      } catch {
        ws.terminate()
      }
    }, heartbeatIntervalMs)
    heartbeatTimer.unref?.()
  }

  const cleanupConnection = (): void => {
    clearTimeout(authTimer)
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
    router?.onDisconnect()
  }

  const handleFrame = (frame: WireFrame): void => {
    if (!router) {
      if (frame.kind !== FRAME_KIND.CTRL_RPC_REQ) {
        ws.close(4001, 'authentication required')
        return
      }

      const jsonRes = decodeJsonPayload<unknown>(frame.payload)
      if (!jsonRes.ok) {
        ws.close(4002, 'invalid json')
        return
      }

      const parsedReq = RpcRequestSchema.safeParse(jsonRes.value)
      if (!parsedReq.success) {
        ws.close(4002, 'invalid rpc request')
        return
      }

      const req = parsedReq.data
      if (req.method !== RPC_METHOD.HELLO) {
        void options.securityAudit?.record({
          actionClass: 'informational',
          category: 'auth',
          action: 'ws.hello',
          outcome: 'denied',
          subject: device ? `device:${device.id.slice(0, 12)}` : 'ws:unauthenticated',
          target: 'ws',
          denialReason: 'Must authenticate with hello first',
          meta: { method: req.method }
        })
        sendWsRpcResponse(
          ws,
          {
            id: req.id,
            error: createHarborError('UNAUTHORIZED', 'Must authenticate with hello first')
          },
          4001,
          'hello required'
        )
        return
      }

      const parsedHello = HelloParamsSchema.safeParse(req.params)
      if (!parsedHello.success) {
        void options.securityAudit?.record({
          actionClass: 'informational',
          category: 'auth',
          action: 'ws.hello',
          outcome: 'denied',
          subject: device ? `device:${device.id.slice(0, 12)}` : 'ws:unauthenticated',
          target: 'ws',
          denialReason: 'Invalid hello parameters'
        })
        sendWsRpcResponse(
          ws,
          {
            id: req.id,
            error: createHarborError('INVALID_ARGUMENT', 'Invalid hello parameters')
          },
          4002,
          'invalid hello'
        )
        return
      }

      const localVersion = options.protocolVersion ?? COMPAT_PROTOCOL_VERSION
      const localCapabilities = options.capabilities ?? SERVER_CAPABILITIES
      const compatHello = parseCompatHello(
        {
          compatTag: parsedHello.data.compatTag,
          protocolVersion: parsedHello.data.protocolVersion,
          capabilities: parsedHello.data.capabilities,
          ...(parsedHello.data.buildId ? { buildId: parsedHello.data.buildId } : {})
        },
        { layer: 'rpc', localVersion }
      )
      if (!compatHello.ok) {
        const compatError = {
          ...compatHello.error,
          upgradeTarget: compatHello.error.code === 'LEGACY_PRE_BASELINE' ? 'frontend' as const : compatHello.error.upgradeTarget
        }
        void options.securityAudit?.record({
          actionClass: 'informational',
          category: 'auth',
          action: 'ws.hello',
          outcome: 'denied',
          subject: device ? `device:${device.id.slice(0, 12)}` : `ws:${parsedHello.data.clientKind}`,
          target: 'ws',
          denialReason: compatError.message
        })
        sendWsRpcResponse(
          ws,
          {
            id: req.id,
            error: createHarborError('INVALID_ARGUMENT', compatError.message, { compatError })
          },
          4002,
          compatError.code === 'LEGACY_PRE_BASELINE' ? 'legacy pre-baseline' : 'protocol incompatible'
        )
        return
      }

      const localBuildId = normalizeBuildId(options.buildId)
      const negotiated = negotiateProtocol({
        layer: 'rpc',
        localVersion,
        remoteVersion: compatHello.value.protocolVersion,
        localCapabilities,
        remoteCapabilities: compatHello.value.capabilities,
        localBuildId,
        remoteBuildId: compatHello.value.buildId,
        sameOriginDeployment: options.sameOriginDeployment,
        securityFloor: options.securityFloor
      })
      if (!negotiated.ok) {
        sendWsRpcResponse(
          ws,
          {
            id: req.id,
            error: createHarborError('INVALID_ARGUMENT', negotiated.error.message, {
              compatError: negotiated.error
            })
          },
          4002,
          'protocol incompatible'
        )
        return
      }

      const compatSteps = options.compatSteps ?? COMPAT_STEPS
      if (localVersion > negotiated.value.wireVersion) {
        const chainCheck = checkCompatChainRange(negotiated.value.wireVersion, localVersion, compatSteps)
        if (!chainCheck.ok) {
          const compatError = createProtocolCompatError({
            code: 'COMPAT_STEP_MISSING',
            layer: 'rpc',
            localVersion,
            remoteVersion: compatHello.value.protocolVersion,
            upgradeTarget: 'local',
            message: chainCheck.message,
            reason: `missing=${chainCheck.missingFrom}->${chainCheck.missingTo}`
          })
          sendWsRpcResponse(
            ws,
            {
              id: req.id,
              error: createHarborError('INVALID_ARGUMENT', compatError.message, { compatError })
            },
            4002,
            'compat step missing'
          )
          return
        }
      }

      if (!parsedHello.data.token || !verifyBearerToken(token, parsedHello.data.token)) {
        void options.securityAudit?.record({
          actionClass: 'informational',
          category: 'auth',
          action: 'ws.hello',
          outcome: 'denied',
          subject: device ? `device:${device.id.slice(0, 12)}` : `ws:${parsedHello.data.clientKind}`,
          target: 'ws',
          denialReason: 'Invalid bearer token'
        })
        sendWsRpcResponse(
          ws,
          {
            id: req.id,
            error: createHarborError('UNAUTHORIZED', 'Invalid bearer token')
          },
          4001,
          'unauthorized'
        )
        return
      }

      clearTimeout(authTimer)

      const baseSender = frameSender(active, bytes => ws.send(bytes))
      const conn: WsTransportConnection = {
        id: `ws_${randomUUID()}`,
        transport: 'ws',
        localAdminSource: localAdminSource && !device && !parsedHello.data.managedAgent && !parsedHello.data.managedSessionId,
        clientKind: device ? 'remote' : parsedHello.data.clientKind,
        deviceId: device?.id,
        ...(device
          ? {
              get trusted() {
                return ws.readyState === WebSocket.OPEN && device.authorized()
              },
              recheckAuthorization() {
                if (ws.readyState !== WebSocket.OPEN) {
                  return createHarborError('UNAUTHORIZED', 'Device connection closed')
                }
                if (!device.authorized()) {
                  ws.close(4003, 'Device authorization expired or revoked')
                  return createHarborError('UNAUTHORIZED', 'Device authorization expired or revoked')
                }
                return undefined
              }
            }
          : {}),
        capabilities: negotiated.value.effectiveCapabilities,
        ...baseSender,
        sendEvent(event) {
          const outgoing =
            localVersion > negotiated.value.wireVersion
              ? runCompatDown<typeof event>(event, localVersion, negotiated.value.wireVersion, compatSteps)
              : event
          return baseSender.sendEvent(outgoing)
        },
        close(reason?: string): void {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, reason ?? 'closing')
          }
        }
      }

      void options.securityAudit?.record({
        actionClass: 'informational',
        category: 'auth',
        action: 'ws.hello',
        outcome: 'allowed',
        subject: device ? `device:${device.id.slice(0, 12)}` : `ws:${parsedHello.data.clientKind}`,
        target: 'ws',
        meta: {
          connectionId: conn.id,
          clientKind: conn.clientKind
        }
      })

      router = createTransportRouter(
        conn,
        {
          ...options,
          getHelloMetadata: () => ({
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: localVersion,
            wireVersion: negotiated.value.wireVersion,
            capabilities: negotiated.value.effectiveCapabilities,
            maxFrameBytes: MAX_FRAME_PAYLOAD_BYTES,
            ...(localBuildId ? { buildId: localBuildId } : {}),
            ...(negotiated.value.buildIdMismatch ? { buildIdMismatch: true } : {}),
            compatSteps
          })
        },
        (response, observer) =>
          sendWsRpcResponse(ws, response, undefined, undefined, observer, active)
      )
      router.onConnect(req.id)
      startHeartbeat()
      return
    }

    router.onFrame(frame)
  }

  ws.on('pong', () => {
    missedPongs = 0
  })

  ws.on('message', (data: RawData) => {
    missedPongs = 0
    const bytes = rawDataToUint8Array(data)
    const decoded = decoder.push(bytes)
    if (!decoded.ok) {
      ws.close(1002, 'invalid frame')
      return
    }
    for (const frame of decoded.value) {
      if (!active()) break
      handleFrame(frame)
    }
  })

  ws.on('error', cleanupConnection)
  ws.on('close', cleanupConnection)
}
