import { loadWorkbench } from './workbench.js'
import { singleIceNetwork } from './direct-mdns.js'
import { createDeltaBatch, deltaKey } from './delta-batch.js'
import {
  attachmentMethod,
  encodeRelayRpc,
  unpackAttachment,
  encodeHistoryResponse,
  CONTINUITY, DIRECT_PUBLIC, DIRECT_FULL, DIRECT_ROAM, DIRECT_MDNS, DIRECT, createDirectPath, type DirectFactory,
  BINARY_RELAY,
  canonicalizeE2eeCapabilities,
  checkCompatChainRange,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  COMPAT_STEPS,
  computeE2eeTranscriptHash,
  computePathEffectiveCapabilities,
  createE2eeChannel,
  createHarborError,
  createProtocolCompatError,
  decodeJsonPayload,
  decodePtyFencedWritePayload,
  decodePtyFlowPayload,
  decodePtyWritePayload,
  deriveE2eeSessionKeys,
  encodeFrame,
  encodeJsonFrame,
  encodePtyDataPayload,
  FRAME_KIND,
  FrameDecoder,
  generateX25519KeyPair,
  HelloParamsSchema,
  MAX_HUB_FRAME_BYTES,
  fitsRelayFrame,
  requiredRpcCapability,
  negotiateProtocol,
  nodeIdFromPublicKey,
  parseCompatHello,
  randomHex,
  RPC_METHOD,
  RpcRequestSchema,
  runCompatDown,
  runCompatUp,
  SERVER_CAPABILITIES,
  signE2eeTranscript,
  verifyE2eeTranscript,
  type AuthzDecision,
  type AuthzPort,
  type CompatSecurityFloor,
  type CompatStep,
  type E2eeChannel,
  type HarborError,
  type HubAuthorizedDevice,
  type HubStatus,
  type HubEnvelopePayload,
  type ProtocolCompatError,
  type RpcRequest,
  type RpcResponse,
  type SecurityAuditPort,
  type ServerEvent
} from '@harbor/contracts'
import type { NodeIdentity } from './identity.js'

export interface HubDeviceStorePort {
  listHubDevices(): readonly HubAuthorizedDevice[]
  allowedDeviceIds(): readonly string[]
  approvePublicKey(input: {
    readonly publicKey: string
    readonly name: string
    readonly hubId: string
    readonly canonicalHubKey?: string
    readonly hubName: string
    readonly expiresInDays?: number
  }): HubAuthorizedDevice
  authorizePublicKey(publicKey: string): {
    readonly deviceId: string
    readonly publicKey: string
    readonly name: string
    readonly hubId?: string
    readonly hubName: string
    readonly approvedAtMs?: number
    readonly expiresAtMs?: number
  } | undefined
  touchActiveDevice?(deviceId: string, throttleMs?: number): boolean
  setDeviceExpiry?(id: string, expiresInDays?: number): boolean
  revoke(id: string): boolean
  sweep(): void
}

export interface BrowserVirtualConnection {
  hostWorkbench?: true
  readonly id: string
  readonly transport: 'ws'
  readonly clientKind: 'remote'
  readonly deviceId: string
  trusted: boolean
  capabilities: readonly string[]
  readonly recheckAuthorization?: () => HarborError | undefined
  sendFrame(kind: import('@harbor/contracts').FrameKind, payload: Uint8Array): boolean
  sendEvent(event: ServerEvent): boolean
  sendPtyData(sessionId: string, seq: number, fgPgid: number, data: Uint8Array): boolean
  close(reason?: string): void
}

export interface RemoteBrowserDispatcherBridge {
  readonly bootId: string
  onConnect(conn: BrowserVirtualConnection): void
  onDisconnect(conn: BrowserVirtualConnection): void
  onPermissionsChanged?(conn: BrowserVirtualConnection): void
  onRpcRequest(conn: BrowserVirtualConnection, request: RpcRequest): Promise<RpcResponse>
  onPtyWrite(conn: BrowserVirtualConnection, sessionId: string, data: Uint8Array): void
  onPtyFencedWrite(conn: BrowserVirtualConnection, sessionId: string, expectedFgPgid: number, data: Uint8Array): void
  onPtyFlow(conn: BrowserVirtualConnection, sessionId: string, action: 'pause' | 'resume'): void
  transferAttachment?(
    sessionTag: string,
    method: 'attachment.upload' | 'attachment.read',
    params: Record<string, unknown>,
    native?: boolean
  ): unknown
}

export interface PendingDeviceSasApproval {
  readonly requestId: string
  readonly kind: 'device'
  readonly peerId: string
  readonly publicKey: string
  readonly name: string
  readonly hubId: string
  readonly canonicalHubKey?: string
  readonly hubName: string
  readonly channelId: string
  readonly code: string
  readonly expiresAtMs: number
  approve(expiresInDays?: number): boolean
  deny(): void
}

export interface E2eeChannelNegotiation {
  readonly localVersion: number
  readonly remoteVersion: number
  readonly wireVersion: number
  readonly effectiveCapabilities: readonly string[]
  readonly maxFrameBytes: number
}

export interface BrowserE2eeManagerDeps {
  readonly workbenchEnabled?: () => boolean
  readonly directFactory?: DirectFactory
  readonly allowPublicStun?: () => boolean
  readonly allowDirect?: (hubId: string) => boolean
  readonly identity: NodeIdentity
  readonly devices: HubDeviceStorePort
  readonly bridge: RemoteBrowserDispatcherBridge
  readonly authz: AuthzPort
  readonly securityAudit?: SecurityAuditPort
  readonly getLocalName: () => string
  readonly getHubName: (hubId: string) => string
  readonly getCanonicalHubKey?: (hubId: string) => string
  readonly now?: () => number
  readonly maxPendingHandshakes?: number
  readonly handshakeTtlMs?: number
  readonly verifyAndBindInvite: (input: {
    readonly inviteId: string
    readonly hubId: string
    readonly deviceId: string
    readonly transcriptHash: string
    readonly inviteProof: string
  }) => boolean
  readonly consumeInvite: (inviteId: string) => void
  readonly sendRelay: (hubId: string, toId: string, channelId: string, payload: HubEnvelopePayload) => boolean
  readonly onQueueSasApproval: (pending: PendingDeviceSasApproval) => void
  readonly onAuthPolicyChanged: () => void
  readonly getRelayNegotiation?: (hubId: string) => {
    readonly effectiveCapabilities?: readonly string[]
    readonly maxFrameBytes?: number
  } | undefined
  readonly protocolVersion?: number
  readonly capabilities?: readonly string[]
  readonly maxFrameBytes?: number
  readonly securityFloor?: CompatSecurityFloor
  readonly compatSteps?: readonly CompatStep<any, any>[]
}

