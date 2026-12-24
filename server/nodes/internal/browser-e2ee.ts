import {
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
  DEFAULT_DEVICE_CAPABILITIES,
  DENY_ALL_DEVICE_CAPABILITIES,
  deriveE2eeSessionKeys,
  encodeFrame,
  encodeJsonFrame,
  encodePtyDataPayload,
  FRAME_KIND,
  FrameDecoder,
  generateX25519KeyPair,
  HelloParamsSchema,
  MAX_HUB_FRAME_BYTES, fitsRelayFrame, requiredRpcCapability,
  negotiateProtocol,
  nodeIdFromPublicKey,
  NON_RPC_AUTHZ_RULES,
  normalizeDeviceCapabilities,
  parseCompatHello,
  randomHex,
  resolveCompositeSubAction,
  RPC_METHOD,
  RPC_POLICIES,
  RpcRequestSchema,
  runCompatDown,
  runCompatUp,
  SERVER_CAPABILITIES,
  signE2eeTranscript,
  verifyE2eeTranscript,
  type AuthzContext,
  type AuthzDecision,
  type AuthzPort,
  type CompatSecurityFloor,
  type CompatStep,
  type DeviceCapabilities,
  type DeviceCapability,
  type E2eeChannel,
  type HarborError,
  type HubAuthorizedDevice,
  type HubEnvelopePayload,
  type ProtocolCompatError,
  type RpcMethod,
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
    readonly fullTrust?: boolean
    readonly expiresInDays?: number
    readonly multiHost?: boolean
    readonly capabilities?: Partial<Record<DeviceCapability, boolean>>
  }): HubAuthorizedDevice
  authorizePublicKey(publicKey: string): {
    readonly deviceId: string
    readonly publicKey: string
    readonly name: string
    readonly hubId?: string
    readonly hubName: string
    readonly multiHost: boolean
    readonly fullTrust?: boolean
    readonly capabilities?: DeviceCapabilities
    readonly maxExpiresAtMs?: number
    readonly graceExpiresAtMs?: number
  } | undefined
  touchActiveDevice?(deviceId: string, throttleMs?: number): boolean
  capabilities?(id: string): DeviceCapabilities
  setDeviceCapabilities?(id: string, caps: Partial<Record<DeviceCapability, boolean>>): boolean
  confirmDeviceTrust?(id: string, approvedAtMs: number): boolean
  setDeviceExpiry?(id: string, expiresInDays?: number): boolean
  multiHost(id: string): boolean
  setMultiHost(id: string, enabled: boolean): boolean
  decide?(
    id: string,
    allow: boolean,
    multiHost?: boolean,
    capabilities?: Partial<Record<DeviceCapability, boolean>>
  ): boolean
  confirmDeviceTrust?(id: string, approvedAtMs: number): boolean
  revoke(id: string): boolean
  sweep(): void
}

export interface BrowserVirtualConnection {
  readonly id: string
  readonly transport: 'ws'
  readonly clientKind: 'remote'
  readonly deviceId: string
  multiHost?: boolean
  fullTrust?: boolean
  deviceCapabilities?: DeviceCapabilities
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
    params: Record<string, unknown>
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
  approve(multiHost: boolean, capabilities?: Partial<Record<DeviceCapability, boolean>>, fullTrust?: boolean, expiresInDays?: number): boolean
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
  readonly identity: NodeIdentity
  readonly devices: HubDeviceStorePort
  readonly bridge: RemoteBrowserDispatcherBridge
  readonly authz?: AuthzPort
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
  const localCapabilities = deps.capabilities ?? SERVER_CAPABILITIES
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

