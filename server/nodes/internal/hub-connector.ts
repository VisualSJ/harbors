import { performance } from 'node:perf_hooks'
import { WebSocket } from 'ws'
import {
  BINARY_RELAY,
  decodeBinaryRelay,
  encodeBinaryRelay,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION, GATEWAY_WIRE_VERSION,
  computeHubAuthHmac,
  DIRECT_FULL, OFFICIAL_HUB_URL, OFFICIAL_HUB_ID, HUB_CAPABILITIES, matchesHubWelcome, createProtocolCompatError,
  MAX_HUB_FRAME_BYTES,
  negotiateProtocol,
  parseCompatHello,
  signHubChallenge,
  WS_CLOSE_CODES,
  type CompatSecurityFloor,
  type HubClientMessage,
  type HubDirectoryEntry,
  type HubEnvelopePayload,
  type HubLinkState,
  type HubServerMessage,
  type HubVisibility,
  type ProtocolCompatError
} from '@harbor/contracts'
import type { NodeIdentity } from './identity.js'

const BACKOFF_STEPS_MS = [1000, 2000, 5000, 30000] as const
const PING_INTERVAL_MS = 10_000
const DEFAULT_MAX_MISSED_PONGS = 3

export interface HubNodePolicySnapshot {
  readonly name?: string
  readonly visibility: HubVisibility
  readonly allowedClients: readonly string[]
  readonly activeInvites: readonly string[]
}

export interface HubConnectorCallbacks {
  onStatusChange(hubId: string, online: boolean, lastError?: string, linkState?: HubLinkState): void
  onRttUpdate(hubId: string, rttMs: number): void
  onDirectory(hubId: string, nodes: readonly HubDirectoryEntry[]): void
  onRelay(hubId: string, fromId: string, channelId: string, payload: HubEnvelopePayload): void
  onPeerOffline(hubId: string, targetId: string, channelId?: string): void
}

export interface HubConnectorNegotiation {
  readonly wireVersion: number
  readonly effectiveCapabilities: readonly string[]
  readonly maxFrameBytes: number
}

export interface HubConnectorOptions {
  readonly hubId: string
  readonly name: string
  readonly url: string
  readonly secret?: string
  readonly isLan: boolean
  readonly tlsCa?: string | Buffer
  readonly identity: NodeIdentity
  readonly getPolicy: () => HubNodePolicySnapshot
  readonly callbacks: HubConnectorCallbacks
  readonly pingIntervalMs?: number
  readonly maxMissedPongs?: number
  readonly protocolVersion?: number
  readonly maxFrameBytes?: number
  readonly capabilities?: readonly string[]
  readonly securityFloor?: CompatSecurityFloor
}

export interface HubConnectorHandle {
  readonly hubId: string
  readonly name: string
  readonly url: string
  readonly isLan: boolean
  isOnline(): boolean
  getLinkState(): HubLinkState
  getRttMs(): number | undefined
  getLastError(): string | undefined
  getLastCompatError(): ProtocolCompatError | undefined
  getNegotiation(): HubConnectorNegotiation | undefined
  waitUntilConnected(timeoutMs?: number): Promise<boolean>
  syncPolicy(): void
  queryDirectory(targetNodeIds?: readonly string[]): void
  sendRelay(toId: string, channelId: string, payload: HubEnvelopePayload): boolean
  measureRttNow(): void
  close(): void
}

function validateHubWsUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      return 'Invalid Hub URL protocol: must be ws:// or wss://'
    }
    if (!parsed.host) {
      return 'Invalid Hub URL: missing host'
    }
    return null
  } catch {
    return 'Invalid Hub URL'
  }
}