interface PendingBrowserHandshake {
  readonly hubId: string
  readonly canonicalHubKey: string
  readonly channelId: string
  readonly deviceId: string
  readonly deviceName: string
  readonly publicKey: string
  readonly initiatorEphPublicKey: string
  readonly initiatorNonce: string
  readonly responderEphSecretKey: string
  readonly transcriptHash: string
  readonly negotiation: E2eeChannelNegotiation
  readonly inviteId?: string
  readonly action: 'status' | 'request'
  readonly createdAtMs: number
}

interface ActiveBrowserSession {
  approvedAtMs?: number
  assetRequests?: number
  reportedPath?: HubStatus['connectionPath']
  direct?: ReturnType<typeof createDirectPath>
  flush(): boolean
  sendWireBytes(bytes: Uint8Array): boolean
  readonly hubId: string
  readonly channelId: string
  readonly deviceId: string
  readonly publicKey: string
  readonly e2ee: E2eeChannel
  readonly negotiation: E2eeChannelNegotiation
  readonly decoder: FrameDecoder
  readonly conn: BrowserVirtualConnection
  helloCompleted: boolean
  closed: boolean
  destroy(notifyRemote: boolean, code?: number, reason?: string, compatError?: ProtocolCompatError): void
}

export function createBrowserE2eeManager(deps: BrowserE2eeManagerDeps) {
  const now = () => (deps.now ? deps.now() : Date.now())
  const maxPendingHandshakes = deps.maxPendingHandshakes ?? 128
  const handshakeTtlMs = deps.handshakeTtlMs ?? 30_000
  const canonicalHubKeyOf = (hubId: string) => (deps.getCanonicalHubKey ? deps.getCanonicalHubKey(hubId) : hubId)
  const handshakes = new Map<string, PendingBrowserHandshake>()
  const awaitingApproval = new Map<
    string,
    {
      readonly requestId: string
      readonly hubId: string
      readonly channelId: string
      readonly deviceId: string
      readonly publicKey: string
      readonly name: string
      readonly code: string
      readonly expiresAtMs: number
      readonly e2ee: E2eeChannel
      decision?: 'allow' | 'deny'
    }
  >()
  const recentDenied = new Map<string, number>()
  const activeSessions = new Map<string, ActiveBrowserSession>()

  const keyOf = (hubId: string, deviceId: string, channelId: string) => `${hubId}:${deviceId}:${channelId}`

  const localVersion = deps.protocolVersion ?? COMPAT_PROTOCOL_VERSION
  let assets: ReturnType<typeof loadWorkbench> | undefined
  const supported = deps.capabilities ??
    (deps.directFactory ? [...SERVER_CAPABILITIES, CONTINUITY, DIRECT, DIRECT_ROAM, DIRECT_PUBLIC, DIRECT_FULL, DIRECT_MDNS] : SERVER_CAPABILITIES)
  const localMaxFrameBytes = Math.min(deps.maxFrameBytes ?? MAX_HUB_FRAME_BYTES, MAX_HUB_FRAME_BYTES)
  const compatSteps = deps.compatSteps ?? COMPAT_STEPS

  function applyOutboundCompat<T>(value: T, neg: E2eeChannelNegotiation): T {
    if (neg.localVersion === neg.wireVersion) return value
    return runCompatDown<T>(value, neg.localVersion, neg.wireVersion, compatSteps)
  }

  function applyInboundCompat<T>(value: T, neg: E2eeChannelNegotiation): T {
    if (neg.localVersion === neg.wireVersion) return value
    return runCompatUp<T>(value, neg.wireVersion, neg.localVersion, compatSteps)
  }

  function sweepHandshakes(nowMs = now()): void {
    for (const [k, hs] of handshakes) {
      if (nowMs - hs.createdAtMs > handshakeTtlMs) {
        handshakes.delete(k)
      }
    }
    while (handshakes.size >= maxPendingHandshakes) {
      const oldest = handshakes.keys().next().value
      if (oldest === undefined) break
      handshakes.delete(oldest)
    }
  }

  function isLiveTrustedDevice(
    rec: ReturnType<HubDeviceStorePort['authorizePublicKey']>,
    deviceId: string
  ): boolean {
    if (!rec || rec.deviceId !== deviceId || (rec.expiresAtMs !== undefined && rec.expiresAtMs <= now())) return false
    if ((rec as { readonly fullTrust?: boolean }).fullTrust === false) return false
    if (deps.securityAudit?.isDeviceRevoked(deviceId)) return false
    return true
  }

  function authorizeRemote(
    session: ActiveBrowserSession,
    action: string,
    params?: Record<string, unknown>
  ): AuthzDecision {
    return deps.authz.authorize({
      subject: {
        kind: 'remote_device',
        deviceId: session.deviceId,
        trusted: session.conn.trusted && !session.closed
      },
      action,
      params
    })
  }

  function browserPath(session: ActiveBrowserSession): NonNullable<HubStatus['connectionPath']> {
    if (session.hubId === 'lan') return 'lan'
    if (session.hubId !== 'official') return 'custom'
    return session.direct?.transport ?? 'official'
  }

  function openAuthorizedSession(
    hubId: string,
    channelId: string,
    deviceId: string,
    publicKey: string,
    e2ee: E2eeChannel,
    negotiation: E2eeChannelNegotiation
  ): ActiveBrowserSession {
    const mapKey = keyOf(hubId, deviceId, channelId)
    const prev = activeSessions.get(mapKey)
    if (prev) prev.destroy(false)

    const connId = `e2ee-dev-${deviceId.slice(0, 12)}-${channelId}`

    const binary = negotiation.effectiveCapabilities.includes(BINARY_RELAY)
    const batch = createDeltaBatch(
      length => fitsRelayFrame(length, channelId, e2ee.lastSentSeq() + 1, negotiation.maxFrameBytes, binary),
      transmit,
      () => session.destroy(true, 4002, 'Batch backpressure')
    )
    function sendWireBytes(bytes: Uint8Array): boolean {
      return batch.push(bytes)
    }
    function transmit(rawFrame: Uint8Array): boolean {
      // Recheck the grant generation even for queued events falling back to WSS.
      if (conn.recheckAuthorization()) return false
      if (!fitsRelayFrame(rawFrame.length, channelId, e2ee.lastSentSeq() + 1, negotiation.maxFrameBytes, binary)) return false
      if (session.direct) {
        const sent = session.direct.send(e2ee.sealBytes(rawFrame))
        if (!sent) session.destroy(true, 4002, 'Relay backpressure')
        return sent
      }
      const sealed = binary ? e2ee.sealBytes(rawFrame) : e2ee.seal(rawFrame)
      const sent = deps.sendRelay(hubId, deviceId, channelId, { kind: 'e2ee.frame', ...sealed })
      if (!sent) session.destroy(true, 4002, 'Relay backpressure')
      return sent
    }

    const conn: BrowserVirtualConnection & Required<Pick<BrowserVirtualConnection, 'recheckAuthorization'>> = {
      id: connId,
      transport: 'ws',
      clientKind: 'remote',
      deviceId,
      trusted: true,
      capabilities: negotiation.effectiveCapabilities,
      recheckAuthorization() {
        if (session.closed) {
          return createHarborError('UNAUTHORIZED', 'Device session closed')
        }
        if (deps.securityAudit?.isDeviceRevoked(deviceId)) {
          session.conn.trusted = false
          session.destroy(true, 4003, 'Device authorization revoked')
          return createHarborError('UNAUTHORIZED', 'Device authorization revoked')
        }
        const live = deps.devices.authorizePublicKey(publicKey)
        if (!isLiveTrustedDevice(live, deviceId) ||
            (session.helloCompleted && session.approvedAtMs !== live?.approvedAtMs)) {
          session.conn.trusted = false
          session.destroy(true, 4003, 'Device trust expired or revoked')
          return createHarborError('UNAUTHORIZED', 'Device trust expired or revoked')
        }
        session.conn.trusted = true
        return undefined
      },
      sendFrame(kind, payload) {
        const encoded = encodeFrame(kind as import('@harbor/contracts').FrameKind, payload)
        if (!encoded.ok) return false
        return sendWireBytes(encoded.value)
      },
      sendEvent(event) {
        let outgoing: ServerEvent
        try {
          outgoing = applyOutboundCompat(event, negotiation)
        } catch (error) {
          const compatError = createProtocolCompatError({
            code: 'COMPAT_STEP_MISSING',
            layer: 'e2ee',
            localVersion: negotiation.localVersion,
            remoteVersion: negotiation.remoteVersion,
            upgradeTarget: 'node',
            message: error instanceof Error ? error.message : 'Outbound event compat transform failed'
          })
          session.destroy(true, 4002, 'compat transform failed', compatError)
          return false
        }
        const encoded = encodeJsonFrame(FRAME_KIND.CTRL_EVENT, outgoing)
        if (!encoded.ok) return false
        if (session.closed) return false
        return batch.push(encoded.value, conn.capabilities.includes('delta-batch-v1') ? deltaKey(event) : undefined)
      },
      sendPtyData(sessionId, seq, fgPgid, data) {
        const payload = encodePtyDataPayload(sessionId, seq, fgPgid, data)
        const encoded = encodeFrame(FRAME_KIND.PTY_DATA, payload)
        if (!encoded.ok) return false
        return sendWireBytes(encoded.value)
      },
      close(reason = 'Closed') {
        if (batch.flush()) session.destroy(true, 1000, reason)
      }
    }

    const session: ActiveBrowserSession = {
      flush: batch.flush,
      sendWireBytes,
      hubId,
      channelId,
      deviceId,
      publicKey,
      e2ee,
      negotiation,
      decoder: new FrameDecoder(),
      conn,
      helloCompleted: false,
      closed: false,
      destroy(notifyRemote: boolean, code = 1000, reason = 'Closed', compatError?: ProtocolCompatError) {
        if (session.closed) return
        session.closed = true
        session.direct?.finish(code)
        session.direct?.stop(false)
        batch.clear()
        session.conn.trusted = false
        activeSessions.delete(mapKey)
        if (session.helloCompleted) {
          deps.bridge.onDisconnect(conn)
        }
        if (notifyRemote) {
          deps.sendRelay(hubId, deviceId, channelId, {
            kind: 'e2ee.close',
            code,
            reason,
            ...(compatError ? { compatError } : {})
          })
        }
      }
    }

    if (binary && negotiation.effectiveCapabilities.includes(DIRECT) && deps.directFactory) {
      const publicStun = () => hubId === 'official' && negotiation.effectiveCapabilities.includes(DIRECT_PUBLIC) &&
        conn.capabilities.includes(DIRECT_PUBLIC) && deps.allowPublicStun?.() === true
      session.direct = createDirectPath({
        onPathChange() {
          // Only invalidate this browser's snapshot, after frame replay has finished.
          if (session.closed || !session.reportedPath || conn.recheckAuthorization()) return
          const path = browserPath(session)
          if (session.reportedPath === path) return
          session.reportedPath = path
          conn.sendEvent({ kind: 'hub', payload: { type: 'hub.changed' } })
        },
        maintain: () => hubId === 'official' && conn.capabilities.includes(CONTINUITY),
        lost: () => {},
        end: code => session.destroy(false, code),
        safeNetwork: singleIceNetwork,
        publicStun,
        fullIce: () => negotiation.effectiveCapabilities.includes(DIRECT_PUBLIC) ? publicStun() :
          negotiation.effectiveCapabilities.includes(DIRECT_FULL) && conn.capabilities.includes(DIRECT_FULL),
        roam: () => negotiation.effectiveCapabilities.includes(DIRECT_ROAM) && conn.capabilities.includes(DIRECT_ROAM),
        mdns: () => negotiation.effectiveCapabilities.includes(DIRECT_MDNS) && conn.capabilities.includes(DIRECT_MDNS),
        host: true, channel: e2ee, factory: deps.directFactory, maxBytes: negotiation.maxFrameBytes,
        allowed: () => !session.closed && session.helloCompleted && !!deps.allowDirect?.(hubId) && !conn.recheckAuthorization(),
        relay: packet => !session.closed && !conn.recheckAuthorization() &&
          deps.sendRelay(hubId, deviceId, channelId, { kind: 'e2ee.frame', ...packet }),
        fatal: () => session.destroy(true, 4002, 'Relay backpressure'),
        receive(packet) {
          const opened = e2ee.open(packet.seq, packet.data)
          if (!opened.ok) return false
          void processDecryptedBrowserFrame(session, opened.value).catch(() => session.destroy(true, 4002, 'Invalid direct frame'))
          return true
        }
      })
    }
    activeSessions.set(mapKey, session)
    return session
  }

  async function processDecryptedBrowserFrame(
    session: ActiveBrowserSession,
    decryptedBytes: Uint8Array
  ): Promise<void> {
    try {
      const frames = session.decoder.push(decryptedBytes)
      if (!frames.ok) {
        session.destroy(true, 4002, frames.error.message)
        return
      }

      for (const frame of frames.value) {
        if (session.closed) return

        if (frame.kind === FRAME_KIND.CTRL_RPC_REQ || frame.kind === FRAME_KIND.ATTACHMENT_REQ) {
          const packed = frame.kind === FRAME_KIND.ATTACHMENT_REQ
          if (packed && (!session.helloCompleted || !session.conn.capabilities.includes('attachment-bytes-v1') ||
              !session.conn.capabilities.includes('chat-attachments'))) throw Error('Unnegotiated attachment')
          const json = packed ? { ok: true, value: unpackAttachment(frame.payload, false, true) } : decodeJsonPayload(frame.payload)
          const decodedReq = json.ok ? applyInboundCompat(json.value, session.negotiation) : null
          const parsedReq = RpcRequestSchema.safeParse(decodedReq)
          if (!parsedReq.success) {
            session.destroy(true, 4002, 'Invalid RPC request frame')
            return
          }
          const req = parsedReq.data
          const sendReply = (res: RpcResponse) => {
            if (session.closed || !session.flush()) return
            let outgoing: RpcResponse
            try {
              outgoing = applyOutboundCompat(res, session.negotiation)
            } catch (error) {
              const compatError = createProtocolCompatError({
                code: 'COMPAT_STEP_MISSING',
                layer: 'e2ee',
                localVersion: session.negotiation.localVersion,
                remoteVersion: session.negotiation.remoteVersion,
                upgradeTarget: 'node',
                message: error instanceof Error ? error.message : 'Outbound RPC compat transform failed'
              })
              session.destroy(true, 4002, 'compat transform failed', compatError)
              return
            }
            const caps = session.conn.capabilities
            const history = (req.method === RPC_METHOD.AGENT_HISTORY || req.method === RPC_METHOD.AGENT_SUBSCRIBE) &&
              caps.includes('history-keys-v1') ? encodeHistoryResponse(outgoing, session.negotiation.maxFrameBytes) : undefined
            let encoded = history ?? encodeRelayRpc(outgoing, true,
              caps.includes('attachment-bytes-v1') && attachmentMethod(req) === 'attachment.read')
            if (
              !encoded.ok ||
              !fitsRelayFrame(
                encoded.value.length,
                session.channelId,
                session.e2ee.lastSentSeq() + 1,
                session.negotiation.maxFrameBytes, session.negotiation.effectiveCapabilities.includes(BINARY_RELAY)
              )
            ) {
              const fallback = applyOutboundCompat(
                {
                  id: res.id,
                  error: createHarborError('BACKPRESSURE', 'Response exceeds relay frame limit')
                },
                session.negotiation
              )
              encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, fallback)
              if (
                !encoded.ok ||
                !fitsRelayFrame(
                  encoded.value.length,
                  session.channelId,
                  session.e2ee.lastSentSeq() + 1,
                  session.negotiation.maxFrameBytes, session.negotiation.effectiveCapabilities.includes(BINARY_RELAY)
                )
              ) {
                session.destroy(true, 4002, 'relay frame limit too small')
                return
              }
            }
            if (encoded.ok && !session.closed) {
              if (!session.sendWireBytes(encoded.value)) session.destroy(true, 4002, 'Relay backpressure')
            }
          }

          if (req.method === RPC_METHOD.HELLO) {
            const hello = HelloParamsSchema.safeParse(req.params)
            if (!hello.success || !hello.data.token) {
              sendReply({
                id: req.id,
                error: createHarborError('INVALID_ARGUMENT', 'Invalid hello parameters')
              })
              session.destroy(true, 4002, 'invalid hello')
              return
            }
            const compatHello = parseCompatHello(
              {
                compatTag: hello.data.compatTag,
                protocolVersion: hello.data.protocolVersion,
                capabilities: hello.data.capabilities
              },
              { layer: 'rpc', localVersion: session.negotiation.localVersion }
            )
            if (!compatHello.ok) {
              const compatError: ProtocolCompatError = {
                ...compatHello.error,
                upgradeTarget:
                  compatHello.error.code === 'LEGACY_PRE_BASELINE' ? 'frontend' : compatHello.error.upgradeTarget
              }
              sendReply({
                id: req.id,
                error: createHarborError('INVALID_ARGUMENT', compatError.message, { compatError })
              })
              session.destroy(
                true,
                4002,
                compatError.code === 'LEGACY_PRE_BASELINE' ? 'legacy pre-baseline' : 'protocol incompatible',
                compatError
              )
              return
            }
            const rpcNeg = negotiateProtocol({
              layer: 'rpc',
              localVersion: session.negotiation.localVersion,
              remoteVersion: compatHello.value.protocolVersion,
              localCapabilities: session.negotiation.effectiveCapabilities,
              remoteCapabilities: compatHello.value.capabilities,
              securityFloor: deps.securityFloor
            })
            if (!rpcNeg.ok) {
              sendReply({
                id: req.id,
                error: createHarborError('INVALID_ARGUMENT', rpcNeg.error.message, { compatError: rpcNeg.error })
              })
              session.destroy(true, 4002, 'protocol incompatible', rpcNeg.error)
              return
            }
            const currentAuth = deps.devices.authorizePublicKey(session.publicKey)
            if (!isLiveTrustedDevice(currentAuth, session.deviceId)) {
              sendReply({
                id: req.id,
                error: createHarborError('UNAUTHORIZED', '浏览设备授权已失效或已被撤销')
              })
              session.destroy(true, 4003, 'Device revoked')
              return
            }
            session.conn.trusted = true
            if (session.helloCompleted || rpcNeg.value.wireVersion !== session.negotiation.wireVersion) {
              sendReply({
                id: req.id,
                error: createHarborError('INVALID_ARGUMENT', 'Inconsistent or repeated RPC hello')
              })
              session.destroy(true, 4002, 'invalid hello')
              return
            }
            session.conn.capabilities = rpcNeg.value.effectiveCapabilities
            session.approvedAtMs = currentAuth?.approvedAtMs
            session.helloCompleted = true
            deps.bridge.onConnect(session.conn)
            sendReply({
              id: req.id,
              result: {
                compatTag: COMPAT_PROTOCOL_TAG,
                protocolVersion: session.negotiation.localVersion,
                wireVersion: session.negotiation.wireVersion,
                capabilities: [...session.conn.capabilities],
                maxFrameBytes: session.negotiation.maxFrameBytes,
                authenticated: true,
                clientKind: 'remote',
                deviceId: session.deviceId,
                bootId: deps.bridge.bootId,
                ...(session.conn.capabilities.includes('host-workbench-v1') ? {
                  approvedAtMs: currentAuth?.approvedAtMs, expiresAtMs: currentAuth?.expiresAtMs
                } : {}),
                ...(session.conn.capabilities.includes('chat-attachments') ? { chatAttachments: true } : {}),
                serverTimeMs: now()
              }
            })
            if (session.conn.capabilities.includes(DIRECT)) session.direct?.start()
            continue
          }

          if (!session.helloCompleted) {
            sendReply({
              id: req.id,
              error: createHarborError('UNAUTHORIZED', 'Handshake hello required first')
            })
            continue
          }

          const liveAuth = deps.devices.authorizePublicKey(session.publicKey)
          if (!isLiveTrustedDevice(liveAuth, session.deviceId)) {
            session.conn.trusted = false
            session.destroy(true, 4003, 'Device revoked')
            continue
          }
          session.conn.trusted = true
          deps.devices.touchActiveDevice?.(session.deviceId)

          if (req.method === 'workbench.resource') {
            session.assetRequests = (session.assetRequests ?? 0) + 1
            if (packed || !deps.workbenchEnabled?.() || session.hubId !== 'official' || !session.conn.capabilities.includes('host-workbench-v1') ||
                session.assetRequests > 180 || session.conn.recheckAuthorization?.()) {
              session.destroy(true, 4003, 'Resource access denied')
              return
            }
            try {
              // Only this authorized official resource path can mark a session.
              session.conn.hostWorkbench = true
              assets ??= loadWorkbench(deps.identity.nodeId)
              sendReply({ id: req.id, result: assets(req.params) })
            } catch {
              sendReply({ id: req.id, error: createHarborError('UNAVAILABLE', 'Workbench unavailable') })
            }
            continue
          }
          const required = requiredRpcCapability(req.method, req.params)
          if (required && !session.conn.capabilities.includes(required)) {
            sendReply({ id: req.id, error: createHarborError('UNAVAILABLE', 'RPC capability not negotiated') })
            continue
          }

          // Chunked chat attachment upload/read over E2EE channel (zero plaintext on Hub!)
          if (
            (req.method === 'attachment.upload' || req.method === 'attachment.read') &&
            deps.bridge.transferAttachment
          ) {
            const params =
              req.params && typeof req.params === 'object' && !Array.isArray(req.params)
                ? (req.params as Record<string, unknown>)
                : {}
            const attachDecision = authorizeRemote(session, req.method, params)
            if (!attachDecision.allowed) {
              sendReply({
                id: req.id,
                error: createHarborError('UNAUTHORIZED', '无权访问或上传该附件')
              })
              continue
            }
            try {
              const result = deps.bridge.transferAttachment(session.conn.id, req.method, params,
                session.conn.capabilities.includes('attachment-bytes-v1'))
              sendReply({ id: req.id, result })
            } catch {
              sendReply({
                id: req.id,
                error: createHarborError('INVALID_ARGUMENT', '附件分块传输失败')
              })
            }
            continue
          }

          // Enforce unified fail-closed authorization for remote E2EE browsers!
          const rpcParams =
            req.params && typeof req.params === 'object' && !Array.isArray(req.params)
              ? (req.params as Record<string, unknown>)
              : undefined
          const decision = authorizeRemote(session, req.method, rpcParams)
          if (!decision.allowed) {
            sendReply({
              id: req.id,
              error: createHarborError(
                'UNAUTHORIZED',
                decision.code === 'POLICY_MISSING'
                  ? '未知或未声明权限策略的请求已被拒绝'
                  : decision.code === 'LOCAL_ONLY'
                    ? 'Local access required'
                    : '设备授权已失效或被吊销，请重新配对'
              )
            })
            continue
          }

          const response = await deps.bridge.onRpcRequest(session.conn, req)
          if (session.closed || session.conn.recheckAuthorization?.()) continue
          if ((req.method === RPC_METHOD.HUB_STATUS || req.method === RPC_METHOD.HUB_MANAGE) &&
              !response.error && response.result && typeof response.result === 'object') {
            session.reportedPath = browserPath(session)
            sendReply({ ...response, result: { ...response.result, connectionPath: session.reportedPath,
              directDiagnostics: session.direct?.diagnostics() } })
          } else sendReply(response)
          continue
        }

        if (!session.helloCompleted || !session.conn.capabilities.includes('binary-frames')) continue
        if (frame.kind === FRAME_KIND.PTY_FENCED_WRITE && !session.conn.capabilities.includes('fenced-write')) continue

        const liveFrameAuth = deps.devices.authorizePublicKey(session.publicKey)
        if (!isLiveTrustedDevice(liveFrameAuth, session.deviceId)) {
          session.conn.trusted = false
          session.destroy(true, 4003, 'Device trust expired or revoked')
          continue
        }
        session.conn.trusted = true
        deps.devices.touchActiveDevice?.(session.deviceId)

        if (frame.kind === FRAME_KIND.PTY_WRITE) {
          const decoded = decodePtyWritePayload(frame.payload)
          if (decoded.ok && authorizeRemote(session, 'pty.write', { sessionId: decoded.value.sessionId }).allowed) {
            deps.bridge.onPtyWrite(session.conn, decoded.value.sessionId, decoded.value.data)
          }
        } else if (frame.kind === FRAME_KIND.PTY_FENCED_WRITE) {
          const decoded = decodePtyFencedWritePayload(frame.payload)
          if (
            decoded.ok &&
            authorizeRemote(session, 'pty.fencedWrite', { sessionId: decoded.value.sessionId }).allowed
          ) {
            deps.bridge.onPtyFencedWrite(
              session.conn,
              decoded.value.sessionId,
              decoded.value.expectedFgPgid,
              decoded.value.data
            )
          }
        } else if (frame.kind === FRAME_KIND.PTY_FLOW) {
          const decoded = decodePtyFlowPayload(frame.payload)
          if (decoded.ok && authorizeRemote(session, 'pty.flow', { sessionId: decoded.value.sessionId }).allowed) {
            deps.bridge.onPtyFlow(session.conn, decoded.value.sessionId, decoded.value.action)
          }
        }
      }
    } catch (error) {
      if (!session.closed) {
        const message = error instanceof Error && error.message ? error.message : 'Unexpected browser frame error'
        const compatError = createProtocolCompatError({
          code: 'COMPAT_STEP_MISSING',
          layer: 'e2ee',
          localVersion: session.negotiation.localVersion,
          remoteVersion: session.negotiation.remoteVersion,
          upgradeTarget: 'node',
          message
        })
        session.destroy(true, 4002, 'frame handling failed', message.includes('compat step') ? compatError : undefined)
      }
    }
  }

  return {
    updateDirect(enabled: boolean) {
      for (const s of activeSessions.values()) {
        if (enabled && s.conn.capabilities.includes(DIRECT)) s.direct?.start()
        else s.direct?.disable()
      }
    },
    handleRelay(
      hubId: string,
      fromId: string,
      channelId: string,
      payload: HubEnvelopePayload
    ): boolean {
      const mapKey = keyOf(hubId, fromId, channelId)

      if (payload.kind === 'e2ee.init' && activeSessions.has(mapKey)) return true
      if (payload.kind === 'e2ee.init' && payload.initiatorKind === 'device') {
        let deviceId: string
        try {
          deviceId = nodeIdFromPublicKey(payload.initiatorPublicKey)
        } catch {
          return true
        }
        if (deviceId !== fromId) return true
        if (payload.transcriptVersion !== 2) {
          deps.sendRelay(hubId, deviceId, channelId, {
            kind: 'e2ee.close',
            code: 4002,
            reason: 'Incompatible E2EE transcript version; please reload or upgrade'
          })
          return true
        }

        const canonicalHubKey = canonicalHubKeyOf(hubId)
        if (payload.canonicalHubKey && payload.canonicalHubKey !== canonicalHubKey) {
          deps.sendRelay(hubId, deviceId, channelId, {
            kind: 'e2ee.close',
            code: 4001,
            reason: 'Hub canonical key mismatch'
          })
          return true
        }

        const nowMs = now()
        sweepHandshakes(nowMs)

        const parsedCompat = parseCompatHello(
          {
            compatTag: payload.compatTag,
            protocolVersion: payload.protocolVersion,
            capabilities: payload.capabilities ?? [],
            maxFrameBytes: payload.maxFrameBytes
          },
          { layer: 'e2ee', localVersion }
        )
        if (!parsedCompat.ok) {
          const compatError: ProtocolCompatError = {
            ...parsedCompat.error,
            upgradeTarget:
              parsedCompat.error.code === 'LEGACY_PRE_BASELINE' ? 'frontend' : parsedCompat.error.upgradeTarget
          }
          deps.sendRelay(hubId, deviceId, channelId, {
            kind: 'e2ee.close',
            code: 4002,
            reason: compatError.code === 'LEGACY_PRE_BASELINE' ? 'legacy pre-baseline' : 'protocol incompatible',
            compatError
          })
          return true
        }

        const relayNeg = deps.getRelayNegotiation?.(hubId)
        const localCapabilities = [...supported, ...(hubId === 'official' && deps.workbenchEnabled?.() && !deps.capabilities ? ['host-workbench-v1'] : [])].filter(cap =>
          cap === DIRECT_PUBLIC ? hubId === 'official' : cap !== DIRECT_FULL ||
          (hubId === 'official' && relayNeg?.effectiveCapabilities?.includes(DIRECT_FULL)))
        const neg = negotiateProtocol({
          layer: 'e2ee',
          localVersion,
          remoteVersion: parsedCompat.value.protocolVersion,
          localCapabilities,
          remoteCapabilities: parsedCompat.value.capabilities,
          securityFloor: deps.securityFloor
        })
        if (!neg.ok) {
          const compatError: ProtocolCompatError = {
            ...neg.error,
            upgradeTarget:
              neg.error.upgradeTarget === 'remote'
                ? 'frontend'
                : neg.error.upgradeTarget === 'local'
                  ? 'node'
                  : neg.error.upgradeTarget
          }
          deps.sendRelay(hubId, deviceId, channelId, {
            kind: 'e2ee.close',
            code: 4002,
            reason: 'protocol incompatible',
            compatError
          })
          return true
        }

        const pathRes = computePathEffectiveCapabilities({
          layer: 'e2ee',
          localVersion,
          remoteVersion: parsedCompat.value.protocolVersion,
          localCapabilities,
          remoteCapabilities: parsedCompat.value.capabilities,
          relayCapabilities: relayNeg?.effectiveCapabilities ?? [],
          localMaxFrameBytes,
          remoteMaxFrameBytes: payload.maxFrameBytes ?? MAX_HUB_FRAME_BYTES,
          ...(relayNeg?.maxFrameBytes !== undefined ? { relayMaxFrameBytes: relayNeg.maxFrameBytes } : {})
        })
        if (!pathRes.ok) {
          deps.sendRelay(hubId, deviceId, channelId, {
            kind: 'e2ee.close',
            code: 4002,
            reason: 'path incompatible',
            compatError: pathRes.error
          })
          return true
        }

        // Fail fast during handshake if this host is newer than wireVersion and lacks an adjacent step.
        if (localVersion > neg.value.wireVersion) {
          const chainCheck = checkCompatChainRange(neg.value.wireVersion, localVersion, compatSteps)
          if (!chainCheck.ok) {
            const compatError = createProtocolCompatError({
              code: 'COMPAT_STEP_MISSING',
              layer: 'e2ee',
              localVersion,
              remoteVersion: parsedCompat.value.protocolVersion,
              upgradeTarget: 'node',
              message: chainCheck.message,
              reason: `missing=${chainCheck.missingFrom}->${chainCheck.missingTo}`
            })
            deps.sendRelay(hubId, deviceId, channelId, {
              kind: 'e2ee.close',
              code: 4002,
              reason: 'compat step missing',
              compatError
            })
            return true
          }
        }

        const canonicalCaps = canonicalizeE2eeCapabilities(pathRes.value.effectiveCapabilities)
        const channelNegotiation: E2eeChannelNegotiation = {
          localVersion,
          remoteVersion: parsedCompat.value.protocolVersion,
          wireVersion: neg.value.wireVersion,
          effectiveCapabilities: canonicalCaps,
          maxFrameBytes: pathRes.value.effectiveMaxFrameBytes ?? localMaxFrameBytes
        }

        const respEph = generateX25519KeyPair()
        const respNonce = randomHex(32)
        const transcriptHash = computeE2eeTranscriptHash({
          version: 2,
          initiatorId: deviceId,
          initiatorPublicKey: payload.initiatorPublicKey,
          initiatorEphPublicKey: payload.ephPublicKey,
          initiatorNonce: payload.nonce,
          responderNodeId: deps.identity.nodeId,
          responderPublicKey: deps.identity.publicKey,
          responderEphPublicKey: respEph.publicKey,
          responderNonce: respNonce,
          initiatorKind: 'device',
          channelId,
          inviteId: payload.inviteId,
          canonicalHubKey,
          compatTag: COMPAT_PROTOCOL_TAG,
          wireVersion: channelNegotiation.wireVersion,
          maxFrameBytes: channelNegotiation.maxFrameBytes,
          effectiveCapabilities: channelNegotiation.effectiveCapabilities
        })
        const signature = signE2eeTranscript('responder', transcriptHash, deps.identity.secretKey)

        handshakes.set(mapKey, {
          hubId,
          canonicalHubKey,
          channelId,
          deviceId,
          deviceName: (payload.initiatorName ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 60) || 'Browser',
          publicKey: payload.initiatorPublicKey,
          initiatorEphPublicKey: payload.ephPublicKey,
          initiatorNonce: payload.nonce,
          responderEphSecretKey: respEph.secretKey,
          transcriptHash,
          negotiation: channelNegotiation,
          inviteId: payload.inviteId,
          action: payload.action ?? 'request',
          createdAtMs: nowMs
        })

        deps.sendRelay(hubId, deviceId, channelId, {
          kind: 'e2ee.resp',
          responderNodeId: deps.identity.nodeId,
          responderName: deps.getLocalName(),
          responderPublicKey: deps.identity.publicKey,
          ephPublicKey: respEph.publicKey,
          nonce: respNonce,
          signature,
          transcriptVersion: 2,
          canonicalHubKey,
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: localVersion,
          wireVersion: channelNegotiation.wireVersion,
          maxFrameBytes: channelNegotiation.maxFrameBytes,
          capabilities: [...channelNegotiation.effectiveCapabilities]
        })
        return true
      }

      if (payload.kind === 'e2ee.auth' && handshakes.has(mapKey)) {
        const hs = handshakes.get(mapKey)!
        handshakes.delete(mapKey)
        if (now() - hs.createdAtMs > handshakeTtlMs) {
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.close',
            code: 4001,
            reason: 'Handshake expired'
          })
          return true
        }

        if (!verifyE2eeTranscript('initiator', hs.transcriptHash, payload.signature, hs.publicKey)) {
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.close',
            code: 4001,
            reason: 'Invalid device transcript signature'
          })
          return true
        }

        const derived = deriveE2eeSessionKeys(
          'responder',
          hs.responderEphSecretKey,
          hs.initiatorEphPublicKey,
          hs.transcriptHash
        )
        if (!derived.ok) {
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.close',
            code: 4001,
            reason: derived.error.message
          })
          return true
        }

        const e2ee = createE2eeChannel({
          channelId,
          role: 'responder',
          sendKey: derived.value.sendKey,
          recvKey: derived.value.recvKey
        })

        // 1. Returning paired browser -> zero-cookie Ed25519 signature auto-authorize!
        if (deps.securityAudit?.isDeviceRevoked(hs.deviceId) && !hs.inviteId) {
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.state',
            state: 'revoked',
            reason: '浏览设备授权已被撤销'
          })
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.close',
            code: 4003,
            reason: 'Device revoked'
          })
          return true
        }
        const existingDevice = deps.devices.authorizePublicKey(hs.publicKey)
        if (isLiveTrustedDevice(existingDevice, hs.deviceId)) {
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.state',
            state: 'authorized'
          })
          openAuthorizedSession(
            hubId,
            channelId,
            hs.deviceId,
            hs.publicKey,
            e2ee,
            hs.negotiation
          )
          return true
        }

        // 2. Status check for unpaired/pending/denied browser
        const nowMs = now()
        if (hs.action === 'status') {
          const deniedAt = recentDenied.get(hs.deviceId)
          if (deniedAt && nowMs - deniedAt < 60_000) {
            recentDenied.delete(hs.deviceId)
            deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.state', state: 'denied' })
            return true
          }
          const waiting = [...awaitingApproval.values()].find(
            (item) => item.deviceId === hs.deviceId && item.expiresAtMs > nowMs && !item.decision
          )
          if (waiting) {
            // Never transmit plaintext 6-digit SAS code over Hub control frames.
            deps.sendRelay(hubId, fromId, channelId, {
              kind: 'e2ee.state',
              state: 'pending',
              expiresAtMs: waiting.expiresAtMs
            })
            return true
          }
          deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.state', state: 'unpaired' })
          return true
        }

        // 3. New #pair pairing request -> verify single-use inviteProof & hubId BEFORE binding deviceId!
        if (!hs.inviteId || !payload.inviteProof) {
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.state',
            state: 'unpaired',
            reason: '请扫描最新配对二维码或打开完整 #pair 配对链接'
          })
          return true
        }

        const verified = deps.verifyAndBindInvite({
          inviteId: hs.inviteId,
          hubId,
          deviceId: hs.deviceId,
          transcriptHash: hs.transcriptHash,
          inviteProof: payload.inviteProof
        })
        if (!verified) {
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.state',
            state: 'expired',
            reason: '配对码已过期或已被使用，请重新生成'
          })
          return true
        }

        const hubName = deps.getHubName(hubId)
        const expiresAtMs = nowMs + 120_000
        const requestId = `req_dev_${randomHex(8)}`
        const sasCode = derived.value.sasCode

        const waitEntry = {
          requestId,
          hubId,
          channelId,
          deviceId: hs.deviceId,
          publicKey: hs.publicKey,
          name: hs.deviceName,
          code: sasCode,
          expiresAtMs,
          e2ee
        }
        awaitingApproval.set(mapKey, waitEntry)

        // Never transmit plaintext 6-digit SAS code over Hub control frames;
        // both sides independently derive SAS from the verified v2 transcriptHash.
        deps.sendRelay(hubId, fromId, channelId, {
          kind: 'e2ee.state',
          state: 'pending',
          expiresAtMs
        })

        const boundInviteId = hs.inviteId
        deps.onQueueSasApproval({
          requestId,
          kind: 'device',
          peerId: hs.deviceId,
          publicKey: hs.publicKey,
          name: hs.deviceName,
          hubId,
          canonicalHubKey: hs.canonicalHubKey,
          hubName,
          channelId,
          code: sasCode,
          expiresAtMs,
          approve(expiresInDays?: number): boolean {
            const pendingEntry = awaitingApproval.get(mapKey)
            awaitingApproval.delete(mapKey)
            if (!pendingEntry || pendingEntry.requestId !== requestId || now() > expiresAtMs) {
              deps.consumeInvite(boundInviteId)
              deps.sendRelay(hubId, fromId, channelId, {
                kind: 'e2ee.state',
                state: 'expired',
                reason: '配对请求已过期，请重新生成'
              })
              return false
            }
            recentDenied.delete(hs.deviceId)
            // Register device in allowedClients BEFORE consuming the one-time invite so
            // hub/router syncNodePolicy does not evict this client with 4003 during promotion.
            deps.devices.approvePublicKey({
              publicKey: hs.publicKey,
              name: hs.deviceName,
              hubId,
              canonicalHubKey: hs.canonicalHubKey,
              hubName,
              ...(expiresInDays !== undefined ? { expiresInDays } : {})
            })
            deps.consumeInvite(boundInviteId)
            deps.onAuthPolicyChanged()
            openAuthorizedSession(hubId, channelId, hs.deviceId, hs.publicKey, e2ee, hs.negotiation)
            deps.sendRelay(hubId, fromId, channelId, {
              kind: 'e2ee.state',
              state: 'authorized'
            })
            return true
          },
          deny() {
            awaitingApproval.delete(mapKey)
            recentDenied.set(hs.deviceId, now())
            deps.consumeInvite(boundInviteId)
            deps.sendRelay(hubId, fromId, channelId, {
              kind: 'e2ee.state',
              state: 'denied',
              reason: '本机拒绝了该浏览设备的配对申请'
            })
          }
        })
        return true
      }

      if (payload.kind === 'e2ee.frame') {
        if (awaitingApproval.has(mapKey)) {
          // Unapproved pending channel sent an encrypted RPC frame before SAS approval -> block immediately!
          awaitingApproval.delete(mapKey)
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.close',
            code: 4003,
            reason: 'Pairing not yet approved'
          })
          return true
        }
        const session = activeSessions.get(mapKey)
        if (!session) return false
        if (deps.securityAudit?.isDeviceRevoked(session.deviceId)) {
          session.conn.trusted = false
          session.destroy(true, 4003, 'Device authorization revoked')
          return true
        }
        if (typeof payload.data !== 'string' && !session.negotiation.effectiveCapabilities.includes(BINARY_RELAY)) {
          session.destroy(true, 4002, 'Binary not negotiated')
          return true
        }
        if (session.direct?.route(payload.seq, payload.data)) return true
        if (session.direct?.duplicate(payload.seq)) return true
        const opened = session.e2ee.open(payload.seq, payload.data)
        if (!opened.ok) {
          session.destroy(true, 4002, opened.error.message)
          return true
        }
        if (session.direct?.control(opened.value)) return true
        void processDecryptedBrowserFrame(session, opened.value).catch((error) => {
          if (!session.closed) {
            session.destroy(
              true,
              4002,
              error instanceof Error && error.message ? 'frame handling failed' : 'internal error'
            )
          }
        })
        return true
      }

      if (payload.kind === 'e2ee.close') {
        handshakes.delete(mapKey)
        awaitingApproval.delete(mapKey)
        const session = activeSessions.get(mapKey)
        if (session) {
          if (session.direct?.healthy()) return true
          session.destroy(false)
          return true
        }
        return false
      }

      return false
    },

    handleClientOffline(hubId: string, clientId: string, channelId?: string): void {
      for (const [k, h] of [...handshakes]) {
        if (h.hubId === hubId && h.deviceId === clientId && (!channelId || h.channelId === channelId)) {
          handshakes.delete(k)
        }
      }
      for (const [k, s] of activeSessions) {
        if (s.hubId === hubId && s.deviceId === clientId && (!channelId || s.channelId === channelId)) {
          if (s.direct?.detach()) continue
          s.destroy(false)
          activeSessions.delete(k)
        }
      }
      for (const [k, w] of awaitingApproval) {
        if (w.hubId === hubId && w.deviceId === clientId && (!channelId || w.channelId === channelId)) {
          awaitingApproval.delete(k)
        }
      }
    },

    renewActiveDevices(): void {
      for (const session of activeSessions.values()) {
        if (session.helloCompleted && !session.closed) {
          deps.devices.touchActiveDevice?.(session.deviceId)
        }
      }
    },

    disconnectDevice(deviceId: string, closeCode = 4003): void {
      for (const [, session] of [...activeSessions]) {
        if (session.deviceId === deviceId) {
          // Immediately clear in-memory trust so any in-flight async RPC
          // fails closed on recheck before the socket close finishes (SEC-02).
          session.conn.trusted = false
          deps.bridge.onPermissionsChanged?.(session.conn)
          session.destroy(true, closeCode, 'Device authorization revoked')
        }
      }
      for (const [k, w] of [...awaitingApproval]) {
        if (w.deviceId === deviceId) {
          awaitingApproval.delete(k)
        }
      }
    },

    disconnectHub(hubId: string, closeCode = 4004, notifyRemote = false, transportLoss = false): void {
      for (const [k, h] of [...handshakes]) {
        if (h.hubId === hubId) handshakes.delete(k)
      }
      for (const [k, w] of [...awaitingApproval]) {
        if (w.hubId === hubId) awaitingApproval.delete(k)
      }
      for (const [, session] of [...activeSessions]) {
        if (session.hubId === hubId) {
          if (transportLoss && session.direct?.detach()) continue
          session.destroy(notifyRemote, closeCode, 'Hub disconnected')
        }
      }
    },

    closeAll(): void {
      handshakes.clear()
      awaitingApproval.clear()
      recentDenied.clear()
      for (const session of [...activeSessions.values()]) {
        session.destroy(false)
      }
      activeSessions.clear()
    }
  }
}