  function fallbackFailClosedAuthz(ctx: AuthzContext): AuthzDecision {
    const { action, params, subject } = ctx
    const baseRule = Object.hasOwn(NON_RPC_AUTHZ_RULES, action)
      ? NON_RPC_AUTHZ_RULES[action as keyof typeof NON_RPC_AUTHZ_RULES]
      : Object.hasOwn(RPC_POLICIES, action)
        ? RPC_POLICIES[action as RpcMethod].authzRule
        : undefined
    if (!baseRule) {
      return { allowed: false, code: 'POLICY_MISSING', reason: `No policy for ${action}` }
    }
    const effectiveRule = baseRule.access === 'composite'
      ? resolveCompositeSubAction(action, params)?.rule
      : baseRule
    if (!effectiveRule) {
      return { allowed: false, code: 'POLICY_MISSING', reason: `Unknown sub-action for ${action}` }
    }
    if (action === RPC_METHOD.AGENT_HOOK) return { allowed: false, code: 'LOCAL_ONLY', reason: 'Agent hooks require a local hook connection' }
    if (subject.kind === 'remote_device' && subject.fullTrust === true && effectiveRule.access !== 'sync_tasks') {
      return { allowed: true, code: 'ALLOWED', reason: 'Confirmed personal device' }
    }
    if (effectiveRule.access === 'local_only') {
      return { allowed: false, code: 'LOCAL_ONLY', reason: 'Local access required', requiredCapability: 'local_only' }
    }
    if (effectiveRule.access === 'sync_tasks') {
      return { allowed: false, code: 'PEER_DENIED', reason: 'Peer-only action', requiredCapability: 'syncTasks' }
    }
    if (subject.kind !== 'remote_device') {
      return { allowed: false, code: 'POLICY_MISSING', reason: 'Unsupported subject' }
    }
    if (effectiveRule.requestsBypass) {
      return { allowed: false, code: 'BYPASS_DENIED', reason: 'Remote devices cannot enable bypass', requiredCapability: 'bypass' }
    }
    // Fail-closed fallback when AuthzPort is not injected (unit tests).
    const caps = normalizeDeviceCapabilities(subject.capabilities)
    if (effectiveRule.allOfCapabilities?.length) {
      const missing = effectiveRule.allOfCapabilities.find((cap) => !caps[cap])
      if (missing) {
        return {
          allowed: false,
          code: missing === 'multiHost' ? 'MULTI_HOST_DENIED' : 'CAPABILITY_DENIED',
          reason: `Missing required capability: ${missing}`,
          requiredCapability: missing
        }
      }
      return { allowed: true, code: 'ALLOWED', reason: 'Authorized' }
    }
    if (effectiveRule.anyOfCapabilities?.length) {
      if (effectiveRule.anyOfCapabilities.some((cap) => caps[cap])) {
        return { allowed: true, code: 'ALLOWED', reason: 'Authorized' }
      }
      return {
        allowed: false,
        code: 'CAPABILITY_DENIED',
        reason: `Requires one of capabilities: ${effectiveRule.anyOfCapabilities.join(', ')}`,
        requiredCapability: effectiveRule.capability ?? effectiveRule.anyOfCapabilities[0]
      }
    }
    if (effectiveRule.capability) {
      if (caps[effectiveRule.capability]) {
        return { allowed: true, code: 'ALLOWED', reason: 'Authorized' }
      }
      return {
        allowed: false,
        code: effectiveRule.capability === 'multiHost' ? 'MULTI_HOST_DENIED' : 'CAPABILITY_DENIED',
        reason: `Missing required capability: ${effectiveRule.capability}`,
        requiredCapability: effectiveRule.capability
      }
    }
    return { allowed: false, code: 'POLICY_MISSING', reason: `Incomplete capability rule for ${action}` }
  }

  function resolveLiveDeviceCapabilities(
    deviceId: string,
    fallbackMultiHost: boolean
  ): DeviceCapabilities {
    if (deps.devices.capabilities) {
      return normalizeDeviceCapabilities(deps.devices.capabilities(deviceId))
    }
    return normalizeDeviceCapabilities({
      ...DENY_ALL_DEVICE_CAPABILITIES,
      multiHost: fallbackMultiHost
    })
  }

