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
  deriveE2eeSessionKeys,
  encodeFrame,
  encodeJsonFrame,
  encodePtyDataPayload,
  FRAME_KIND,
  FrameDecoder,
  generateX25519KeyPair,
  HelloParamsSchema,
  MAX_HUB_FRAME_BYTES,
  negotiateProtocol,
  nodeIdFromPublicKey,
  parseCompatHello,
  randomHex,
  RPC_METHOD,
  RPC_POLICIES,
  RpcRequestSchema,
  runCompatDown,
  runCompatUp,
  SERVER_CAPABILITIES,
  signE2eeTranscript,
  verifyE2eeTranscript,
  verifyInviteProof,
  type CompatSecurityFloor,
  type CompatStep,
  type E2eeChannel,
  type HubAuthorizedDevice,
  type HubEnvelopePayload,
  type ProtocolCompatError,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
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
    readonly hubName: string
    readonly multiHost?: boolean
  }): HubAuthorizedDevice
  authorizePublicKey(publicKey: string): {
    readonly deviceId: string
    readonly publicKey: string
    readonly name: string
    readonly hubId?: string
    readonly hubName: string
    readonly multiHost: boolean
  } | undefined
  multiHost(id: string): boolean
  setMultiHost(id: string, enabled: boolean): boolean
  decide?(id: string, allow: boolean, multiHost?: boolean): boolean
  revoke(id: string): boolean
  sweep(): void
}

export interface BrowserVirtualConnection {
  readonly id: string
  readonly transport: 'ws'
  readonly clientKind: 'remote'
  readonly deviceId: string
  multiHost?: boolean
  readonly capabilities: readonly string[]
  sendFrame(kind: import('@harbor/contracts').FrameKind, payload: Uint8Array): boolean
  sendEvent(event: ServerEvent): boolean
  sendPtyData(sessionId: string, seq: number, fgPgid: number, data: Uint8Array): boolean
  close(reason?: string): void
}

export interface RemoteBrowserDispatcherBridge {
  readonly bootId: string
  onConnect(conn: BrowserVirtualConnection): void
  onDisconnect(conn: BrowserVirtualConnection): void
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
  readonly hubName: string
  readonly channelId: string
  readonly code: string
  readonly expiresAtMs: number
  approve(multiHost: boolean): void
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
  readonly getLocalName: () => string
  readonly getHubName: (hubId: string) => string
  readonly verifyAndBindInvite: (inviteId: string, deviceId: string) => string | undefined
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

