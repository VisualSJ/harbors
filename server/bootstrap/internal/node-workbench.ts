import { randomUUID } from 'node:crypto'
import type { ChatAttachmentStore } from '@harbor/core'
import {
  CHAT_ATTACHMENT_LIMITS,
  CLIENT_CAPABILITIES,
  computeEffectiveCapabilities,
  createHarborError,
  DENY_ALL_DEVICE_CAPABILITIES,
  FULL_DEVICE_CAPABILITIES,
  intersectDeviceCapabilities,
  PEER_SOURCE_FORWARD_POLICY,
  PEER_TARGET_RESOURCE_POLICY_DIRECT,
  PEER_TARGET_RESOURCE_POLICY_VIA_PHONE,
  peerGrantToCapabilities,
  type AuthzContext,
  type AuthzPort,
  type DeviceCapabilities,
  type DeviceCapability,
  type NodeOperation,
  type PeerEffectiveGrant
} from '@harbor/contracts'
import { authorizeAction } from '../../auth/index.js'
import type { DispatcherConnection, DispatcherTransportHandler } from '../../rpc-dispatcher/index.js'

export interface AttachmentUploadState {
  sessionId: string
  chunks: Buffer[]
  size: number
  updated: number
}

export function transferAttachmentChunk(
  attachments: ChatAttachmentStore,
  uploads: Map<string, AttachmentUploadState>,
  method: string,
  params: Record<string, unknown>
) {
  const { sessionId, id, offset, data, name, mimeType } = params
  if (
    typeof sessionId !== 'string' ||
    typeof id !== 'string' ||
    id.length > 128 ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw Error()
  if (method === 'attachment.read') {
    const file = attachments.read(sessionId, id)
    if (!file || offset >= file.bytes.length) throw Error()
    return { meta: file.meta, data: file.bytes.subarray(offset, offset + 256 * 1024).toString('base64') }
  }
  if (!attachments.isActive(sessionId) || typeof data !== 'string' || !data || data.length > 360000)
    throw Error()
  for (const [key, item] of uploads) if (Date.now() - item.updated > 60000) uploads.delete(key)
  if (offset === 0 && uploads.size < 8)
    uploads.set(id, { sessionId, chunks: [], size: 0, updated: Date.now() })
  const item = uploads.get(id)
  if (!item || item.sessionId !== sessionId || item.size !== offset) throw Error()
  const chunk = Buffer.from(data, 'base64')
  if (!chunk.length || chunk.length + offset > CHAT_ATTACHMENT_LIMITS.file || item.chunks.length >= 128) {
    uploads.delete(id)
    throw Error()
  }
  item.chunks.push(chunk)
  item.size += chunk.length
  item.updated = Date.now()
  if (!params.final) return null
  uploads.delete(id)
  if (typeof name !== 'string' || typeof mimeType !== 'string') throw Error()
  const meta = attachments.save(sessionId, name, mimeType, Buffer.concat(item.chunks))
  if (!meta) throw Error()
  return meta
}

export interface NodeWorkbenchAuthzOptions {
  readonly authz?: AuthzPort
  readonly fullTrust?: boolean
  readonly peerGrant?: Partial<PeerEffectiveGrant> | null
  readonly delegatedCapabilities?: Partial<Record<DeviceCapability, boolean>> | null
  readonly sourceForwardPolicy?: Partial<Record<DeviceCapability, boolean>> | null
  readonly targetResourcePolicy?: Partial<Record<DeviceCapability, boolean>> | null
  readonly pairingVersion?: 2 | 3
}

function computeWorkbenchEffectiveCaps(
  opts: NodeWorkbenchAuthzOptions | undefined,
  viaPhone: boolean
): DeviceCapabilities {
  if (!opts?.peerGrant) {
    return DENY_ALL_DEVICE_CAPABILITIES
  }
  const targetPeerCaps = peerGrantToCapabilities(opts.peerGrant)
  if (!opts.delegatedCapabilities) {
    return DENY_ALL_DEVICE_CAPABILITIES
  }
  return computeEffectiveCapabilities({
    deviceGrant: opts.delegatedCapabilities,
    sourceForwardPolicy: opts.sourceForwardPolicy ?? PEER_SOURCE_FORWARD_POLICY,
    targetPeerGrant: targetPeerCaps,
    targetResourcePolicy:
      opts.targetResourcePolicy ??
      (viaPhone ? PEER_TARGET_RESOURCE_POLICY_VIA_PHONE : PEER_TARGET_RESOURCE_POLICY_DIRECT)
  })
}

// One dispatcher connection per paired link and originating browser. The node
// protocol allow-list excludes management, credentials, plugins and node routing.
export function openNodeWorkbench(
  handler: DispatcherTransportHandler,
  nodeId: string,
  send: (data: unknown) => void,
  attachments: ChatAttachmentStore,
  viaPhone: boolean,
  authzOptions?: NodeWorkbenchAuthzOptions
) {
  let liveAuthz: NodeWorkbenchAuthzOptions = { ...authzOptions }
  let lastRequestDelegatedCaps = authzOptions?.delegatedCapabilities
  let lastRequestViaPhone = viaPhone
  let closed = false
  let peerIdentifiedAsDevice = viaPhone || liveAuthz.fullTrust === true
  const connCapsRef: { current: DeviceCapabilities } = {
    current: computeWorkbenchEffectiveCaps(liveAuthz, viaPhone)
  }
  const getAuthorize = () =>
    liveAuthz.authz
      ? (ctx: Parameters<typeof authorizeAction>[0]) => liveAuthz.authz!.authorize(ctx)
      : authorizeAction

  // Partial transfers belong to this browser channel and cannot cross a reconnect.
  const uploads = new Map<string, AttachmentUploadState>()
  const transfer = (method: string, params: Record<string, unknown>) =>
    transferAttachmentChunk(attachments, uploads, method, params)

  const conn: DispatcherConnection = {
    id: 'peer-' + nodeId.slice(0, 12) + '-' + randomUUID(),
    transport: 'ws',
    clientKind: 'frontend',
    get deviceId() { return peerIdentifiedAsDevice ? 'peer-' + nodeId : undefined },
    multiHost: true,
    get fullTrust() {
      return liveAuthz.fullTrust === true && lastRequestDelegatedCaps?.multiHost === true && liveAuthz.peerGrant?.workbench === true
    },
    get deviceCapabilities() {
      return connCapsRef.current
    },
    capabilities: CLIENT_CAPABILITIES,
    recheckAuthorization(action, params, options) {
      if (closed) {
        return createHarborError('UNAUTHORIZED', 'Peer workbench session closed')
      }
      if (options?.securityAudit?.isPeerRevoked(nodeId)) {
        return createHarborError('UNAUTHORIZED', 'Peer authorization revoked')
      }
      const effectiveViaPhone = viaPhone || lastRequestViaPhone
      const effectiveDelegatedCaps =
        lastRequestDelegatedCaps && liveAuthz.delegatedCapabilities
          ? intersectDeviceCapabilities(lastRequestDelegatedCaps, liveAuthz.delegatedCapabilities)
          : (lastRequestDelegatedCaps ?? liveAuthz.delegatedCapabilities)
      const effectiveSourceForwardPolicy = liveAuthz.sourceForwardPolicy ?? PEER_SOURCE_FORWARD_POLICY
      const effectiveTargetResourcePolicy =
        liveAuthz.targetResourcePolicy ??
        (effectiveViaPhone ? PEER_TARGET_RESOURCE_POLICY_VIA_PHONE : PEER_TARGET_RESOURCE_POLICY_DIRECT)
      const confirmDangerousBypass = !effectiveViaPhone && params?.confirmDangerousBypass === true
      const authorize = options?.authz
        ? (ctx: AuthzContext) => options.authz!.authorize(ctx)
        : getAuthorize()
      const decision = authorize({
        subject: {
          kind: 'peer_node',
          fullTrust: conn.fullTrust === true,
          nodeId,
          viaPhone: effectiveViaPhone,
          pairingVersion: liveAuthz.pairingVersion,
          peerGrant: liveAuthz.peerGrant,
          delegatedCapabilities: effectiveDelegatedCaps,
          sourceForwardPolicy: effectiveSourceForwardPolicy,
          targetResourcePolicy: effectiveTargetResourcePolicy,
          confirmDangerousBypass
        },
        action,
        params,
        ...(options?.resource ? { resource: options.resource } : {}),
        viaPhone: effectiveViaPhone,
        confirmDangerousBypass
      })
      if (!decision.allowed) {
        return createHarborError(
          'UNAUTHORIZED',
          decision.code === 'LOCAL_ONLY' ? 'Local access required' : decision.reason
        )
      }
      return undefined
    },
    sendFrame: () => false,
    sendEvent(event) {
      if (['agent', 'agent.historyGap', 'terminal', 'quota', 'session', 'queue'].includes(event.kind) || (conn.fullTrust && ['hub', 'lan', 'node', 'settings'].includes(event.kind))) send(event)
      return true
    },
    sendPtyData(sessionId, seq, fgPgid, data) {
      send({ kind: 'pty', sessionId, seq, fgPgid, data: Buffer.from(data).toString('base64') })
      return true
    },
    close: () => {
      closed = true
      liveAuthz = { ...liveAuthz, fullTrust: false, peerGrant: null }
      connCapsRef.current = DENY_ALL_DEVICE_CAPABILITIES
      uploads.clear()
      handler.onDisconnect(conn)
    }
  }
  handler.onConnect(conn)
  return {
    close: conn.close,
    updateAuthz(nextAuthz: Partial<NodeWorkbenchAuthzOptions>) {
      liveAuthz = { ...liveAuthz, ...nextAuthz }
      if (liveAuthz.fullTrust === true) peerIdentifiedAsDevice = true
      const effectiveDelegated = liveAuthz.delegatedCapabilities ?? lastRequestDelegatedCaps
      const targetPeerCaps = liveAuthz.peerGrant
        ? peerGrantToCapabilities(liveAuthz.peerGrant)
        : DENY_ALL_DEVICE_CAPABILITIES
      connCapsRef.current =
        liveAuthz.peerGrant && effectiveDelegated
          ? computeEffectiveCapabilities({
              deviceGrant: effectiveDelegated,
              sourceForwardPolicy: liveAuthz.sourceForwardPolicy ?? PEER_SOURCE_FORWARD_POLICY,
              targetPeerGrant: targetPeerCaps,
              targetResourcePolicy:
                liveAuthz.targetResourcePolicy ??
                (viaPhone ? PEER_TARGET_RESOURCE_POLICY_VIA_PHONE : PEER_TARGET_RESOURCE_POLICY_DIRECT)
            })
          : DENY_ALL_DEVICE_CAPABILITIES
      if (!targetPeerCaps.agentChat || !connCapsRef.current.agentChat) {
        uploads.clear()
      }
      handler.onPermissionsChanged?.(conn)
    },
    async call({
      method,
      params = {},
      viaPhone: reqViaPhone,
      delegatedCapabilities: reqDelegatedCaps
    }: Extract<NodeOperation, { op: 'workbench' }>) {
      const effectiveViaPhone = viaPhone || reqViaPhone === true
      lastRequestViaPhone = effectiveViaPhone
      const effectiveDelegatedCaps =
        reqDelegatedCaps && liveAuthz.delegatedCapabilities
          ? intersectDeviceCapabilities(reqDelegatedCaps, liveAuthz.delegatedCapabilities)
          : (reqDelegatedCaps ?? liveAuthz.delegatedCapabilities)
      if (effectiveDelegatedCaps) {
        lastRequestDelegatedCaps = effectiveDelegatedCaps
      }
      const effectiveSourceForwardPolicy = liveAuthz.sourceForwardPolicy ?? PEER_SOURCE_FORWARD_POLICY
      const effectiveTargetResourcePolicy =
        liveAuthz.targetResourcePolicy ??
        (effectiveViaPhone ? PEER_TARGET_RESOURCE_POLICY_VIA_PHONE : PEER_TARGET_RESOURCE_POLICY_DIRECT)
      // Update connection-level effective capabilities for this request before invoking dispatcher.
      if (liveAuthz.peerGrant && effectiveDelegatedCaps) {
        connCapsRef.current = computeEffectiveCapabilities({
          deviceGrant: effectiveDelegatedCaps,
          sourceForwardPolicy: effectiveSourceForwardPolicy,
          targetPeerGrant: peerGrantToCapabilities(liveAuthz.peerGrant),
          targetResourcePolicy: effectiveTargetResourcePolicy
        })
      } else {
        connCapsRef.current = DENY_ALL_DEVICE_CAPABILITIES
      }
      if (conn.fullTrust) connCapsRef.current = FULL_DEVICE_CAPABILITIES
      const confirmDangerousBypass = !effectiveViaPhone && params.confirmDangerousBypass === true
      const decision = getAuthorize()({
        subject: {
          kind: 'peer_node',
          fullTrust: conn.fullTrust === true,
          nodeId,
          viaPhone: effectiveViaPhone,
          pairingVersion: liveAuthz.pairingVersion,
          peerGrant: liveAuthz.peerGrant,
          delegatedCapabilities: effectiveDelegatedCaps,
          sourceForwardPolicy: effectiveSourceForwardPolicy,
          targetResourcePolicy: effectiveTargetResourcePolicy,
          confirmDangerousBypass
        },
        action: method,
        params,
        viaPhone: effectiveViaPhone,
        confirmDangerousBypass
      })
      if (!decision.allowed) {
        if (method === 'attachment.upload') {
          uploads.clear()
        }
        return {
          error: createHarborError(
            'UNAUTHORIZED',
            method === 'agent.plugins' &&
              (params.action === 'installLink' ||
                params.action === 'installPackage' ||
                params.action === 'uninstall' ||
                params.action === 'checkUpdates' ||
                params.action === 'installOnline')
              ? '请使用已确认完整信任的个人工作台管理适配器目录'
              : decision.reason
          )
        }
      }
      if (method.startsWith('pty.')) {
        const liveCheck = getAuthorize()({
          subject: {
            kind: 'peer_node',
            fullTrust: conn.fullTrust === true,
            nodeId,
            viaPhone: effectiveViaPhone,
            pairingVersion: liveAuthz.pairingVersion,
            peerGrant: liveAuthz.peerGrant,
            delegatedCapabilities: effectiveDelegatedCaps,
            sourceForwardPolicy: liveAuthz.sourceForwardPolicy ?? PEER_SOURCE_FORWARD_POLICY,
            targetResourcePolicy: effectiveTargetResourcePolicy,
            confirmDangerousBypass
          },
          action: method,
          params,
          viaPhone: effectiveViaPhone,
          confirmDangerousBypass
        })
        if (!liveCheck.allowed) {
          return { error: createHarborError('UNAUTHORIZED', liveCheck.reason) }
        }
        const { sessionId, data, action, expectedFgPgid } = params
        if (typeof sessionId !== 'string') throw Error()
        if (method === 'pty.flow' && (action === 'pause' || action === 'resume'))
          handler.onPtyFlow(conn, sessionId, action)
        else if (typeof data === 'string') {
          const bytes = Buffer.from(data, 'base64')
          if (method === 'pty.write') handler.onPtyWrite(conn, sessionId, bytes)
          else if (method === 'pty.fencedWrite' && typeof expectedFgPgid === 'number')
            handler.onPtyFencedWrite(conn, sessionId, expectedFgPgid, bytes)
          else throw Error()
        } else throw Error()
        return { result: true }
      }
      if (method === 'attachment.upload' || method === 'attachment.read')
        return { result: transfer(method, params) }
      const response = await handler.onRpcRequest(conn, { id: randomUUID(), method, params })
      // SEC-02: Re-check live peer grant after async RPC completes.
      const postCheck = getAuthorize()({
        subject: {
          kind: 'peer_node',
          fullTrust: conn.fullTrust === true,
          nodeId,
          viaPhone: effectiveViaPhone,
          pairingVersion: liveAuthz.pairingVersion,
          peerGrant: liveAuthz.peerGrant,
          delegatedCapabilities: effectiveDelegatedCaps,
          sourceForwardPolicy: liveAuthz.sourceForwardPolicy ?? PEER_SOURCE_FORWARD_POLICY,
          targetResourcePolicy: effectiveTargetResourcePolicy,
          confirmDangerousBypass
        },
        action: method,
        params,
        viaPhone: effectiveViaPhone,
        confirmDangerousBypass
      })
      if (!postCheck.allowed) {
        return { error: createHarborError('UNAUTHORIZED', postCheck.reason) }
      }
      return response
    }
  }
}
