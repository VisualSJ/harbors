import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { WebSocketServer, WebSocket } from 'ws'
import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  HUB_CAPABILITIES,
  MAX_HUB_FRAME_BYTES,
  randomHex,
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
import { createHubWebHost } from '../../web-host/index.js'

export interface HubServerOptions {
  readonly host?: string
  readonly port?: number
  readonly secret?: string
  readonly publicMode?: boolean
  readonly trustProxy?: boolean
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

function isLoopbackAddress(addr: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function remoteIp(req: IncomingMessage, trustProxy: boolean): string {
  const socketIp = req.socket.remoteAddress ?? 'unknown'
  if (trustProxy || isLoopbackAddress(socketIp)) {
    const cf = req.headers['cf-connecting-ip']
    if (typeof cf === 'string' && cf.trim().length > 0) return cf.trim()
    const real = req.headers['x-real-ip']
    if (typeof real === 'string' && real.trim().length > 0) return real.trim()
    const xff = req.headers['x-forwarded-for']
    if (typeof xff === 'string' && xff.trim().length > 0) {
      const first = xff.split(',')[0]?.trim()
      if (first) return first
    }
  }
  return socketIp
}

export async function createHubServer(options: HubServerOptions): Promise<HubServerHandle> {
  const hasSecret = Boolean(options.secret && options.secret.trim().length > 0)
  const isPublic = Boolean(options.publicMode)

  if (isPublic === hasSecret) {
    throw new Error(
      'Must specify exactly one of publicMode (--public) or secret (--secret / --secret-file)'
    )
  }
  if (!isPublic && options.secret!.trim().length < 8) {
    throw new Error('Hub secret must be at least 8 characters')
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

  const limiter = createIpRateLimiter({
    maxConcurrentPerIp: isPublic ? 32 : 128,
    ...options.rateLimit
  })
  const router = createHubRouter({
    publicMode: isPublic,
    maxChannelsPerNode: options.maxChannelsPerNode ?? (isPublic ? 16 : 256)
  })
  const hubProtocolVersion = options.protocolVersion ?? COMPAT_PROTOCOL_VERSION
  const hubMaxFrameBytes = Math.min(options.maxFrameBytes ?? MAX_HUB_FRAME_BYTES, MAX_HUB_FRAME_BYTES)
  const hubCapabilities = options.capabilities ?? HUB_CAPABILITIES
  const webHost = createHubWebHost(options.staticDir, {
    ...(options.buildId ? { buildId: options.buildId } : {}),
    protocolVersion: hubProtocolVersion,
    maxFrameBytes: hubMaxFrameBytes,
    capabilities: hubCapabilities
  })

  const server: HttpServer | HttpsServer = options.tls
    ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, (req, res) =>
        webHost.handleRequest(req, res)
      )
    : createHttpServer((req, res) => webHost.handleRequest(req, res))

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_HUB_FRAME_BYTES
  })

  const sweepTimer = setInterval(() => limiter.sweep(), 30_000)
  sweepTimer.unref()

  function deliver(ws: WebSocket, message: HubServerMessage): void {
    const write = () => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (ws.bufferedAmount > MAX_HUB_FRAME_BYTES * 2) {
        ws.close(1009, 'Backpressure limit exceeded')
        return
      }
      ws.send(JSON.stringify(message))
    }
    if (delayMs > 0) {
      const t = setTimeout(write, delayMs)
      t.unref()
    } else {
      write()
    }
  }

  server.on('upgrade', (req, socket, head) => {
    const pathname = (req.url ?? '/').split('?')[0]
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const ip = remoteIp(req, Boolean(options.trustProxy))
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
        send: (msg) => deliver(ws, msg),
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
          peer.close(4001, 'Authentication timeout')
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

      ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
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

        const parsed = parseAndCheckFrameSize(buffer)
        if (!parsed.ok) {
          if (!authenticated) limiter.recordAuthFailure(ip)
          peer.close(parsed.error.code === 'BACKPRESSURE' ? 1009 : 4002, parsed.error.message)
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

          const admission = verifyHubAdmission(admissionPolicy, challenge.nonce, msg)
          if (!admission.ok) {
            limiter.recordAuthFailure(ip)
            peer.close(4001, 'Unauthorized')
            return
          }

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
              ...(options.buildId ? { buildId: options.buildId } : {}),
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
          if (outcome !== 'admitted') {
            limiter.recordAuthFailure(ip)
            peer.close(4001, 'Unauthorized')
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
            ...(options.buildId ? { buildId: options.buildId } : {}),
            capabilities: [...hubCapabilities],
            effectiveCapabilities: [...negotiated.value.effectiveCapabilities]
          })
          startHeartbeat()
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
            peer.close(4002, 'Duplicate authentication frame')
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

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(bindPort, bindHost, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Failed to resolve Hub bound address')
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
    port: address.port,
    publicMode: isPublic,
    httpUrl: `${httpScheme}://${displayHost}:${address.port}`,
    wsUrl: `${wsScheme}://${displayHost}:${address.port}/ws`,
    async close(closeCode = 1001): Promise<void> {
      if (closed) return
      closed = true
      clearInterval(sweepTimer)
      router.closeAll(closeCode, closeCode === 4004 ? 'Host disabled access' : 'Hub shutting down')
      for (const client of wss.clients) {
        try {
          if ((closeCode === 4004 || closeCode === 1008) && client.readyState === WebSocket.OPEN) {
            client.close(closeCode, closeCode === 4004 ? 'Host disabled access' : 'Quota exceeded')
          } else {
            client.terminate()
          }
        } catch {
          client.terminate()
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => {
          server.close(() => resolve())
          server.closeAllConnections?.()
        })
      })
    }
  }
}