  function authorizeRemote(
    session: ActiveBrowserSession,
    action: string,
    params?: Record<string, unknown>
  ): AuthzDecision {
    const ctx: AuthzContext = {
      subject: {
        kind: 'remote_device',
        deviceId: session.deviceId,
        fullTrust: session.conn.fullTrust === true,
        capabilities: session.conn.deviceCapabilities ?? DENY_ALL_DEVICE_CAPABILITIES
      },
      action,
      params
    }
    return deps.authz ? deps.authz.authorize(ctx) : fallbackFailClosedAuthz(ctx)
  }

  function openAuthorizedSession(
    hubId: string,
    channelId: string,
    deviceId: string,
    publicKey: string,
    initialCaps: DeviceCapabilities,
    fullTrust: boolean,
    e2ee: E2eeChannel,
    negotiation: E2eeChannelNegotiation
  ): ActiveBrowserSession {
    const mapKey = keyOf(hubId, deviceId, channelId)
    const prev = activeSessions.get(mapKey)
    if (prev) prev.destroy(false)

    const connId = `e2ee-dev-${deviceId.slice(0, 12)}-${channelId}`

    function sendWireBytes(rawFrame: Uint8Array): boolean {
      if (session.closed) return false
      const live = deps.devices.authorizePublicKey(publicKey)
      if (!live || live.fullTrust !== true) {
        session.conn.fullTrust = false
        session.conn.deviceCapabilities = DENY_ALL_DEVICE_CAPABILITIES
        session.destroy(true, 4003, 'Device trust expired or revoked')
        return false
      }
      if (!fitsRelayFrame(rawFrame.length, channelId, e2ee.lastSentSeq() + 1, negotiation.maxFrameBytes)) return false
      const sealed = e2ee.seal(rawFrame)
      return deps.sendRelay(hubId, deviceId, channelId, {
        kind: 'e2ee.frame',
        seq: sealed.seq,
        data: sealed.data
      })
    }

    const conn: BrowserVirtualConnection = {
      id: connId,
      transport: 'ws',
      clientKind: 'remote',
      deviceId,
      fullTrust,
      ...(initialCaps.multiHost ? { multiHost: true } : {}),
      deviceCapabilities: initialCaps,
      capabilities: negotiation.effectiveCapabilities,
      recheckAuthorization() {
        if (session.closed) {
          return createHarborError('UNAUTHORIZED', 'Device session closed')
        }
        if (deps.securityAudit?.isDeviceRevoked(deviceId)) {
          session.conn.fullTrust = false
          session.conn.deviceCapabilities = DENY_ALL_DEVICE_CAPABILITIES
          session.conn.multiHost = undefined
          return createHarborError('UNAUTHORIZED', 'Device authorization revoked')
        }
        const live = deps.devices.authorizePublicKey(publicKey)
        if (!live || live.fullTrust !== true) {
          session.conn.fullTrust = false
          session.conn.deviceCapabilities = DENY_ALL_DEVICE_CAPABILITIES
          session.conn.multiHost = undefined
          session.destroy(true, 4003, 'Device trust expired or revoked')
          return createHarborError('UNAUTHORIZED', 'Device trust expired or revoked')
        }
        const liveCaps = live.capabilities
          ? normalizeDeviceCapabilities(live.capabilities)
          : resolveLiveDeviceCapabilities(deviceId, live.multiHost)
        session.conn.fullTrust = live.fullTrust === true
        session.conn.deviceCapabilities = liveCaps
        session.conn.multiHost = liveCaps.multiHost ? true : undefined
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
        return sendWireBytes(encoded.value)
      },
      sendPtyData(sessionId, seq, fgPgid, data) {
        const payload = encodePtyDataPayload(sessionId, seq, fgPgid, data)
        const encoded = encodeFrame(FRAME_KIND.PTY_DATA, payload)
        if (!encoded.ok) return false
        return sendWireBytes(encoded.value)
      },
      close(reason = 'Closed') {
        session.destroy(true, 1000, reason)
      }
    }

    const session: ActiveBrowserSession = {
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

        if (frame.kind === FRAME_KIND.CTRL_RPC_REQ) {
          const json = decodeJsonPayload(frame.payload)
          const decodedReq = json.ok ? applyInboundCompat(json.value, session.negotiation) : null
          const parsedReq = RpcRequestSchema.safeParse(decodedReq)
          if (!parsedReq.success) {
            session.destroy(true, 4002, 'Invalid RPC request frame')
            return
          }
          const req = parsedReq.data
          const sendReply = (res: RpcResponse) => {
            if (session.closed) return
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
            let encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, outgoing)
            if (!encoded.ok || !fitsRelayFrame(encoded.value.length, session.channelId,
              session.e2ee.lastSentSeq() + 1, session.negotiation.maxFrameBytes)) {
              const fallback = applyOutboundCompat({
                id: res.id, error: createHarborError('BACKPRESSURE', 'Response exceeds relay frame limit')
              }, session.negotiation)
              encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, fallback)
              if (!encoded.ok || !fitsRelayFrame(encoded.value.length, session.channelId,
                session.e2ee.lastSentSeq() + 1, session.negotiation.maxFrameBytes)) {
                session.destroy(true, 4002, 'relay frame limit too small')
                return
              }
            }
            if (encoded.ok && !session.closed) {
              const sealed = session.e2ee.seal(encoded.value)
              deps.sendRelay(session.hubId, session.deviceId, session.channelId, {
                kind: 'e2ee.frame',
                seq: sealed.seq,
                data: sealed.data
              })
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
              upgradeTarget: compatHello.error.code === 'LEGACY_PRE_BASELINE' ? 'frontend' : compatHello.error.upgradeTarget
            }
            sendReply({
              id: req.id,
              error: createHarborError('INVALID_ARGUMENT', compatError.message, { compatError })
            })
            session.destroy(true, 4002, compatError.code === 'LEGACY_PRE_BASELINE' ? 'legacy pre-baseline' : 'protocol incompatible', compatError)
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
          if (deps.securityAudit?.isDeviceRevoked(session.deviceId)) {
            sendReply({
              id: req.id,
              error: createHarborError('UNAUTHORIZED', '浏览设备授权已失效或已被撤销')
            })
            session.destroy(true, 4003, 'Device revoked')
            return
          }
          const currentAuth = deps.devices.authorizePublicKey(session.publicKey)
          if (!currentAuth || currentAuth.fullTrust !== true) {
            sendReply({
              id: req.id,
              error: createHarborError('UNAUTHORIZED', '浏览设备授权已失效或已被撤销')
            })
            session.destroy(true, 4003, 'Device revoked')
            return
          }
          const liveCaps = currentAuth.capabilities
            ? normalizeDeviceCapabilities(currentAuth.capabilities)
            : resolveLiveDeviceCapabilities(session.deviceId, currentAuth.multiHost)
          session.conn.fullTrust = currentAuth.fullTrust === true
          session.conn.deviceCapabilities = liveCaps
          session.conn.multiHost = liveCaps.multiHost ? true : undefined
          if (session.helloCompleted || rpcNeg.value.wireVersion !== session.negotiation.wireVersion) {
            sendReply({ id: req.id, error: createHarborError('INVALID_ARGUMENT', 'Inconsistent or repeated RPC hello') })
            session.destroy(true, 4002, 'invalid hello')
            return
          }
          session.conn.capabilities = rpcNeg.value.effectiveCapabilities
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
              ...(liveCaps.multiHost ? { multiHost: true } : {}),
              bootId: deps.bridge.bootId,
              ...(session.conn.capabilities.includes('chat-attachments') ? { chatAttachments: true } : {}),
              serverTimeMs: now()
            }
          })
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
        if (!liveAuth || liveAuth.fullTrust !== true) {
          session.conn.fullTrust = false
          session.conn.deviceCapabilities = DENY_ALL_DEVICE_CAPABILITIES
          session.destroy(true, 4003, 'Device revoked')
          continue
        }
        session.conn.fullTrust = liveAuth.fullTrust === true

        // Slide 30-day expiry forward (throttled in device registry) while the paired session stays active
        deps.devices.touchActiveDevice?.(session.deviceId)

        // Refresh live persisted capabilities in case host changed or tightened them
        const refreshedCaps = deps.devices.capabilities
          ? normalizeDeviceCapabilities(deps.devices.capabilities(session.deviceId))
          : normalizeDeviceCapabilities({
              ...(session.conn.deviceCapabilities ?? DENY_ALL_DEVICE_CAPABILITIES),
              multiHost: deps.devices.multiHost(session.deviceId)
            })
        session.conn.deviceCapabilities = refreshedCaps
        session.conn.multiHost = refreshedCaps.multiHost ? true : undefined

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
            const result = deps.bridge.transferAttachment(session.conn.id, req.method, params)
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
                : '请使用已确认完整信任的个人工作台执行该管理操作'
            )
          })
          continue
        }

        const response = await deps.bridge.onRpcRequest(session.conn, req)
        sendReply(response)
        continue
      }

      if (!session.helloCompleted || !session.conn.capabilities.includes('binary-frames')) continue
      if (frame.kind === FRAME_KIND.PTY_FENCED_WRITE && !session.conn.capabilities.includes('fenced-write')) continue

      const liveFrameAuth = deps.devices.authorizePublicKey(session.publicKey)
      if (!liveFrameAuth || liveFrameAuth.fullTrust !== true) {
        session.conn.fullTrust = false
        session.conn.deviceCapabilities = DENY_ALL_DEVICE_CAPABILITIES
        session.destroy(true, 4003, 'Device trust expired or revoked')
        continue
      }
      deps.devices.touchActiveDevice?.(session.deviceId)

      const frameCaps = deps.devices.capabilities
        ? normalizeDeviceCapabilities(deps.devices.capabilities(session.deviceId))
        : normalizeDeviceCapabilities({
            ...(session.conn.deviceCapabilities ?? DENY_ALL_DEVICE_CAPABILITIES),
            multiHost: deps.devices.multiHost(session.deviceId)
          })
      session.conn.deviceCapabilities = frameCaps
      session.conn.multiHost = frameCaps.multiHost ? true : undefined

      if (frame.kind === FRAME_KIND.PTY_WRITE) {
        const decoded = decodePtyWritePayload(frame.payload)
        if (decoded.ok && authorizeRemote(session, 'pty.write', { sessionId: decoded.value.sessionId }).allowed) {
          deps.bridge.onPtyWrite(session.conn, decoded.value.sessionId, decoded.value.data)
        }
      } else if (frame.kind === FRAME_KIND.PTY_FENCED_WRITE) {
        const decoded = decodePtyFencedWritePayload(frame.payload)
        if (decoded.ok && authorizeRemote(session, 'pty.fencedWrite', { sessionId: decoded.value.sessionId }).allowed) {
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
    handleRelay(
      hubId: string,
      fromId: string,
      channelId: string,
      payload: HubEnvelopePayload
    ): boolean {
      const mapKey = keyOf(hubId, fromId, channelId)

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
            capabilities: payload.capabilities ?? [], maxFrameBytes: payload.maxFrameBytes
          },
          { layer: 'e2ee', localVersion }
        )
        if (!parsedCompat.ok) {
          const compatError: ProtocolCompatError = {
            ...parsedCompat.error,
            upgradeTarget: parsedCompat.error.code === 'LEGACY_PRE_BASELINE' ? 'frontend' : parsedCompat.error.upgradeTarget
          }
          deps.sendRelay(hubId, deviceId, channelId, {
            kind: 'e2ee.close',
            code: 4002,
            reason: compatError.code === 'LEGACY_PRE_BASELINE' ? 'legacy pre-baseline' : 'protocol incompatible',
            compatError
          })
          return true
        }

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

        const relayNeg = deps.getRelayNegotiation?.(hubId)
        const pathRes = computePathEffectiveCapabilities({
          layer: 'e2ee',
          localVersion,
          remoteVersion: parsedCompat.value.protocolVersion,
          localCapabilities,
          remoteCapabilities: parsedCompat.value.capabilities,
          ...(relayNeg?.effectiveCapabilities !== undefined
            ? { relayCapabilities: relayNeg.effectiveCapabilities }
            : {}),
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
        if (existingDevice?.fullTrust === true && !deps.securityAudit?.isDeviceRevoked(hs.deviceId)) {
          const existingCaps = existingDevice.capabilities
            ? normalizeDeviceCapabilities(existingDevice.capabilities)
            : resolveLiveDeviceCapabilities(hs.deviceId, existingDevice.multiHost)
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.state',
            state: 'authorized',
            multiHost: existingCaps.multiHost
          })
          openAuthorizedSession(
            hubId,
            channelId,
            hs.deviceId,
            hs.publicKey,
            existingCaps,
            existingDevice.fullTrust === true,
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
          approve(multiHost: boolean, capabilities?: Partial<Record<DeviceCapability, boolean>>, fullTrust?: boolean, expiresInDays?: number): boolean {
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
            const approvedCaps = capabilities !== undefined
              ? normalizeDeviceCapabilities(capabilities)
              : normalizeDeviceCapabilities({
                  ...DEFAULT_DEVICE_CAPABILITIES,
                  multiHost
                })
            // Register device in allowedClients BEFORE consuming the one-time invite so
            // hub/router syncNodePolicy does not evict this client with 4003 during promotion.
            deps.devices.approvePublicKey({
              publicKey: hs.publicKey,
              name: hs.deviceName,
              hubId,
              canonicalHubKey: hs.canonicalHubKey,
              hubName,
              fullTrust: fullTrust === true,
              ...(expiresInDays !== undefined ? { expiresInDays } : {}),
              multiHost: approvedCaps.multiHost,
              capabilities: approvedCaps
            })
            deps.consumeInvite(boundInviteId)
            deps.onAuthPolicyChanged()
            openAuthorizedSession(hubId, channelId, hs.deviceId, hs.publicKey, approvedCaps, fullTrust === true, e2ee, hs.negotiation)
            deps.sendRelay(hubId, fromId, channelId, {
              kind: 'e2ee.state',
              state: 'authorized',
              multiHost: approvedCaps.multiHost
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
          session.destroy(true, 4003, 'Device authorization revoked')
          return true
        }
        const opened = session.e2ee.open(payload.seq, payload.data)
        if (!opened.ok) {
          session.destroy(true, 4002, opened.error.message)
          return true
        }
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

    syncDeviceCapabilities(deviceId: string, _nextCaps: DeviceCapabilities): void {
      for (const session of [...activeSessions.values()]) {
        if (session.deviceId !== deviceId || session.closed) continue
        session.conn.fullTrust = false
        session.conn.deviceCapabilities = DENY_ALL_DEVICE_CAPABILITIES
        session.conn.multiHost = undefined
        deps.bridge.onPermissionsChanged?.(session.conn)
        session.destroy(true, 4003, 'Device trust requires reconfirmation')
      }
    },

    disconnectDevice(deviceId: string, closeCode = 4003): void {
      for (const [, session] of [...activeSessions]) {
        if (session.deviceId === deviceId) {
          // Immediately clear in-memory capabilities so any in-flight async RPC
          // fails closed on recheck before the socket close finishes (SEC-02).
          session.conn.fullTrust = false
          session.conn.deviceCapabilities = DENY_ALL_DEVICE_CAPABILITIES
          session.conn.multiHost = undefined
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

    disconnectHub(hubId: string, closeCode = 4004, notifyRemote = false): void {
      for (const [k, h] of [...handshakes]) {
        if (h.hubId === hubId) handshakes.delete(k)
      }
      for (const [k, w] of [...awaitingApproval]) {
        if (w.hubId === hubId) awaitingApproval.delete(k)
      }
      for (const [, session] of [...activeSessions]) {
        if (session.hubId === hubId) {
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
