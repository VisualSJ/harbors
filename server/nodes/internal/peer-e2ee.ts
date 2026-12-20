import {
  canonicalizeE2eeCapabilities,
  checkCompatChainRange,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  COMPAT_STEPS,
  computeE2eeTranscriptHash,
  computeInviteProof,
  computePathEffectiveCapabilities,
  createE2eeChannel,
  createProtocolCompatError,
  deriveE2eeSessionKeys,
  generateX25519KeyPair,
  MAX_HUB_FRAME_BYTES,
  negotiateProtocol,
  NODE_CAPABILITIES,
  nodeIdFromPublicKey,
  NodeOperation,
  parseCompatHello,
  randomHex,
  runCompatDown,
  runCompatUp,
  signE2eeTranscript,
  verifyE2eeTranscript,
  verifyInviteProof,
  type CompatSecurityFloor,
  type CompatStep,
  type E2eeChannel,
  type HubEnvelopePayload,
  type ProtocolCompatError
} from '@harbor/contracts'
import type { NodeIdentity } from './identity.js'

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export interface PeerPermissionsPayload {
  readonly name: string
  readonly pairingVersion: 2
  readonly grant: 'none'
  readonly workbench: boolean
  readonly syncTasks: boolean
}

type EncryptedPeerWireMessage =
  | ({ readonly type: 'hello' } & PeerPermissionsPayload)
  | ({ readonly type: 'changed'; readonly topic?: 'tasks' | 'settings' | 'catalog' } & PeerPermissionsPayload)
  | { readonly type: 'request'; readonly id: number; readonly input: unknown }
  | { readonly type: 'response'; readonly id: number; readonly ok: boolean; readonly result?: unknown; readonly error?: string }
  | { readonly type: 'stream'; readonly channel: string; readonly data: unknown }
  | { readonly type: 'release'; readonly channel?: string }

export interface PeerRouteNegotiation {
  readonly localVersion: number
  readonly remoteVersion: number
  readonly wireVersion: number
  readonly effectiveCapabilities: readonly string[]
  readonly maxFrameBytes: number
}

export interface PeerRouteLink {
  readonly hubId: string
  readonly channelId: string
  readonly peerNodeId: string
  readonly peerPublicKey: string
  readonly negotiation?: PeerRouteNegotiation
  name?: string
  workbench: boolean
  syncTasks: boolean
  supportsControl: boolean
  isReady(): boolean
  sendPermissions(type: 'hello' | 'changed', perms: PeerPermissionsPayload, topic?: 'tasks' | 'settings' | 'catalog'): boolean
  sendStream(channel: string, data: unknown): boolean
  sendRelease(channel?: string): boolean
  call(input: NodeOperation): Promise<unknown>
  close(code?: number, reason?: string): void
}

export interface PendingSasApproval {
  readonly requestId: string
  readonly kind: 'node'
  readonly peerId: string
  readonly publicKey: string
  readonly name: string
  readonly hubId: string
  readonly channelId: string
  readonly code: string
  readonly expiresAtMs: number
  approve(): void
  deny(): void
}

export interface PeerHandshakeManagerDeps {
  readonly identity: NodeIdentity
  readonly sendRelay: (hubId: string, toId: string, channelId: string, payload: HubEnvelopePayload) => boolean
  readonly getKnownPeer: (nodeId: string) => {
    readonly nodeId: string
    readonly publicKey?: string
    readonly paused?: boolean
    readonly allowWorkbench?: boolean
    readonly syncTasks?: boolean
  } | undefined
  readonly getLocalPermissions: (peerNodeId: string) => PeerPermissionsPayload
  readonly consumeInviteSecret: (inviteId: string) => string | undefined
  readonly onAutoPairWithInvite: (peerNodeId: string, peerPublicKey: string, peerName?: string) => void
  readonly onQueueSasApproval: (pending: PendingSasApproval) => void
  readonly onRouteEstablished: (route: PeerRouteLink) => void
  readonly onRouteUpdated: (route: PeerRouteLink, topic?: 'tasks' | 'settings' | 'catalog') => void
  readonly onRouteClosed: (route: PeerRouteLink) => void
  readonly onExecuteRequest: (peerNodeId: string, input: NodeOperation) => Promise<unknown>
  readonly onStreamPacket: (peerNodeId: string, channel: string, data: unknown) => void
  readonly onReleaseChannel: (peerNodeId: string, channel?: string) => void
  readonly getRelayNegotiation?: (hubId: string) => {
    readonly effectiveCapabilities?: readonly string[]
    readonly maxFrameBytes?: number
  } | undefined
  readonly protocolVersion?: number
  readonly capabilities?: readonly string[]
  readonly maxFrameBytes?: number
  readonly securityFloor?: CompatSecurityFloor
  readonly compatSteps?: readonly CompatStep<any, any>[]
  readonly onCompatError?: (peerNodeId: string, error: ProtocolCompatError) => void
}

