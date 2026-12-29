import { readFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { join, resolve } from 'node:path'
import { WebSocketServer, WebSocket } from 'ws'
import {
  BINARY_RELAY,
  decodeBinaryRelay,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION, GATEWAY_WIRE_VERSION,
  extractWorkbenchHtmlBuildId,
  HUB_CAPABILITIES, DIRECT_FULL, OFFICIAL_HUB_NAME,
  HUB_CLOSE_REASON_INVITE_EXPIRED,
  HUB_SECRET_MIN_LENGTH,
  MAX_HUB_FRAME_BYTES,
  normalizeAllowedOrigin,
  relayHostNodeId,
  randomHex,
  WS_CLOSE_CODES,
  type CompatSecurityFloor,
  type HubServerMessage
} from '@harbor/contracts'
import {
  createConnectionTrafficMeter,
  createIpRateLimiter,
  issueHubChallenge,
  negotiateHubAdmission,
  parseAndCheckFrameSize,
  verifyHubAdmission,
  type HubAdmissionPolicy,
  type IpRateLimitOptions,
  type TrafficQuotaOptions
} from '../../auth-gate/index.js'
import { createHubRouter, type HubSocketPeer } from '../../router/index.js'
import { createRelayBudget, type RelayLimits } from './relay-budget.js'
import { createHubWebHost } from '../../web-host/index.js'

export interface HubServerOptions {
  readonly host?: string
  readonly additionalHosts?: readonly string[]
  readonly port?: number
  readonly secret?: string
  readonly hostDomain?: string
  readonly publicMode?: boolean
  readonly trustProxy?: boolean
  readonly trustedProxyHops?: number
  readonly allowedOrigins?: readonly string[]
  readonly staticDir?: string | null
  readonly buildId?: string
  readonly protocolVersion?: number
  readonly maxFrameBytes?: number
  readonly capabilities?: readonly string[]
  readonly securityFloor?: CompatSecurityFloor
  readonly tls?: {
    readonly cert: string | Buffer
    readonly key: string | Buffer
  }
  readonly rateLimit?: IpRateLimitOptions
  readonly maxChannelsPerNode?: number
  readonly trafficQuota?: TrafficQuotaOptions
  readonly relayLimits?: RelayLimits
  readonly reportRelayUsage?: (line: string) => void
  readonly authTimeoutMs?: number
  readonly artificialLatencyMs?: number
  readonly heartbeatIntervalMs?: number
  readonly maxMissedPongs?: number
}

export interface HubServerHandle {
  readonly host: string
  readonly port: number
  readonly publicMode: boolean
  readonly httpUrl: string
  readonly wsUrl: string
  close(closeCode?: number): Promise<void>
}

function remoteIp(req: IncomingMessage, trustProxy: boolean, trustedProxyHops = 1): string {
  const socketIp = req.socket.remoteAddress ?? 'unknown'
  if (!trustProxy) return socketIp
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim().length > 0) {
    const hops = xff
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (hops.length > 0) {
      // Always index from the RIGHT side (proxy-appended hops), NEVER client-controlled index 0.
      const idx = Math.max(0, hops.length - Math.max(1, trustedProxyHops))
      return hops[idx]!
    }
  }
  const real = req.headers['x-real-ip']
  if (typeof real === 'string' && real.trim().length > 0) return real.trim()
  return socketIp
}

function isAllowedUpgradeOrigin(
  req: IncomingMessage,
  allowedOrigins: ReadonlySet<string>
): boolean {
  const originHeader = req.headers.origin
  // Allow native daemon / CLI clients that send no Origin header.
  if (originHeader === undefined) return true
  if (typeof originHeader !== 'string' || !originHeader.trim() || originHeader === 'null') {
    return false
  }
  const normalized = normalizeAllowedOrigin(originHeader)
  if (!normalized) return false
  if (allowedOrigins.has(normalized)) return true
  const reqHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
  if (!reqHost) return false
  try {
    const parsedOrigin = new URL(normalized)
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return false
    return parsedOrigin.host.toLowerCase() === reqHost
  } catch {
    return false
  }
}

