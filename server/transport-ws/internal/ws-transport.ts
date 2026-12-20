import { serveChatAttachment } from './chat-attachments.js'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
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
  readonly host?: string
  readonly port?: number
  readonly allowedOrigins?: readonly string[]
  readonly token: string
  readonly handler: WsTransportHandler
  readonly getServerInfo?: () => Readonly<Record<string, unknown>>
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
  if (trimmed.length === 0) return null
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
  expectedToken: string
): Promise<void> {
  const corsHeaders = buildCorsHeaders(req)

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

  const authHeader = req.headers.authorization
  const headerToken =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : ''
  const queryToken = parsedUrl.searchParams.get('token') ?? ''
  const providedToken = headerToken || queryToken
  if (!verifyBearerToken(providedToken, expectedToken)) {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Unauthorized')
    return
  }

  const rawPath = parsedUrl.searchParams.get('path') ?? ''
  const filePath = normalizeLocalImagePath(rawPath)
  if (!filePath) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Absolute image path is required')
    return
  }

  const ext = path.extname(filePath).toLowerCase()
  const mime = IMAGE_MIME_BY_EXT[ext]
  if (!mime) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Only image files may be previewed')
    return
  }

  let fileStat: Awaited<ReturnType<typeof stat>>
  try {
    fileStat = await stat(filePath)
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Image not found')
    return
  }

  if (!fileStat.isFile()) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Not a regular file')
    return
  }

  if (fileStat.size > MAX_LOCAL_IMAGE_BYTES) {
    res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    res.end('Image exceeds 25 MiB preview limit')
    return
  }

  const headers: Record<string, string | number> = {
    'Content-Type': mime,
    'Content-Length': fileStat.size,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=30',
    ...corsHeaders
  }
  if (ext === '.svg') {
    headers['Content-Security-Policy'] = "default-src 'none'; sandbox"
  }

  res.writeHead(200, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }

  const stream = createReadStream(filePath)
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders })
    }
    res.end()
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
    if (req.url?.startsWith('/api/sessions/')) {
      for (const [key, value] of Object.entries(buildCorsHeaders(req, true))) res.setHeader(key, value)
      if (req.method === 'OPTIONS') return void res.writeHead(204).end()
      const auth = req.headers.authorization
      void serveChatAttachment(req, res, options.attachments,
        () => !!auth?.startsWith('Bearer ') && verifyBearerToken(auth.slice(7).trim(), options.token))
        .catch(() => res.headersSent ? res.destroy() : res.writeHead(500).end())
      return
    }
    void handleLocalMediaHttpRequest(req, res, options.token)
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

  wss.on('connection', ws => bindWsConnection(ws, options))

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
  device?: { readonly id: string; readonly multiHost?: boolean; authorized(): boolean }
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

      if (!verifyBearerToken(token, parsedHello.data.token)) {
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
        clientKind: device ? 'remote' : parsedHello.data.clientKind,
        deviceId: device?.id,
        multiHost: device?.multiHost,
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