  function openAuthorizedSession(
    hubId: string,
    channelId: string,
    deviceId: string,
    publicKey: string,
    initialMultiHost: boolean,
    e2ee: E2eeChannel,
    negotiation: E2eeChannelNegotiation
  ): ActiveBrowserSession {
    const mapKey = keyOf(hubId, deviceId, channelId)
    const prev = activeSessions.get(mapKey)
    if (prev) prev.destroy(false)

    const connId = `e2ee-dev-${deviceId.slice(0, 12)}-${channelId}`

    function sendWireBytes(rawFrame: Uint8Array): boolean {
      if (session.closed) return false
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
      ...(initialMultiHost ? { multiHost: true } : {}),
      capabilities: negotiation.effectiveCapabilities,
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
            const encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, outgoing)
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
          if (!hello.success) {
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
          const currentAuth = deps.devices.authorizePublicKey(session.publicKey)
          if (!currentAuth) {
            sendReply({
              id: req.id,
              error: createHarborError('UNAUTHORIZED', '浏览设备授权已失效或已被撤销')
            })
            session.destroy(true, 4003, 'Device revoked')
            return
          }
          session.conn.multiHost = currentAuth.multiHost ? true : undefined
          if (!session.helloCompleted) {
            session.helloCompleted = true
            deps.bridge.onConnect(session.conn)
          }
          sendReply({
            id: req.id,
            result: {
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: session.negotiation.localVersion,
              wireVersion: session.negotiation.wireVersion,
              capabilities: [...session.negotiation.effectiveCapabilities],
              maxFrameBytes: session.negotiation.maxFrameBytes,
              authenticated: true,
              clientKind: 'remote',
              deviceId: session.deviceId,
              ...(currentAuth.multiHost ? { multiHost: true } : {}),
              bootId: deps.bridge.bootId,
              chatAttachments: true,
              serverTimeMs: Date.now()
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

        // Refresh live multiHost flag in case host toggled it
        session.conn.multiHost = deps.devices.multiHost(session.deviceId) ? true : undefined

        // Chunked chat attachment upload/read over E2EE channel (zero plaintext on Hub!)
        if (
          (req.method === 'attachment.upload' || req.method === 'attachment.read') &&
          deps.bridge.transferAttachment
        ) {
          try {
            const params =
              req.params && typeof req.params === 'object' && !Array.isArray(req.params)
                ? (req.params as Record<string, unknown>)
                : {}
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

        // Enforce local-only RPC policy for remote E2EE browsers!
        const policy = Object.prototype.hasOwnProperty.call(RPC_POLICIES, req.method)
          ? RPC_POLICIES[req.method as RpcMethod]
          : undefined
        const allowMultiHostNodeCall =
          session.conn.multiHost === true &&
          (req.method === RPC_METHOD.NODE_STATUS || req.method === RPC_METHOD.NODE_CALL)
        if (policy?.permission === 'local' && !allowMultiHostNodeCall) {
          sendReply({
            id: req.id,
            error: createHarborError('UNAUTHORIZED', '请在本机电脑执行该管理操作')
          })
          continue
        }

        const response = await deps.bridge.onRpcRequest(session.conn, req)
        sendReply(response)
        continue
      }

      if (!session.helloCompleted) continue

      if (frame.kind === FRAME_KIND.PTY_WRITE) {
        const decoded = decodePtyWritePayload(frame.payload)
        if (decoded.ok) deps.bridge.onPtyWrite(session.conn, decoded.value.sessionId, decoded.value.data)
      } else if (frame.kind === FRAME_KIND.PTY_FENCED_WRITE) {
        const decoded = decodePtyFencedWritePayload(frame.payload)
        if (decoded.ok) {
          deps.bridge.onPtyFencedWrite(
            session.conn,
            decoded.value.sessionId,
            decoded.value.expectedFgPgid,
            decoded.value.data
          )
        }
      } else if (frame.kind === FRAME_KIND.PTY_FLOW) {
        const decoded = decodePtyFlowPayload(frame.payload)
        if (decoded.ok) deps.bridge.onPtyFlow(session.conn, decoded.value.sessionId, decoded.value.action)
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

        const parsedCompat = parseCompatHello(
          {
            compatTag: payload.compatTag,
            protocolVersion: payload.protocolVersion,
            capabilities: payload.capabilities ?? []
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
          remoteMaxFrameBytes: localMaxFrameBytes,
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
          initiatorId: deviceId,
          initiatorPublicKey: payload.initiatorPublicKey,
          initiatorEphPublicKey: payload.ephPublicKey,
          initiatorNonce: payload.nonce,
          responderNodeId: deps.identity.nodeId,
          responderPublicKey: deps.identity.publicKey,
          responderEphPublicKey: respEph.publicKey,
          responderNonce: respNonce,
          compatTag: COMPAT_PROTOCOL_TAG,
          wireVersion: channelNegotiation.wireVersion,
          effectiveCapabilities: channelNegotiation.effectiveCapabilities
        })
        const signature = signE2eeTranscript('responder', transcriptHash, deps.identity.secretKey)

        handshakes.set(mapKey, {
          hubId,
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
          action: payload.action ?? 'request'
        })

        deps.sendRelay(hubId, deviceId, channelId, {
          kind: 'e2ee.resp',
          responderNodeId: deps.identity.nodeId,
          responderName: deps.getLocalName(),
          responderPublicKey: deps.identity.publicKey,
          ephPublicKey: respEph.publicKey,
          nonce: respNonce,
          signature,
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: localVersion,
          wireVersion: channelNegotiation.wireVersion,
          capabilities: [...channelNegotiation.effectiveCapabilities]
        })
        return true
      }

      if (payload.kind === 'e2ee.auth' && handshakes.has(mapKey)) {
        const hs = handshakes.get(mapKey)!
        handshakes.delete(mapKey)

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
        const existingDevice = deps.devices.authorizePublicKey(hs.publicKey)
        if (existingDevice) {
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.state',
            state: 'authorized',
            multiHost: existingDevice.multiHost
          })
          openAuthorizedSession(
            hubId,
            channelId,
            hs.deviceId,
            hs.publicKey,
            existingDevice.multiHost,
            e2ee,
            hs.negotiation
          )
          return true
        }

        // 2. Status check for unpaired/pending/denied browser
        const nowMs = Date.now()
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
            deps.sendRelay(hubId, fromId, channelId, {
              kind: 'e2ee.state',
              state: 'pending',
              code: waiting.code,
              expiresAtMs: waiting.expiresAtMs
            })
            return true
          }
          deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.state', state: 'unpaired' })
          return true
        }

        // 3. New #pair pairing request -> verify single-use inviteProof & queue 6-digit SAS!
        if (!hs.inviteId || !payload.inviteProof) {
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.state',
            state: 'unpaired',
            reason: '请扫描最新配对二维码或打开完整 #pair 配对链接'
          })
          return true
        }

        const inviteSecret = deps.verifyAndBindInvite(hs.inviteId, hs.deviceId)
        if (!inviteSecret || !verifyInviteProof(payload.inviteProof, inviteSecret, hs.transcriptHash)) {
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

        deps.sendRelay(hubId, fromId, channelId, {
          kind: 'e2ee.state',
          state: 'pending',
          code: sasCode,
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
          hubName,
          channelId,
          code: sasCode,
          expiresAtMs,
          approve(multiHost: boolean) {
            awaitingApproval.delete(mapKey)
            recentDenied.delete(hs.deviceId)
            deps.consumeInvite(boundInviteId)
            deps.devices.approvePublicKey({
              publicKey: hs.publicKey,
              name: hs.deviceName,
              hubId,
              hubName,
              multiHost
            })
            deps.onAuthPolicyChanged()
            openAuthorizedSession(hubId, channelId, hs.deviceId, hs.publicKey, multiHost, e2ee, hs.negotiation)
            deps.sendRelay(hubId, fromId, channelId, {
              kind: 'e2ee.state',
              state: 'authorized',
              multiHost
            })
          },
          deny() {
            awaitingApproval.delete(mapKey)
            recentDenied.set(hs.deviceId, Date.now())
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

    disconnectDevice(deviceId: string, closeCode = 4003): void {
      for (const [, session] of [...activeSessions]) {
        if (session.deviceId === deviceId) {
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