export async function createHubServer(options: HubServerOptions): Promise<HubServerHandle> {
  const hasSecret = Boolean(options.secret && options.secret.trim().length > 0)
  const isPublic = Boolean(options.publicMode)
  const domain = options.hostDomain?.toLowerCase()
  if (domain !== undefined && (!isPublic || domain.length > 200 || !domain.includes('.') ||
      domain.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) {
    throw Error('--host-domain requires --public and a DNS domain without scheme or port')
  }

  if (isPublic === hasSecret) {
    throw new Error(
      'Must specify exactly one of publicMode (--public) or secret (--secret / --secret-file)'
    )
  }
  if (!isPublic && options.secret!.trim().length < HUB_SECRET_MIN_LENGTH) {
    throw new Error(`Hub secret must be at least ${HUB_SECRET_MIN_LENGTH} characters`)
  }

  const allowedOrigins = new Set<string>()
  for (const rawOrigin of options.allowedOrigins ?? []) {
    const normalized = normalizeAllowedOrigin(rawOrigin)
    if (normalized) allowedOrigins.add(normalized)
  }

  const admissionPolicy: HubAdmissionPolicy = isPublic
    ? { mode: 'public' }
    : { mode: 'secret', secret: options.secret!.trim() }

  const bindHost = options.host ?? '0.0.0.0'
  const bindPort = options.port ?? 8787
  const authTimeoutMs = options.authTimeoutMs ?? 10_000
  const delayMs = options.artificialLatencyMs ?? 0
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000
  const maxMissedPongs = options.maxMissedPongs ?? 3

  const budget = options.relayLimits || options.reportRelayUsage
    ? createRelayBudget(options.relayLimits ?? {}, options.reportRelayUsage ?? (() => {}))
    : undefined
  const limiter = createIpRateLimiter({
    maxConcurrentPerIp: isPublic ? 32 : 128,
    ...options.rateLimit
  })
  const router = createHubRouter({
    publicMode: isPublic,
    maxChannelsPerNode: options.maxChannelsPerNode ?? (isPublic ? 16 : 256)
  })
  const hubProtocolVersion = options.protocolVersion ??
    (domain === OFFICIAL_HUB_NAME ? GATEWAY_WIRE_VERSION : COMPAT_PROTOCOL_VERSION)
  const hubMaxFrameBytes = Math.min(options.maxFrameBytes ?? MAX_HUB_FRAME_BYTES, MAX_HUB_FRAME_BYTES)
  const hubCapabilities = options.capabilities ?? (
    isPublic && domain === OFFICIAL_HUB_NAME && process.env.HARBOR_DIRECT_STUN === '1'
      ? [...HUB_CAPABILITIES, DIRECT_FULL] : HUB_CAPABILITIES
  )
  const webHost = createHubWebHost(options.staticDir, {
    hostDomain: domain,
    ...(options.buildId ? { buildId: options.buildId } : {}),
    protocolVersion: hubProtocolVersion,
    maxFrameBytes: hubMaxFrameBytes,
    capabilities: hubCapabilities,
    tls: Boolean(options.tls),
    trustProxy: Boolean(options.trustProxy)
  })
  const resolveHubWelcomeBuildId = (): string | undefined => {
    if (options.buildId) return options.buildId
    if (!options.staticDir) return undefined
    try {
      const html = readFileSync(join(resolve(options.staticDir), 'index.html'), 'utf8')
      return extractWorkbenchHtmlBuildId(html)
    } catch {
      return undefined
    }
  }

  const makeListener = (): HttpServer | HttpsServer => options.tls
    ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, (req, res) =>
        webHost.handleRequest(req, res)
      )
    : createHttpServer((req, res) => webHost.handleRequest(req, res))

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_HUB_FRAME_BYTES
  })

  const sweepTimer = setInterval(() => {
    limiter.sweep()
    budget?.summary()
  }, 30_000)
  sweepTimer.unref()

  function deliver(ws: WebSocket, message: HubServerMessage, encoded?: string | Uint8Array): void {
    const write = () => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (ws.bufferedAmount > MAX_HUB_FRAME_BYTES * 2) {
        ws.close(1009, 'Backpressure limit exceeded')
        return
      }
      ws.send(encoded ?? JSON.stringify(message))
    }
    if (delayMs > 0) {
      const t = setTimeout(write, delayMs)
      t.unref()
    } else {
      write()
    }
  }

  // Separate OS listeners share one router, rate limiter and WebSocket identity.
  const hosts = [bindHost, ...(options.additionalHosts ?? [])]
  const listeners = hosts.map(makeListener)
  let ready = false
  for (const server of listeners) server.on('upgrade', (req, socket, head) => {
    if (!ready) return socket.destroy()
    const pathname = (req.url ?? '/').split('?')[0]
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const host = req.headers.host?.toLowerCase().replace(/:443$/, '') ?? ''
    const target = domain && relayHostNodeId(host, domain)
    const allowed = domain
      ? req.url === '/ws' && (host === domain ? req.headers.origin === undefined :
          Boolean(target) && req.headers.origin === `https://${host}`)
      : isAllowedUpgradeOrigin(req, allowedOrigins)
    if (!allowed) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const ip = remoteIp(req, Boolean(options.trustProxy), options.trustedProxyHops)
    if (!limiter.allowConnection(ip) || !limiter.acquireActive(ip)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const connectionId = `hc_${randomHex(12)}`
      const challenge = issueHubChallenge(Date.now(), {
        protocolVersion: hubProtocolVersion,
        maxFrameBytes: hubMaxFrameBytes,
        capabilities: hubCapabilities
      })
      const trafficMeter = createConnectionTrafficMeter({
        maxBytesPerSec: isPublic ? 4 * 1024 * 1024 : 32 * 1024 * 1024,
        maxFramesPerSec: isPublic ? 200 : 2000,
        ...options.trafficQuota
      })
      let authenticated = false
      let capabilities: readonly string[] = []
      let releasedIp = false
      let missedPongs = 0
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined

      const stopHeartbeat = () => {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer)
          heartbeatTimer = undefined
        }
      }

      const startHeartbeat = () => {
        if (heartbeatTimer || heartbeatIntervalMs <= 0) return
        heartbeatTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) {
            stopHeartbeat()
            return
          }
          if (missedPongs >= maxMissedPongs) {
            stopHeartbeat()
            ws.terminate()
            return
          }
          missedPongs += 1
          try {
            ws.ping()
          } catch {
            stopHeartbeat()
            ws.terminate()
          }
        }, heartbeatIntervalMs)
        heartbeatTimer.unref()
      }

      const releaseOnce = () => {
        if (releasedIp) return
        releasedIp = true
        limiter.releaseActive(ip)
      }

      const peer: HubSocketPeer = {
        connectionId,
        reserveRelay: budget ? (nodeId, bytes) => budget.reserve(ip, nodeId, bytes) : undefined,
        send: (msg, encoded) => deliver(ws, msg, encoded),
        close: (code = 1000, reason = '') => {
          try {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              ws.close(code, reason)
            }
          } catch {
            ws.terminate()
          }
        }
      }

      const authDeadline = setTimeout(() => {
        if (!authenticated) {
          limiter.recordAuthFailure(ip)
          peer.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Authentication timeout')
        }
      }, authTimeoutMs)
      authDeadline.unref()

      ws.on('pong', () => {
        missedPongs = 0
      })

      ws.on('error', (errObj: Error & { code?: string }) => {
        clearTimeout(authDeadline)
        stopHeartbeat()
        releaseOnce()
        router.unregister(connectionId)
        if (errObj?.code !== 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
          ws.terminate()
        }
      })

      ws.on('close', () => {
        clearTimeout(authDeadline)
        stopHeartbeat()
        releaseOnce()
        router.unregister(connectionId)
      })

      ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[], isBinary) => {
        if (ws.readyState !== WebSocket.OPEN) return
        missedPongs = 0
        const buffer = Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.isBuffer(raw)
            ? raw
            : Buffer.from(raw)

        if (!trafficMeter.consume(buffer.byteLength)) {
          peer.close(1008, 'Traffic rate quota exceeded')
          return
        }

        if (isBinary) {
          if (!authenticated || !capabilities.includes(BINARY_RELAY)) {
            peer.close(4002, 'Binary relay not negotiated')
            return
          }
          try {
            const msg = decodeBinaryRelay(buffer, false, hubMaxFrameBytes)
            router.relay(connectionId, msg.toId, msg.channelId, msg.payload, buffer.length)
          } catch {
            peer.close(4002, 'Malformed binary relay')
          }
          return
        }
        const parsed = parseAndCheckFrameSize(buffer)
        if (!parsed.ok) {
          if (!authenticated) limiter.recordAuthFailure(ip)
          peer.close(parsed.error.code === 'BACKPRESSURE' ? 1009 : WS_CLOSE_CODES.PROTOCOL_ERROR, parsed.error.message)
          return
        }

        const msg = parsed.value

        if (!authenticated) {
          clearTimeout(authDeadline)
          const negotiated = negotiateHubAdmission(msg, {
            protocolVersion: hubProtocolVersion,
            maxFrameBytes: hubMaxFrameBytes,
            capabilities: hubCapabilities,
            securityFloor: options.securityFloor
          })
          if (!negotiated.ok) {
            limiter.recordAuthFailure(ip)
            peer.send({
              type: 'hub.error',
              code: negotiated.error.code,
              message: negotiated.error.message,
              compatError: negotiated.error
            })
            const shortReason =
              negotiated.error.code === 'LEGACY_PRE_BASELINE'
                ? 'legacy pre-baseline'
                : 'protocol incompatible'
            peer.close(4002, shortReason)
            return
          }

          if (domain && (target
            ? msg.type !== 'hub.auth_client' || msg.targetNodeId !== target
            : msg.type !== 'hub.auth')) {
            limiter.recordAuthFailure(ip)
            peer.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Relay origin mismatch')
            return
          }
          const admission = verifyHubAdmission(admissionPolicy, challenge.nonce, msg)
          if (!admission.ok) {
            limiter.recordAuthFailure(ip)
            peer.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Unauthorized')
            return
          }

          capabilities = negotiated.value.effectiveCapabilities
          const welcomeBuildId = resolveHubWelcomeBuildId()
          if (admission.value.role === 'node') {
            authenticated = true
            peer.send({
              type: 'hub.welcome',
              connectionId,
              actorId: admission.value.nodeId,
              role: 'node',
              serverTimeMs: Date.now(),
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: hubProtocolVersion,
              wireVersion: negotiated.value.wireVersion,
              maxFrameBytes: negotiated.value.maxFrameBytes,
              ...(welcomeBuildId ? { buildId: welcomeBuildId } : {}),
              capabilities: [...hubCapabilities],
              effectiveCapabilities: [...negotiated.value.effectiveCapabilities]
            })
            router.registerNode({
              peer,
              nodeId: admission.value.nodeId,
              publicKey: admission.value.publicKey,
              name: admission.value.name,
              visibility: admission.value.visibility,
              allowedClients: admission.value.allowedClients,
              activeInvites: admission.value.activeInvites,
              negotiation: negotiated.value
            })
            startHeartbeat()
            return
          }

          const outcome = router.registerClient({
            peer,
            clientId: admission.value.clientId,
            publicKey: admission.value.publicKey,
            targetNodeId: admission.value.targetNodeId,
            inviteId: admission.value.inviteId,
            hasValidHubSecret: admission.value.hasValidHubSecret,
            negotiation: negotiated.value
          })
          if (outcome === 'quota_exceeded') {
            peer.close(1008, 'Target node concurrent channel quota exceeded')
            return
          }
          if (outcome === 'invite_expired') {
            limiter.recordAuthFailure(ip)
            peer.close(WS_CLOSE_CODES.UNAUTHORIZED, HUB_CLOSE_REASON_INVITE_EXPIRED)
            return
          }
          if (outcome !== 'admitted') {
            limiter.recordAuthFailure(ip)
            peer.close(WS_CLOSE_CODES.UNAUTHORIZED, 'Unauthorized')
            return
          }
          authenticated = true
          peer.send({
            type: 'hub.welcome',
            connectionId,
            actorId: admission.value.clientId,
            role: 'client',
            serverTimeMs: Date.now(),
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: hubProtocolVersion,
            wireVersion: negotiated.value.wireVersion,
            maxFrameBytes: negotiated.value.maxFrameBytes,
            ...(welcomeBuildId ? { buildId: welcomeBuildId } : {}),
            capabilities: [...hubCapabilities],
            effectiveCapabilities: [...negotiated.value.effectiveCapabilities]
          })
          startHeartbeat()
          return
        }

        if ((msg.type === 'hub.sync_policy' && !capabilities.includes('policy-sync')) ||
            (msg.type === 'hub.query_directory' && !capabilities.includes('directory-query'))) {
          peer.send({ type: 'hub.error', code: 'CAPABILITY_PATH_UNSUPPORTED', message: 'Hub capability not negotiated' })
          return
        }
        switch (msg.type) {
          case 'hub.ping':
            peer.send({
              type: 'hub.pong',
              ts: msg.ts,
              serverTimeMs: Date.now()
            })
            return
          case 'hub.sync_policy':
            router.syncNodePolicy(connectionId, msg)
            return
          case 'hub.query_directory':
            peer.send({
              type: 'hub.directory',
              nodes: router.queryDirectory(connectionId, msg.targetNodeIds)
            })
            return
          case 'hub.relay':
            router.relay(connectionId, msg.toId, msg.channelId, msg.payload, buffer.byteLength)
            return
          case 'hub.auth':
          case 'hub.auth_client':
            peer.close(WS_CLOSE_CODES.PROTOCOL_ERROR, 'Duplicate authentication frame')
            return
        }
      })

      peer.send({
        type: 'hub.challenge',
        nonce: challenge.nonce,
        serverTimeMs: challenge.serverTimeMs,
        compatTag: challenge.compatTag,
        protocolVersion: challenge.protocolVersion,
        maxFrameBytes: challenge.maxFrameBytes,
        capabilities: [...challenge.capabilities]
      })
    })
  })

  const closeListeners = () => Promise.all(listeners.map(listener => new Promise<void>(resolve => {
    listener.close(() => resolve())
    listener.closeAllConnections()
  })))
  let port = bindPort
  try {
    for (const [index, listener] of listeners.entries()) {
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject)
        listener.listen(port, hosts[index], () => {
          listener.off('error', reject)
          resolve()
        })
      })
      const address = listener.address()
      if (!address || typeof address === 'string') throw new Error('Failed to resolve Hub bound address')
      port = address.port
    }
    ready = true
  } catch (error) {
    clearInterval(sweepTimer)
    wss.close()
    await closeListeners()
    throw error
  }

  const displayHost =
    bindHost === '0.0.0.0'
      ? '127.0.0.1'
      : bindHost === '::'
        ? '[::1]'
        : bindHost.includes(':') && !bindHost.startsWith('[')
          ? `[${bindHost}]`
          : bindHost
  const httpScheme = options.tls ? 'https' : 'http'
  const wsScheme = options.tls ? 'wss' : 'ws'

  let closed = false

  return {
    host: bindHost,
    port,
    publicMode: isPublic,
    httpUrl: `${httpScheme}://${displayHost}:${port}`,
    wsUrl: `${wsScheme}://${displayHost}:${port}/ws`,
    async close(closeCode = 1001): Promise<void> {
      if (closed) return
      closed = true
      ready = false
      clearInterval(sweepTimer)
      budget?.summary()
      router.closeAll(closeCode, closeCode === WS_CLOSE_CODES.LAN_STOPPED ? 'Host disabled access' : 'Hub shutting down')
      for (const client of wss.clients) {
        try {
          if ((closeCode === WS_CLOSE_CODES.LAN_STOPPED || closeCode === 1008) && client.readyState === WebSocket.OPEN) {
            client.close(closeCode, closeCode === WS_CLOSE_CODES.LAN_STOPPED ? 'Host disabled access' : 'Quota exceeded')
          } else {
            client.terminate()
          }
        } catch {
          client.terminate()
        }
      }
      await Promise.all([closeListeners(), new Promise<void>(resolve => wss.close(() => resolve()))])
    }
  }
}