export function createHubConnector(options: HubConnectorOptions): HubConnectorHandle {
  const pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS
  const maxMissedPongs = options.maxMissedPongs ?? DEFAULT_MAX_MISSED_PONGS
  const localVersion = options.protocolVersion ?? (options.hubId === OFFICIAL_HUB_ID && options.url === OFFICIAL_HUB_URL
    ? GATEWAY_WIRE_VERSION : COMPAT_PROTOCOL_VERSION)
  const localMaxFrameBytes = Math.min(options.maxFrameBytes ?? MAX_HUB_FRAME_BYTES, MAX_HUB_FRAME_BYTES)
  const localCapabilities = options.capabilities ?? (
    options.hubId === OFFICIAL_HUB_ID && options.url === OFFICIAL_HUB_URL
      ? [...HUB_CAPABILITIES, DIRECT_FULL] : HUB_CAPABILITIES
  )
  let ws: WebSocket | null = null
  let closed = false
  let authenticated = false
  let linkState: HubLinkState = 'connecting'
  let rttMs: number | undefined
  let lastError: string | undefined
  let lastCompatError: ProtocolCompatError | undefined
  let negotiation: HubConnectorNegotiation | undefined
  let attempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let pingTimer: ReturnType<typeof setInterval> | undefined
  const pendingPings = new Map<number, number>()
  let pingCounter = 1
  let awaitingPong = false
  let missedPongs = 0
  const connectWaiters = new Set<(ok: boolean) => void>()

  function resolveWaiters(okVal: boolean): void {
    if (!connectWaiters.size) return
    for (const waiter of [...connectWaiters]) {
      connectWaiters.delete(waiter)
      waiter(okVal)
    }
  }

  function emitStatus(online: boolean, nextState: HubLinkState, errMsg?: string): void {
    linkState = nextState
    if (!online) {
      rttMs = undefined
    }
    if (errMsg !== undefined) {
      lastError = errMsg
    }
    options.callbacks.onStatusChange(options.hubId, online, lastError, linkState)
  }

  function sendRaw(msg: HubClientMessage): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(msg))
      return true
    } catch {
      return false
    }
  }

  function sendPing(checkMissed = false): void {
    if (!authenticated || !ws) return
    if (checkMissed && awaitingPong) {
      missedPongs += 1
      if (missedPongs >= maxMissedPongs) {
        lastError = 'Hub heartbeat timeout'
        try {
          ws.terminate()
        } catch {
          // Ignore
        }
        return
      }
    }
    const id = pingCounter++
    pendingPings.set(id, performance.now())
    if (pendingPings.size > 8) {
      const oldest = pendingPings.keys().next().value
      if (oldest !== undefined) pendingPings.delete(oldest)
    }
    awaitingPong = true
    sendRaw({ type: 'hub.ping', ts: id })
  }

  function stopPingAndClearMetrics(): void {
    authenticated = false
    negotiation = undefined
    rttMs = undefined
    awaitingPong = false
    missedPongs = 0
    pendingPings.clear()
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = undefined
    }
  }

  function scheduleReconnect(errMsg?: string, nextState: HubLinkState = 'reconnecting'): void {
    if (closed) return
    stopPingAndClearMetrics()
    emitStatus(false, nextState, errMsg)
    if (nextState === 'auth_failed' || nextState === 'config_invalid') {
      // Do not spin in reconnect loops on explicit credential or configuration errors.
      return
    }
    if (reconnectTimer) return
    const delay = BACKOFF_STEPS_MS[Math.min(attempt, BACKOFF_STEPS_MS.length - 1)]!
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      connect()
    }, delay)
    reconnectTimer.unref()
  }

  function connect(): void {
    if (closed) return
    const urlError = validateHubWsUrl(options.url)
    if (urlError) {
      stopPingAndClearMetrics()
      emitStatus(false, 'config_invalid', urlError)
      resolveWaiters(false)
      return
    }

    emitStatus(false, attempt > 0 ? 'reconnecting' : 'connecting', lastError)

    let socket: WebSocket
    try {
      socket = new WebSocket(options.url, {
        maxPayload: MAX_HUB_FRAME_BYTES,
        handshakeTimeout: 5000,
        ...(options.tlsCa ? { ca: options.tlsCa } : {})
      })
    } catch (error) {
      resolveWaiters(false)
      scheduleReconnect((error as Error).message || 'Invalid Hub URL', 'config_invalid')
      return
    }
    ws = socket
    let challengeVersion: number | undefined

    socket.on('open', () => {
      if (ws !== socket || closed) return
      emitStatus(false, 'authenticating')
    })

    socket.on('error', (errObj) => {
      if (ws !== socket) return
      lastError = errObj.message || 'Hub connection error'
    })

    socket.on('close', (code, reasonBuf) => {
      if (ws !== socket) return
      ws = null
      const isAuthFailure = code === WS_CLOSE_CODES.UNAUTHORIZED || code === WS_CLOSE_CODES.AUTH_FAILED
      const reason =
        reasonBuf?.toString('utf8') ||
        (isAuthFailure ? 'Hub 准入密钥校验失败' : undefined)
      if (!authenticated) resolveWaiters(false)
      scheduleReconnect(reason ?? lastError, isAuthFailure ? 'auth_failed' : 'reconnecting')
    })

    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[], isBinary) => {
      if (ws !== socket) return
      awaitingPong = false
      missedPongs = 0
      if (isBinary) {
        try {
          if (!authenticated || !negotiation?.effectiveCapabilities.includes(BINARY_RELAY)) throw Error()
          const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : new Uint8Array(raw)
          const msg = decodeBinaryRelay(bytes, true, negotiation.maxFrameBytes)
          if (msg.toId !== options.identity.nodeId) throw Error()
          options.callbacks.onRelay(options.hubId, msg.fromId, msg.channelId, msg.payload)
        } catch {
          socket.close(4002, 'Invalid binary relay')
        }
        return
      }
      let msg: HubServerMessage
      try {
        const text = Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Buffer.from(raw).toString('utf8')
        msg = JSON.parse(text) as HubServerMessage
      } catch {
        return
      }

      if (!authenticated && !['hub.challenge', 'hub.welcome', 'hub.error'].includes(msg.type)) {
        socket.close(4002, 'expected hub handshake')
        return
      }
      switch (msg.type) {
        case 'hub.challenge': {
          if (challengeVersion !== undefined) {
            socket.close(4002, 'duplicate challenge')
            return
          }
          emitStatus(false, 'authenticating')
          const parsedChallenge = parseCompatHello(
            {
              compatTag: msg.compatTag,
              protocolVersion: msg.protocolVersion,
              capabilities: msg.capabilities ?? [],
              ...(msg.maxFrameBytes !== undefined ? { maxFrameBytes: msg.maxFrameBytes } : {})
            },
            { layer: 'hub', localVersion }
          )
          if (!parsedChallenge.ok) {
            lastCompatError = { ...parsedChallenge.error, upgradeTarget: parsedChallenge.error.code === 'LEGACY_PRE_BASELINE' ? 'hub' : parsedChallenge.error.upgradeTarget }
            lastError = lastCompatError.message
            try { socket.close(4002, 'protocol incompatible') } catch { socket.terminate() }
            return
          }
          const neg = negotiateProtocol({
            layer: 'hub',
            localVersion,
            remoteVersion: parsedChallenge.value.protocolVersion,
            localCapabilities,
            remoteCapabilities: parsedChallenge.value.capabilities,
            securityFloor: options.securityFloor
          })
          if (!neg.ok) {
            lastCompatError = neg.error
            lastError = neg.error.message
            try { socket.close(4002, 'protocol incompatible') } catch { socket.terminate() }
            return
          }
          challengeVersion = parsedChallenge.value.protocolVersion
          const hubLimit = parsedChallenge.value.maxFrameBytes ?? localMaxFrameBytes
          negotiation = {
            wireVersion: neg.value.wireVersion,
            effectiveCapabilities: neg.value.effectiveCapabilities,
            maxFrameBytes: Math.min(localMaxFrameBytes, hubLimit)
          }

          const policy = options.getPolicy()
          const secretHmac =
            options.secret && options.secret.length > 0
              ? computeHubAuthHmac(options.secret, msg.nonce, options.identity.nodeId)
              : undefined
          const signature = signHubChallenge(
            'node',
            msg.nonce,
            options.identity.nodeId,
            options.identity.nodeId,
            options.identity.secretKey
          )
          sendRaw({
            type: 'hub.auth',
            role: 'node',
            nodeId: options.identity.nodeId,
            publicKey: options.identity.publicKey,
            signature,
            ...(secretHmac ? { secretHmac } : {}),
            ...(policy.name ? { name: policy.name } : {}),
            visibility: policy.visibility,
            allowedClients: [...policy.allowedClients],
            activeInvites: [...policy.activeInvites],
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: localVersion,
            capabilities: [...localCapabilities],
            maxFrameBytes: localMaxFrameBytes
          })
          return
        }
        case 'hub.welcome': {
          if (authenticated || !negotiation || !challengeVersion ||
              !matchesHubWelcome(msg, negotiation, 'node', options.identity.nodeId, challengeVersion)) {
            lastCompatError = createProtocolCompatError({
              code: 'INVALID_NEGOTIATION', layer: 'hub', localVersion, upgradeTarget: 'hub',
              message: 'Hub welcome does not match the negotiated connection'
            })
            lastError = lastCompatError.message
            socket.close(4002, 'invalid hub welcome')
            return
          }
          authenticated = true
          attempt = 0
          lastError = undefined
          lastCompatError = undefined
          awaitingPong = false
          missedPongs = 0
          emitStatus(true, 'connected')
          resolveWaiters(true)
          sendPing(false)
          if (pingTimer) clearInterval(pingTimer)
          if (pingIntervalMs > 0) {
            pingTimer = setInterval(() => sendPing(true), pingIntervalMs)
            pingTimer.unref()
          }
          return
        }
        case 'hub.pong': {
          const started = pendingPings.get(msg.ts)
          if (started !== undefined) {
            pendingPings.delete(msg.ts)
            rttMs = Math.max(0, Math.round(performance.now() - started))
            options.callbacks.onRttUpdate(options.hubId, rttMs)
          }
          return
        }
        case 'hub.directory':
          options.callbacks.onDirectory(options.hubId, msg.nodes)
          return
        case 'hub.relay':
          options.callbacks.onRelay(options.hubId, msg.fromId, msg.channelId, msg.payload)
          return
        case 'hub.peer_offline':
          options.callbacks.onPeerOffline(options.hubId, msg.targetId, msg.channelId)
          return
        case 'hub.error': {
          const isAuthErr = msg.code === 'UNAUTHORIZED' || msg.code === 'AUTH_FAILED'
          lastError = msg.message
          if (msg.compatError) {
            lastCompatError = msg.compatError
          }
          const online = !isAuthErr && authenticated && ws !== null && ws.readyState === WebSocket.OPEN
          const nextState: HubLinkState = isAuthErr ? 'auth_failed' : linkState
          if (isAuthErr) {
            rttMs = undefined
          }
          options.callbacks.onStatusChange(options.hubId, online, lastError, nextState)
          if (isAuthErr) {
            linkState = 'auth_failed'
          }
          return
        }
      }
    })
  }

  connect()

  return {
    hubId: options.hubId,
    name: options.name,
    url: options.url,
    isLan: options.isLan,
    isOnline: () => authenticated && ws !== null && ws.readyState === WebSocket.OPEN,
    getLinkState: () => linkState,
    getRttMs: () => rttMs,
    getLastError: () => lastError,
    getLastCompatError: () => lastCompatError,
    getNegotiation: () => authenticated ? negotiation : undefined,
    waitUntilConnected(timeoutMs = 5000): Promise<boolean> {
      if (authenticated && ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(true)
      if (closed || linkState === 'config_invalid' || linkState === 'auth_failed') {
        return Promise.resolve(false)
      }
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          connectWaiters.delete(onDone)
          resolve(false)
        }, timeoutMs)
        timer.unref()
        const onDone = (okVal: boolean) => {
          clearTimeout(timer)
          resolve(okVal)
        }
        connectWaiters.add(onDone)
      })
    },
    syncPolicy(): void {
      if (!authenticated || !negotiation?.effectiveCapabilities.includes('policy-sync')) return
      const policy = options.getPolicy()
      sendRaw({
        type: 'hub.sync_policy',
        ...(policy.name ? { name: policy.name } : {}),
        visibility: policy.visibility,
        allowedClients: [...policy.allowedClients],
        activeInvites: [...policy.activeInvites]
      })
    },
    queryDirectory(targetNodeIds): void {
      if (!authenticated || !negotiation?.effectiveCapabilities.includes('directory-query')) return
      sendRaw({
        type: 'hub.query_directory',
        ...(targetNodeIds ? { targetNodeIds: [...targetNodeIds] } : {})
      })
    },
    sendRelay(toId, channelId, payload): boolean {
      if (!authenticated || !negotiation?.effectiveCapabilities.includes('e2ee-relay')) return false
      if (payload.kind === 'e2ee.frame') {
        if (!ws || ws.bufferedAmount > MAX_HUB_FRAME_BYTES * 2) return false
        if (typeof payload.data !== 'string') {
          if (!negotiation.effectiveCapabilities.includes(BINARY_RELAY) || ws?.readyState !== WebSocket.OPEN) return false
          const bytes = encodeBinaryRelay(toId, channelId, { ...payload, data: payload.data })
          if (bytes.length + 64 > negotiation.maxFrameBytes) return false
          try {
            ws.send(bytes)
            return true
          } catch {
            return false
          }
        }
        return sendRaw({ type: 'hub.relay', toId, channelId, payload: { ...payload, data: payload.data } })
      }
      return sendRaw({
        type: 'hub.relay',
        toId,
        channelId,
        payload
      })
    },
    measureRttNow(): void {
      sendPing()
    },
    close(): void {
      if (closed) return
      closed = true
      stopPingAndClearMetrics()
      linkState = 'disconnected'
      resolveWaiters(false)
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
      }
      const current = ws
      ws = null
      if (current) {
        try {
          current.close(1000, 'Connector closed')
        } catch {
          current.terminate()
        }
      }
    }
  }
}