interface OutboundDial {
  readonly hubId: string
  readonly channelId: string
  readonly targetNodeId: string
  readonly ephSecretKey: string
  readonly ephPublicKey: string
  readonly nonce: string
  readonly inviteId?: string
  readonly oneTimeSecret?: string
  sasCode?: string
  negotiation?: PeerRouteNegotiation
  readonly timer: ReturnType<typeof setTimeout>
  readonly resolve: (route: PeerRouteLink) => void
  readonly reject: (error: Error) => void
}

interface InboundPendingHandshake {
  readonly hubId: string
  readonly channelId: string
  readonly initiatorNodeId: string
  readonly initiatorName?: string
  readonly initiatorPublicKey: string
  readonly initiatorEphPublicKey: string
  readonly initiatorNonce: string
  readonly responderEphSecretKey: string
  readonly responderEphPublicKey: string
  readonly responderNonce: string
  readonly transcriptHash: string
  readonly negotiation: PeerRouteNegotiation
  readonly inviteId?: string
  readonly createdAtMs: number
}

export function createPeerHandshakeManager(deps: PeerHandshakeManagerDeps) {
  const outboundDials = new Map<string, OutboundDial>()
  const inboundHandshakes = new Map<string, InboundPendingHandshake>()
  const activeChannels = new Map<string, {
    readonly channel: E2eeChannel
    readonly link: PeerRouteLink
    readonly handleWire: (msg: EncryptedPeerWireMessage) => void
    readonly destroy: (notifyRemote: boolean, code?: number, reason?: string) => void
  }>()

  const keyOf = (hubId: string, peerId: string, channelId: string) => `${hubId}:${peerId}:${channelId}`

  const localVersion = deps.protocolVersion ?? COMPAT_PROTOCOL_VERSION
  const localCapabilities = deps.capabilities ?? NODE_CAPABILITIES
  const localMaxFrameBytes = Math.min(deps.maxFrameBytes ?? MAX_HUB_FRAME_BYTES, MAX_HUB_FRAME_BYTES)
  const compatSteps = deps.compatSteps ?? COMPAT_STEPS

  function createCompatError(message: string, compatError: ProtocolCompatError): Error & { compatError: ProtocolCompatError } {
    return Object.assign(new Error(message), { compatError })
  }

  function applyOutboundCompat<T>(value: T, neg: PeerRouteNegotiation): T {
    if (neg.localVersion === neg.wireVersion) return value
    return runCompatDown<T>(value, neg.localVersion, neg.wireVersion, compatSteps)
  }

  function applyInboundCompat<T>(value: T, neg: PeerRouteNegotiation): T {
    if (neg.localVersion === neg.wireVersion) return value
    return runCompatUp<T>(value, neg.wireVersion, neg.localVersion, compatSteps)
  }

  function activateRoute(
    hubId: string,
    channelId: string,
    peerNodeId: string,
    peerPublicKey: string,
    peerInitialName: string | undefined,
    e2ee: E2eeChannel,
    negotiation: PeerRouteNegotiation,
    onReadyOnce?: (link: PeerRouteLink) => void
  ): PeerRouteLink {
    const mapKey = keyOf(hubId, peerNodeId, channelId)
    let closed = false
    let ready = true
    let helloReceived = false
    let nextReqId = 1
    const pendingCalls = new Map<
      number,
      {
        readonly resolve: (val: unknown) => void
        readonly reject: (err: Error) => void
        readonly timer: ReturnType<typeof setTimeout>
      }
    >()

    function sendEncrypted(msg: EncryptedPeerWireMessage): boolean {
      if (closed) return false
      let outgoing: EncryptedPeerWireMessage
      try {
        outgoing = applyOutboundCompat(msg, negotiation)
      } catch (error) {
        const compatError = createProtocolCompatError({
          code: 'COMPAT_STEP_MISSING',
          layer: 'peer',
          localVersion: negotiation.localVersion,
          remoteVersion: negotiation.remoteVersion,
          upgradeTarget: 'local',
          message: error instanceof Error ? error.message : 'Outbound peer compat transform failed'
        })
        deps.onCompatError?.(peerNodeId, compatError)
        destroy(true, 4002, 'compat transform failed', compatError)
        return false
      }
      const bytes = utf8Encoder.encode(JSON.stringify(outgoing))
      const sealed = e2ee.seal(bytes)
      return deps.sendRelay(hubId, peerNodeId, channelId, {
        kind: 'e2ee.frame',
        seq: sealed.seq,
        data: sealed.data
      })
    }

    const link: PeerRouteLink = {
      hubId,
      channelId,
      peerNodeId,
      peerPublicKey,
      negotiation,
      name: peerInitialName,
      workbench: false,
      syncTasks: false,
      supportsControl: true,
      isReady: () => ready && !closed,
      sendPermissions(type, perms, topic) {
        return sendEncrypted(
          type === 'hello'
            ? { type: 'hello', ...perms }
            : { type: 'changed', ...(topic ? { topic } : {}), ...perms }
        )
      },
      sendStream(channel, data) {
        return sendEncrypted({ type: 'stream', channel, data })
      },
      sendRelease(channel) {
        return sendEncrypted({ type: 'release', ...(channel ? { channel } : {}) })
      },
      call(input: NodeOperation): Promise<unknown> {
        if (closed) return Promise.reject(new Error('节点离线'))
        const id = nextReqId++
        const timeoutMs =
          input.op === 'delegate' ? 185_000 : input.op === 'workbench' ? 65_000 : 15_000
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (pendingCalls.delete(id)) {
              reject(new Error('节点请求超时'))
            }
          }, timeoutMs)
          timer.unref()
          pendingCalls.set(id, { resolve, reject, timer })
          if (!sendEncrypted({ type: 'request', id, input })) {
            clearTimeout(timer)
            pendingCalls.delete(id)
            reject(new Error('节点连接已断开'))
          }
        })
      },
      close(code = 1000, reason = 'Closed') {
        destroy(true, code, reason)
      }
    }

    function destroy(
      notifyRemote: boolean,
      code = 1000,
      reason = 'Closed',
      compatError?: ProtocolCompatError
    ): void {
      if (closed) return
      closed = true
      activeChannels.delete(mapKey)
      for (const item of pendingCalls.values()) {
        clearTimeout(item.timer)
        item.reject(new Error('节点连接已断开'))
      }
      pendingCalls.clear()
      if (notifyRemote) {
        deps.sendRelay(hubId, peerNodeId, channelId, {
          kind: 'e2ee.close',
          code,
          reason,
          ...(compatError ? { compatError } : {})
        })
      }
      if (ready) {
        deps.onRouteClosed(link)
      }
    }

    function handleWire(msg: EncryptedPeerWireMessage): void {
      if (closed) return
      switch (msg.type) {
        case 'hello': {
          link.name = msg.name || link.name
          link.supportsControl = msg.pairingVersion === 2
          link.workbench = link.supportsControl && msg.workbench === true
          link.syncTasks = link.workbench && msg.syncTasks === true
          const firstHello = !helloReceived
          helloReceived = true
          deps.onRouteUpdated(link)
          if (firstHello) {
            onReadyOnce?.(link)
          }
          return
        }
        case 'changed': {
          link.name = msg.name || link.name
          link.supportsControl = msg.pairingVersion === 2
          link.workbench = link.supportsControl && msg.workbench === true
          link.syncTasks = link.workbench && msg.syncTasks === true
          deps.onRouteUpdated(link, msg.topic)
          return
        }
        case 'stream':
          deps.onStreamPacket(peerNodeId, msg.channel, msg.data)
          return
        case 'release':
          deps.onReleaseChannel(peerNodeId, msg.channel)
          return
        case 'request': {
          const parsed = NodeOperation.safeParse(msg.input)
          if (!parsed.success) {
            sendEncrypted({ type: 'response', id: msg.id, ok: false, error: '无效的节点请求参数' })
            return
          }
          void deps
            .onExecuteRequest(peerNodeId, parsed.data)
            .then((result) => {
              sendEncrypted({ type: 'response', id: msg.id, ok: true, result })
            })
            .catch((error) => {
              sendEncrypted({
                type: 'response',
                id: msg.id,
                ok: false,
                error: error instanceof Error && error.message ? error.message : '操作未允许'
              })
            })
          return
        }
        case 'response': {
          const pending = pendingCalls.get(msg.id)
          if (!pending) return
          clearTimeout(pending.timer)
          pendingCalls.delete(msg.id)
          if (msg.ok) pending.resolve(msg.result)
          else pending.reject(new Error(msg.error || '远程节点拒绝请求'))
          return
        }
      }
    }

    activeChannels.set(mapKey, {
      channel: e2ee,
      link,
      handleWire: (rawMsg) => {
        const msg = applyInboundCompat(rawMsg, negotiation)
        handleWire(msg)
      },
      destroy
    })
    deps.onRouteEstablished(link)
    link.sendPermissions('hello', deps.getLocalPermissions(peerNodeId))
    return link
  }

  return {
    initiatePeerChannel(input: {
      readonly hubId: string
      readonly targetNodeId: string
      readonly localName: string
      readonly inviteId?: string
      readonly oneTimeSecret?: string
      readonly timeoutMs?: number
    }): Promise<PeerRouteLink> {
      const channelId = `np_${randomHex(12)}`
      const eph = generateX25519KeyPair()
      const nonce = randomHex(32)
      const mapKey = keyOf(input.hubId, input.targetNodeId, channelId)

      return new Promise<PeerRouteLink>((resolve, reject) => {
        const timer = setTimeout(() => {
          outboundDials.delete(mapKey)
          reject(new Error('连接失败，请核对节点身份、Hub 状态与邀请有效期'))
        }, input.timeoutMs ?? 8000)
        timer.unref()

        outboundDials.set(mapKey, {
          hubId: input.hubId,
          channelId,
          targetNodeId: input.targetNodeId,
          ephSecretKey: eph.secretKey,
          ephPublicKey: eph.publicKey,
          nonce,
          inviteId: input.inviteId,
          oneTimeSecret: input.oneTimeSecret,
          timer,
          resolve,
          reject
        })

        const sent = deps.sendRelay(input.hubId, input.targetNodeId, channelId, {
          kind: 'e2ee.init',
          initiatorKind: 'node',
          initiatorName: input.localName,
          initiatorPublicKey: deps.identity.publicKey,
          ephPublicKey: eph.publicKey,
          nonce,
          ...(input.inviteId ? { inviteId: input.inviteId } : {}),
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: localVersion,
          capabilities: [...localCapabilities]
        })
        if (!sent) {
          clearTimeout(timer)
          outboundDials.delete(mapKey)
          reject(new Error('Hub 未连接，无法发起节点握手'))
        }
      })
    },

    handleRelay(
      hubId: string,
      fromId: string,
      channelId: string,
      payload: HubEnvelopePayload
    ): void {
      const mapKey = keyOf(hubId, fromId, channelId)

      if (payload.kind === 'e2ee.init' && payload.initiatorKind === 'node') {
        let derivedPeerId: string
        try {
          derivedPeerId = nodeIdFromPublicKey(payload.initiatorPublicKey)
        } catch {
          return
        }
        if (derivedPeerId !== fromId || derivedPeerId === deps.identity.nodeId) return

        const known = deps.getKnownPeer(fromId)
        if (known?.paused) {
          deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.close', code: 4004, reason: 'Peer paused' })
          return
        }
        if (known?.publicKey && known.publicKey !== payload.initiatorPublicKey) {
          deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.close', code: 4003, reason: 'Public key mismatch' })
          return
        }

        const parsedCompat = parseCompatHello(
          {
            compatTag: payload.compatTag,
            protocolVersion: payload.protocolVersion,
            capabilities: payload.capabilities ?? []
          },
          { layer: 'peer', localVersion }
        )
        if (!parsedCompat.ok) {
          deps.onCompatError?.(fromId, parsedCompat.error)
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.close',
            code: 4002,
            reason: parsedCompat.error.code === 'LEGACY_PRE_BASELINE' ? 'legacy pre-baseline' : 'protocol incompatible',
            compatError: parsedCompat.error
          })
          return
        }

        const neg = negotiateProtocol({
          layer: 'peer',
          localVersion,
          remoteVersion: parsedCompat.value.protocolVersion,
          localCapabilities,
          remoteCapabilities: parsedCompat.value.capabilities,
          securityFloor: deps.securityFloor
        })
        if (!neg.ok) {
          deps.onCompatError?.(fromId, neg.error)
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.close',
            code: 4002,
            reason: 'protocol incompatible',
            compatError: neg.error
          })
          return
        }

        const relayNeg = deps.getRelayNegotiation?.(hubId)
        const pathRes = computePathEffectiveCapabilities({
          layer: 'peer',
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
          deps.onCompatError?.(fromId, pathRes.error)
          deps.sendRelay(hubId, fromId, channelId, {
            kind: 'e2ee.close',
            code: 4002,
            reason: 'path incompatible',
            compatError: pathRes.error
          })
          return
        }

        if (localVersion > neg.value.wireVersion) {
          const chainCheck = checkCompatChainRange(neg.value.wireVersion, localVersion, compatSteps)
          if (!chainCheck.ok) {
            const compatError = createProtocolCompatError({
              code: 'COMPAT_STEP_MISSING',
              layer: 'peer',
              localVersion,
              remoteVersion: parsedCompat.value.protocolVersion,
              upgradeTarget: 'local',
              message: chainCheck.message,
              reason: `missing=${chainCheck.missingFrom}->${chainCheck.missingTo}`
            })
            deps.onCompatError?.(fromId, compatError)
            deps.sendRelay(hubId, fromId, channelId, {
              kind: 'e2ee.close',
              code: 4002,
              reason: 'compat step missing',
              compatError
            })
            return
          }
        }

        const canonicalCaps = canonicalizeE2eeCapabilities(pathRes.value.effectiveCapabilities)
        const negotiation: PeerRouteNegotiation = {
          localVersion,
          remoteVersion: parsedCompat.value.protocolVersion,
          wireVersion: neg.value.wireVersion,
          effectiveCapabilities: canonicalCaps,
          maxFrameBytes: pathRes.value.effectiveMaxFrameBytes ?? localMaxFrameBytes
        }

        const respEph = generateX25519KeyPair()
        const respNonce = randomHex(32)
        const transcriptHash = computeE2eeTranscriptHash({
          initiatorId: fromId,
          initiatorPublicKey: payload.initiatorPublicKey,
          initiatorEphPublicKey: payload.ephPublicKey,
          initiatorNonce: payload.nonce,
          responderNodeId: deps.identity.nodeId,
          responderPublicKey: deps.identity.publicKey,
          responderEphPublicKey: respEph.publicKey,
          responderNonce: respNonce,
          compatTag: COMPAT_PROTOCOL_TAG,
          wireVersion: negotiation.wireVersion,
          effectiveCapabilities: negotiation.effectiveCapabilities
        })
        const signature = signE2eeTranscript('responder', transcriptHash, deps.identity.secretKey)

        inboundHandshakes.set(mapKey, {
          hubId,
          channelId,
          initiatorNodeId: fromId,
          initiatorName: payload.initiatorName,
          initiatorPublicKey: payload.initiatorPublicKey,
          initiatorEphPublicKey: payload.ephPublicKey,
          initiatorNonce: payload.nonce,
          responderEphSecretKey: respEph.secretKey,
          responderEphPublicKey: respEph.publicKey,
          responderNonce: respNonce,
          transcriptHash,
          negotiation,
          inviteId: payload.inviteId,
          createdAtMs: Date.now()
        })

        deps.sendRelay(hubId, fromId, channelId, {
          kind: 'e2ee.resp',
          responderNodeId: deps.identity.nodeId,
          responderName: deps.getLocalPermissions(fromId).name,
          responderPublicKey: deps.identity.publicKey,
          ephPublicKey: respEph.publicKey,
          nonce: respNonce,
          signature,
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: localVersion,
          wireVersion: negotiation.wireVersion,
          capabilities: [...negotiation.effectiveCapabilities]
        })
        return
      }

      if (payload.kind === 'e2ee.resp') {
        const dial = outboundDials.get(mapKey)
        if (!dial) return
        let responderId: string
        try {
          responderId = nodeIdFromPublicKey(payload.responderPublicKey)
        } catch {
          clearTimeout(dial.timer)
          outboundDials.delete(mapKey)
          dial.reject(new Error('目标节点公钥无效'))
          return
        }
        const known = deps.getKnownPeer(dial.targetNodeId)
        if (
          responderId !== dial.targetNodeId ||
          payload.responderNodeId !== dial.targetNodeId ||
          (known?.publicKey && known.publicKey !== payload.responderPublicKey)
        ) {
          clearTimeout(dial.timer)
          outboundDials.delete(mapKey)
          dial.reject(new Error('目标节点身份指纹不匹配，已阻断疑似中间人连接'))
          return
        }

        const parsedRespCompat = parseCompatHello(
          {
            compatTag: payload.compatTag,
            protocolVersion: payload.protocolVersion,
            capabilities: payload.capabilities ?? []
          },
          { layer: 'peer', localVersion }
        )
        if (!parsedRespCompat.ok) {
          clearTimeout(dial.timer)
          outboundDials.delete(mapKey)
          deps.onCompatError?.(dial.targetNodeId, parsedRespCompat.error)
          dial.reject(createCompatError(parsedRespCompat.error.message, parsedRespCompat.error))
          return
        }

        const respNeg = negotiateProtocol({
          layer: 'peer',
          localVersion,
          remoteVersion: parsedRespCompat.value.protocolVersion,
          localCapabilities,
          remoteCapabilities: parsedRespCompat.value.capabilities,
          securityFloor: deps.securityFloor
        })
        if (!respNeg.ok) {
          clearTimeout(dial.timer)
          outboundDials.delete(mapKey)
          deps.onCompatError?.(dial.targetNodeId, respNeg.error)
          dial.reject(createCompatError(respNeg.error.message, respNeg.error))
          return
        }

        const relayNeg = deps.getRelayNegotiation?.(hubId)
        const pathRes = computePathEffectiveCapabilities({
          layer: 'peer',
          localVersion,
          remoteVersion: parsedRespCompat.value.protocolVersion,
          localCapabilities,
          remoteCapabilities: parsedRespCompat.value.capabilities,
          ...(relayNeg?.effectiveCapabilities !== undefined
            ? { relayCapabilities: relayNeg.effectiveCapabilities }
            : {}),
          localMaxFrameBytes,
          remoteMaxFrameBytes: localMaxFrameBytes,
          ...(relayNeg?.maxFrameBytes !== undefined ? { relayMaxFrameBytes: relayNeg.maxFrameBytes } : {})
        })
        if (!pathRes.ok) {
          clearTimeout(dial.timer)
          outboundDials.delete(mapKey)
          deps.onCompatError?.(dial.targetNodeId, pathRes.error)
          dial.reject(createCompatError(pathRes.error.message, pathRes.error))
          return
        }

        if (localVersion > respNeg.value.wireVersion) {
          const chainCheck = checkCompatChainRange(respNeg.value.wireVersion, localVersion, compatSteps)
          if (!chainCheck.ok) {
            clearTimeout(dial.timer)
            outboundDials.delete(mapKey)
            const compatError = createProtocolCompatError({
              code: 'COMPAT_STEP_MISSING',
              layer: 'peer',
              localVersion,
              remoteVersion: parsedRespCompat.value.protocolVersion,
              upgradeTarget: 'local',
              message: chainCheck.message,
              reason: `missing=${chainCheck.missingFrom}->${chainCheck.missingTo}`
            })
            deps.onCompatError?.(dial.targetNodeId, compatError)
            deps.sendRelay(hubId, dial.targetNodeId, channelId, {
              kind: 'e2ee.close',
              code: 4002,
              reason: 'compat step missing',
              compatError
            })
            dial.reject(createCompatError(compatError.message, compatError))
            return
          }
        }

        const expectedCaps = canonicalizeE2eeCapabilities(pathRes.value.effectiveCapabilities)
        const reportedCaps = canonicalizeE2eeCapabilities(payload.capabilities)
        if (
          payload.wireVersion !== respNeg.value.wireVersion ||
          reportedCaps.join(',') !== expectedCaps.join(',')
        ) {
          clearTimeout(dial.timer)
          outboundDials.delete(mapKey)
          deps.sendRelay(hubId, dial.targetNodeId, channelId, {
            kind: 'e2ee.close',
            code: 4002,
            reason: 'protocol downgrade rejected'
          })
          dial.reject(new Error('目标节点协议协商结果被篡改或降级，已拒绝建链'))
          return
        }

        const negotiation: PeerRouteNegotiation = {
          localVersion,
          remoteVersion: parsedRespCompat.value.protocolVersion,
          wireVersion: respNeg.value.wireVersion,
          effectiveCapabilities: expectedCaps,
          maxFrameBytes: pathRes.value.effectiveMaxFrameBytes ?? localMaxFrameBytes
        }

        const transcriptHash = computeE2eeTranscriptHash({
          initiatorId: deps.identity.nodeId,
          initiatorPublicKey: deps.identity.publicKey,
          initiatorEphPublicKey: dial.ephPublicKey,
          initiatorNonce: dial.nonce,
          responderNodeId: dial.targetNodeId,
          responderPublicKey: payload.responderPublicKey,
          responderEphPublicKey: payload.ephPublicKey,
          responderNonce: payload.nonce,
          compatTag: COMPAT_PROTOCOL_TAG,
          wireVersion: negotiation.wireVersion,
          effectiveCapabilities: negotiation.effectiveCapabilities
        })
        if (!verifyE2eeTranscript('responder', transcriptHash, payload.signature, payload.responderPublicKey)) {
          clearTimeout(dial.timer)
          outboundDials.delete(mapKey)
          dial.reject(new Error('目标节点握手签名校验失败'))
          return
        }

        const derived = deriveE2eeSessionKeys('initiator', dial.ephSecretKey, payload.ephPublicKey, transcriptHash)
        if (!derived.ok) {
          clearTimeout(dial.timer)
          outboundDials.delete(mapKey)
          dial.reject(new Error(derived.error.message))
          return
        }
        dial.sasCode = derived.value.sasCode
        dial.negotiation = negotiation

        const mySig = signE2eeTranscript('initiator', transcriptHash, deps.identity.secretKey)
        const inviteProof = dial.oneTimeSecret
          ? computeInviteProof(dial.oneTimeSecret, transcriptHash)
          : undefined

        deps.sendRelay(hubId, dial.targetNodeId, channelId, {
          kind: 'e2ee.auth',
          signature: mySig,
          ...(inviteProof ? { inviteProof } : {})
        })

        // Store derived keys while awaiting e2ee.state = authorized
        const e2ee = createE2eeChannel({
          channelId,
          role: 'initiator',
          sendKey: derived.value.sendKey,
          recvKey: derived.value.recvKey
        })
        ;(dial as OutboundDial & { e2ee?: E2eeChannel; responderPublicKey?: string; responderName?: string }).e2ee = e2ee
        ;(dial as OutboundDial & { responderPublicKey?: string }).responderPublicKey = payload.responderPublicKey
        ;(dial as OutboundDial & { responderName?: string }).responderName = payload.responderName
        return
      }

      if (payload.kind === 'e2ee.auth') {
        const hs = inboundHandshakes.get(mapKey)
        if (!hs) return
        inboundHandshakes.delete(mapKey)

        if (!verifyE2eeTranscript('initiator', hs.transcriptHash, payload.signature, hs.initiatorPublicKey)) {
          deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.close', code: 4001, reason: 'Invalid transcript signature' })
          return
        }

        const derived = deriveE2eeSessionKeys(
          'responder',
          hs.responderEphSecretKey,
          hs.initiatorEphPublicKey,
          hs.transcriptHash
        )
        if (!derived.ok) {
          deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.close', code: 4001, reason: 'Key derivation failed' })
          return
        }

        const e2ee = createE2eeChannel({
          channelId,
          role: 'responder',
          sendKey: derived.value.sendKey,
          recvKey: derived.value.recvKey
        })

        // If an explicit #pair inviteId was presented, strictly enforce single-use inviteProof even for known peers!
        if (hs.inviteId) {
          const inviteSecret = payload.inviteProof ? deps.consumeInviteSecret(hs.inviteId) : undefined
          if (!inviteSecret || !payload.inviteProof || !verifyInviteProof(payload.inviteProof, inviteSecret, hs.transcriptHash)) {
            deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.state', state: 'expired', reason: '配对链接已过期或失效' })
            return
          }
          deps.onAutoPairWithInvite(fromId, hs.initiatorPublicKey, hs.initiatorName)
          deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.state', state: 'authorized' })
          activateRoute(hubId, channelId, fromId, hs.initiatorPublicKey, hs.initiatorName, e2ee, hs.negotiation)
          return
        }

        const known = deps.getKnownPeer(fromId)
        if (known && !known.paused) {
          deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.state', state: 'authorized' })
          activateRoute(hubId, channelId, fromId, hs.initiatorPublicKey, hs.initiatorName, e2ee, hs.negotiation)
          return
        }

        // Same-Hub discoverable host request -> require 6-digit SAS human verification!
        const expiresAtMs = Date.now() + 120_000
        const requestId = `req_node_${randomHex(8)}`
        deps.sendRelay(hubId, fromId, channelId, {
          kind: 'e2ee.state',
          state: 'pending',
          code: derived.value.sasCode,
          expiresAtMs
        })
        deps.onQueueSasApproval({
          requestId,
          kind: 'node',
          peerId: fromId,
          publicKey: hs.initiatorPublicKey,
          name: hs.initiatorName || fromId.slice(0, 12),
          hubId,
          channelId,
          code: derived.value.sasCode,
          expiresAtMs,
          approve() {
            deps.onAutoPairWithInvite(fromId, hs.initiatorPublicKey, hs.initiatorName)
            deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.state', state: 'authorized' })
            activateRoute(hubId, channelId, fromId, hs.initiatorPublicKey, hs.initiatorName, e2ee, hs.negotiation)
          },
          deny() {
            deps.sendRelay(hubId, fromId, channelId, { kind: 'e2ee.state', state: 'denied' })
          }
        })
        return
      }

      if (payload.kind === 'e2ee.state') {
        const dial = outboundDials.get(mapKey) as
          | (OutboundDial & { e2ee?: E2eeChannel; responderPublicKey?: string; responderName?: string })
          | undefined
        if (!dial || !dial.e2ee || !dial.responderPublicKey) return
        if (payload.state === 'pending') {
          // Wait up to 120s for remote human SAS approval
          clearTimeout(dial.timer)
          const waitTimer = setTimeout(() => {
            if (outboundDials.delete(mapKey)) {
              dial.reject(new Error('对端主机未在 120 秒内批准协同请求'))
            }
          }, 120_000)
          waitTimer.unref()
          ;(dial as { timer: ReturnType<typeof setTimeout> }).timer = waitTimer
          return
        }
        clearTimeout(dial.timer)
        outboundDials.delete(mapKey)
        if (payload.state !== 'authorized') {
          dial.reject(new Error(payload.reason || `配对请求被拒绝 (${payload.state})`))
          return
        }
        deps.onAutoPairWithInvite(dial.targetNodeId, dial.responderPublicKey, dial.responderName)
        activateRoute(
          hubId,
          channelId,
          dial.targetNodeId,
          dial.responderPublicKey,
          dial.responderName,
          dial.e2ee,
          dial.negotiation ?? {
            localVersion,
            remoteVersion: localVersion,
            wireVersion: localVersion,
            effectiveCapabilities: canonicalizeE2eeCapabilities(localCapabilities),
            maxFrameBytes: localMaxFrameBytes
          },
          (readyLink) => dial.resolve(readyLink)
        )
        return
      }

      if (payload.kind === 'e2ee.frame') {
        const active = activeChannels.get(mapKey)
        if (!active) return
        const opened = active.channel.open(payload.seq, payload.data)
        if (!opened.ok) {
          // Strict AEAD tamper / replay protection: disconnect immediately!
          active.destroy(true, 4002, opened.error.message)
          return
        }
        try {
          const msg = JSON.parse(utf8Decoder.decode(opened.value)) as EncryptedPeerWireMessage
          active.handleWire(msg)
        } catch {
          active.destroy(true, 4002, 'Malformed encrypted peer payload')
        }
        return
      }

      if (payload.kind === 'e2ee.close') {
        const dial = outboundDials.get(mapKey)
        if (dial) {
          clearTimeout(dial.timer)
          outboundDials.delete(mapKey)
          if (payload.compatError) {
            deps.onCompatError?.(fromId, payload.compatError)
            dial.reject(createCompatError(payload.compatError.message, payload.compatError))
          } else {
            dial.reject(new Error(payload.reason || '对端关闭了握手通道'))
          }
        }
        const active = activeChannels.get(mapKey)
        if (active) {
          active.destroy(false)
        }
      }
    },

    handlePeerOffline(hubId: string, targetId: string, channelId?: string): void {
      for (const [k, dial] of outboundDials) {
        if (dial.hubId === hubId && dial.targetNodeId === targetId && (!channelId || dial.channelId === channelId)) {
          clearTimeout(dial.timer)
          outboundDials.delete(k)
          dial.reject(new Error('目标节点离线'))
        }
      }
      for (const [k, active] of activeChannels) {
        if (
          active.link.hubId === hubId &&
          active.link.peerNodeId === targetId &&
          (!channelId || active.link.channelId === channelId)
        ) {
          activeChannels.delete(k)
          active.destroy(false)
        }
      }
    },

    dropHub(hubId: string): void {
      for (const [k, dial] of outboundDials) {
        if (dial.hubId === hubId) {
          clearTimeout(dial.timer)
          outboundDials.delete(k)
          dial.reject(new Error('Hub 连接断开'))
        }
      }
      for (const [k, active] of activeChannels) {
        if (active.link.hubId === hubId) {
          activeChannels.delete(k)
          active.destroy(false)
        }
      }
    },

    closePeer(peerNodeId: string): void {
      for (const [k, dial] of outboundDials) {
        if (dial.targetNodeId === peerNodeId) {
          clearTimeout(dial.timer)
          outboundDials.delete(k)
          dial.reject(new Error('节点已断开'))
        }
      }
      for (const [, active] of activeChannels) {
        if (active.link.peerNodeId === peerNodeId) {
          active.destroy(true, 1000, 'Peer closed')
        }
      }
    },

    closeAll(): void {
      for (const dial of outboundDials.values()) {
        clearTimeout(dial.timer)
        dial.reject(new Error('服务正在关闭'))
      }
      outboundDials.clear()
      inboundHandshakes.clear()
      for (const active of [...activeChannels.values()]) {
        active.destroy(false)
      }
      activeChannels.clear()
    }
  }
}
