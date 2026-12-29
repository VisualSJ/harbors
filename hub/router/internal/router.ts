import {
  BINARY_RELAY,
  encodeBinaryRelay,
  COMPAT_PROTOCOL_VERSION,
  createProtocolCompatError,
  MAX_HUB_FRAME_BYTES,
  WS_CLOSE_CODES,
  type HubDirectoryEntry,
  type HubEnvelopePayload,
  type HubServerMessage,
  type HubVisibility
} from '@harbor/contracts'

export interface HubRouteNegotiation {
  readonly wireVersion: number
  readonly effectiveCapabilities: readonly string[]
  readonly maxFrameBytes: number
}

export interface HubSocketPeer {
  readonly connectionId: string
  reserveRelay?(nodeId: string, bytes: number): boolean
  send(message: HubServerMessage, encoded?: string | Uint8Array): void
  close(code?: number, reason?: string): void
}

interface RegisteredNode {
  readonly connectionId: string
  readonly nodeId: string
  readonly publicKey: string
  name?: string
  visibility: HubVisibility
  allowedClients: Set<string>
  activeInvites: Set<string>
  readonly negotiation: HubRouteNegotiation
  readonly peer: HubSocketPeer
}

interface RegisteredClient {
  readonly connectionId: string
  readonly clientId: string
  readonly publicKey: string
  readonly targetNodeId: string
  readonly inviteId?: string
  readonly hasValidHubSecret: boolean
  readonly negotiation: HubRouteNegotiation
  readonly peer: HubSocketPeer
}

export interface HubRouterOptions {
  readonly publicMode?: boolean
  readonly maxChannelsPerNode?: number
}

export type ClientRegisterOutcome = 'admitted' | 'unauthorized' | 'invite_expired' | 'quota_exceeded'

export interface HubRouter {
  registerNode(input: {
    readonly peer: HubSocketPeer
    readonly nodeId: string
    readonly publicKey: string
    readonly name?: string
    readonly visibility: HubVisibility
    readonly allowedClients: readonly string[]
    readonly activeInvites: readonly string[]
    readonly negotiation?: HubRouteNegotiation
  }): void
  registerClient(input: {
    readonly peer: HubSocketPeer
    readonly clientId: string
    readonly publicKey: string
    readonly targetNodeId: string
    readonly inviteId?: string
    readonly hasValidHubSecret: boolean
    readonly negotiation?: HubRouteNegotiation
  }): ClientRegisterOutcome
  syncNodePolicy(
    connectionId: string,
    policy: {
      readonly name?: string
      readonly visibility: HubVisibility
      readonly allowedClients: readonly string[]
      readonly activeInvites: readonly string[]
    }
  ): void
  queryDirectory(connectionId: string, targetNodeIds?: readonly string[]): readonly HubDirectoryEntry[]
  relay(
    fromConnectionId: string,
    toId: string,
    channelId: string,
    payload: HubEnvelopePayload,
    rawByteLength?: number
  ): void
  unregister(connectionId: string): void
  closeAll(code?: number, reason?: string): void
}

export function createHubRouter(options: HubRouterOptions = {}): HubRouter {
  const publicMode = Boolean(options.publicMode)
  const maxChannelsPerNode = options.maxChannelsPerNode ?? (publicMode ? 16 : 256)

  const nodesById = new Map<string, RegisteredNode>()
  const nodesByConn = new Map<string, RegisteredNode>()
  const clientsByConn = new Map<string, RegisteredClient>()
  const clientsByActor = new Map<string, Set<RegisteredClient>>()
  const clientCountByTargetNode = new Map<string, number>()
  const channelToClientConn = new Map<string, string>()
  const authorizedNodePairChannels = new Map<string, { readonly nodeA: string; readonly nodeB: string }>()
  const clientChannelKey = (nodeId: string, clientId: string, channelId: string) =>
    `${nodeId}:${clientId}:${channelId}`

  function effectiveVisibility(requested: HubVisibility): HubVisibility {
    return publicMode ? 'paired_only' : requested
  }

  function isNodeVisibleToNode(target: RegisteredNode, observerNodeId: string): boolean {
    if (target.nodeId === observerNodeId) return false
    return (!publicMode && target.visibility === 'discoverable') || target.allowedClients.has(observerNodeId)
  }

  function buildDirectoryForNode(observerNodeId: string, filterIds?: readonly string[]): HubDirectoryEntry[] {
    const filter = filterIds && filterIds.length > 0 ? new Set(filterIds) : null
    const list: HubDirectoryEntry[] = []
    for (const node of nodesById.values()) {
      if (filter && !filter.has(node.nodeId)) continue
      if (!isNodeVisibleToNode(node, observerNodeId)) continue
      list.push({
        nodeId: node.nodeId,
        publicKey: node.publicKey,
        ...(node.name ? { name: node.name } : {}),
        visibility: node.visibility
      })
    }
    return list
  }

  function pushDirectoryUpdates(): void {
    for (const observer of nodesById.values()) {
      if (!observer.negotiation.effectiveCapabilities.includes('directory-query')) continue
      observer.peer.send({
        type: 'hub.directory',
        nodes: buildDirectoryForNode(observer.nodeId)
      })
    }
  }

  function canClientAccessNode(
    target: RegisteredNode | undefined,
    clientId: string,
    inviteId: string | undefined,
    hasValidHubSecret: boolean
  ): target is RegisteredNode {
    if (!target) return false
    if (target.allowedClients.has(clientId)) return true
    if (inviteId && target.activeInvites.has(inviteId)) return true
    if (!publicMode && hasValidHubSecret && target.visibility === 'discoverable') return true
    return false
  }

  const defaultNegotiation: HubRouteNegotiation = {
    wireVersion: COMPAT_PROTOCOL_VERSION,
    effectiveCapabilities: [],
    maxFrameBytes: MAX_HUB_FRAME_BYTES
  }

  function checkRelayFrameLimit(
    senderPeer: HubSocketPeer,
    senderNeg: HubRouteNegotiation,
    targetNeg: HubRouteNegotiation,
    channelId: string,
    rawByteLength: number | undefined,
    binary: boolean
  ): boolean {
    if ((binary && (!senderNeg.effectiveCapabilities.includes(BINARY_RELAY) || !targetNeg.effectiveCapabilities.includes(BINARY_RELAY))) ||
        !senderNeg.effectiveCapabilities.includes('e2ee-relay') ||
        !targetNeg.effectiveCapabilities.includes('e2ee-relay')) {
      senderPeer.send({
        type: 'hub.error', code: 'CAPABILITY_PATH_UNSUPPORTED', message: 'Relay not negotiated on both connections',
        compatError: createProtocolCompatError({
          code: 'CAPABILITY_PATH_UNSUPPORTED', layer: 'hub', localVersion: senderNeg.wireVersion,
          remoteVersion: targetNeg.wireVersion, upgradeTarget: 'both', message: 'Relay not negotiated on both connections'
        })
      })
      return false
    }
    if (rawByteLength === undefined) return true
    const pathLimit = Math.min(senderNeg.maxFrameBytes, targetNeg.maxFrameBytes, MAX_HUB_FRAME_BYTES)
    if (rawByteLength <= pathLimit) return true
    senderPeer.send({
      type: 'hub.error',
      code: 'FRAME_LIMIT_EXCEEDED',
      message: `Relay frame (${rawByteLength} bytes) exceeds path maxFrameBytes (${pathLimit})`,
      compatError: createProtocolCompatError({
        code: 'FRAME_LIMIT_EXCEEDED',
        layer: 'hub',
        localVersion: senderNeg.wireVersion,
        remoteVersion: targetNeg.wireVersion,
        upgradeTarget: targetNeg.maxFrameBytes <= senderNeg.maxFrameBytes ? 'remote' : 'local',
        message: `Relay frame (${rawByteLength} bytes) exceeds path maxFrameBytes (${pathLimit})`,
        reason: `channel=${channelId};limit=${pathLimit}`
      })
    })
    return false
  }

  return {
    registerNode(input): void {
      const existing = nodesById.get(input.nodeId)
      if (existing && existing.connectionId !== input.peer.connectionId) {
        nodesByConn.delete(existing.connectionId)
        existing.peer.close(WS_CLOSE_CODES.REPLACED, 'Replaced by newer node session')
      }
      const record: RegisteredNode = {
        connectionId: input.peer.connectionId,
        nodeId: input.nodeId,
        publicKey: input.publicKey,
        name: input.name,
        visibility: effectiveVisibility(input.visibility),
        allowedClients: new Set(input.allowedClients),
        activeInvites: new Set(input.activeInvites),
        negotiation: input.negotiation ?? defaultNegotiation,
        peer: input.peer
      }
      nodesById.set(input.nodeId, record)
      nodesByConn.set(input.peer.connectionId, record)
      pushDirectoryUpdates()
    },

    registerClient(input): ClientRegisterOutcome {
      const target = nodesById.get(input.targetNodeId)
      if (!canClientAccessNode(target, input.clientId, input.inviteId, input.hasValidHubSecret)) {
        // In public mode, NEVER distinguish invite_expired from unauthorized so
        // unauthenticated probes cannot detect whether a nodeId is currently online.
        if (!publicMode && input.hasValidHubSecret && target && input.inviteId) {
          return 'invite_expired'
        }
        return 'unauthorized'
      }
      const activeForTarget = clientCountByTargetNode.get(input.targetNodeId) ?? 0
      if (activeForTarget >= maxChannelsPerNode) {
        return 'quota_exceeded'
      }
      clientCountByTargetNode.set(input.targetNodeId, activeForTarget + 1)

      const record: RegisteredClient = {
        connectionId: input.peer.connectionId,
        clientId: input.clientId,
        publicKey: input.publicKey,
        targetNodeId: input.targetNodeId,
        inviteId: input.inviteId,
        hasValidHubSecret: input.hasValidHubSecret,
        negotiation: input.negotiation ?? defaultNegotiation,
        peer: input.peer
      }
      clientsByConn.set(input.peer.connectionId, record)
      let set = clientsByActor.get(input.clientId)
      if (!set) {
        set = new Set()
        clientsByActor.set(input.clientId, set)
      }
      set.add(record)
      return 'admitted'
    },

    syncNodePolicy(connectionId, policy): void {
      const node = nodesByConn.get(connectionId)
      if (!node) return
      node.name = policy.name
      node.visibility = effectiveVisibility(policy.visibility)
      node.allowedClients = new Set(policy.allowedClients)
      node.activeInvites = new Set(policy.activeInvites)

      // Immediately evict existing connected clients removed from policy (SEC-02 / M3).
      for (const client of [...clientsByConn.values()]) {
        if (client.targetNodeId !== node.nodeId) continue
        if (!canClientAccessNode(node, client.clientId, client.inviteId, client.hasValidHubSecret)) {
          clientsByConn.delete(client.connectionId)
          const currentCount = clientCountByTargetNode.get(client.targetNodeId) ?? 0
          if (currentCount <= 1) clientCountByTargetNode.delete(client.targetNodeId)
          else clientCountByTargetNode.set(client.targetNodeId, currentCount - 1)
          const group = clientsByActor.get(client.clientId)
          if (group) {
            group.delete(client)
            if (group.size === 0) clientsByActor.delete(client.clientId)
          }
          for (const [key, connId] of [...channelToClientConn]) {
            if (connId === client.connectionId) {
              channelToClientConn.delete(key)
            }
          }
          client.peer.close(WS_CLOSE_CODES.REVOKED, 'Authorization revoked')
        }
      }

      pushDirectoryUpdates()
    },

    queryDirectory(connectionId, targetNodeIds): readonly HubDirectoryEntry[] {
      const node = nodesByConn.get(connectionId)
      if (!node) return []
      return buildDirectoryForNode(node.nodeId, targetNodeIds)
    },

    relay(fromConnectionId, toId, channelId, payload, rawByteLength): void {
      const senderNode = nodesByConn.get(fromConnectionId)
      const fromId = senderNode?.nodeId ?? clientsByConn.get(fromConnectionId)?.clientId
      if (!fromId) return
      // Forwarding adds fromId. Check both serialized envelopes, including their JSON overhead.
      const message = { type: 'hub.relay' as const, fromId, toId, channelId, payload }
      const forwarded = payload.kind === 'e2ee.frame' && typeof payload.data !== 'string'
        ? encodeBinaryRelay(toId, channelId, { ...payload, data: payload.data }, fromId)
        : JSON.stringify(message)
      const binary = typeof forwarded !== 'string'
      const outboundBytes = Buffer.byteLength(forwarded)
      rawByteLength = Math.max(rawByteLength ?? 0, outboundBytes)
      function reserve(sender: HubSocketPeer, nodeId: string) {
        if (!sender.reserveRelay || sender.reserveRelay(nodeId, outboundBytes)) return true
        sender.close(1008, 'Relay traffic quota exceeded')
        return false
      }
      if (senderNode) {
        const directKey = clientChannelKey(senderNode.nodeId, toId, channelId)
        const targetClientConnId = channelToClientConn.get(directKey)
        if (targetClientConnId) {
          const targetClient = clientsByConn.get(targetClientConnId)
          if (targetClient && targetClient.clientId === toId) {
            if (!checkRelayFrameLimit(senderNode.peer, senderNode.negotiation, targetClient.negotiation, channelId, rawByteLength, binary)) {
              return
            }
            if (!reserve(senderNode.peer, senderNode.nodeId)) return
            targetClient.peer.send(message, forwarded)
            if (payload.kind === 'e2ee.close') {
              channelToClientConn.delete(directKey)
              if (
                payload.code === WS_CLOSE_CODES.REVOKED ||
                payload.code === WS_CLOSE_CODES.LAN_STOPPED ||
                payload.code === WS_CLOSE_CODES.HOST_OFFLINE ||
                payload.code === WS_CLOSE_CODES.AUTH_FAILED
              ) {
                targetClient.peer.close(payload.code, payload.reason ?? 'Closed by host')
              }
            }
            return
          }
        }

        const clientGroup = clientsByActor.get(toId)
        if (clientGroup && clientGroup.size > 0) {
          let delivered = false
          for (const client of clientGroup) {
            if (client.targetNodeId !== senderNode.nodeId) continue
            if (!checkRelayFrameLimit(senderNode.peer, senderNode.negotiation, client.negotiation, channelId, rawByteLength, binary)) {
              delivered = true
              continue
            }
            if (!reserve(senderNode.peer, senderNode.nodeId)) return
            client.peer.send(message, forwarded)
            delivered = true
            if (
              payload.kind === 'e2ee.close' &&
              (payload.code === WS_CLOSE_CODES.REVOKED ||
                payload.code === WS_CLOSE_CODES.LAN_STOPPED ||
                payload.code === WS_CLOSE_CODES.HOST_OFFLINE ||
                payload.code === WS_CLOSE_CODES.AUTH_FAILED)
            ) {
              client.peer.close(payload.code, payload.reason ?? 'Closed by host')
            }
          }
          if (delivered) return
        }

        const targetNode = nodesById.get(toId)
        const [nodeA, nodeB] = [senderNode.nodeId, toId].sort() as [string, string]
        const pairChannelKey = `${nodeA}:${nodeB}:${channelId}`
        const allowed =
          targetNode &&
          (isNodeVisibleToNode(targetNode, senderNode.nodeId) ||
            authorizedNodePairChannels.has(pairChannelKey) ||
            (payload.kind === 'e2ee.init' &&
              Boolean(payload.inviteId && targetNode.activeInvites.has(payload.inviteId))))

        if (!targetNode || !allowed) {
          senderNode.peer.send({
            type: 'hub.peer_offline',
            targetId: toId,
            channelId
          })
          return
        }
        if (!checkRelayFrameLimit(senderNode.peer, senderNode.negotiation, targetNode.negotiation, channelId, rawByteLength, binary)) {
          return
        }
        if (!reserve(senderNode.peer, senderNode.nodeId)) return
        if (payload.kind === 'e2ee.init') {
          authorizedNodePairChannels.set(pairChannelKey, { nodeA, nodeB })
        } else if (payload.kind === 'e2ee.close') {
          authorizedNodePairChannels.delete(pairChannelKey)
        }
        targetNode.peer.send(message, forwarded)
        return
      }

      const senderClient = clientsByConn.get(fromConnectionId)
      if (senderClient) {
        if (toId !== senderClient.targetNodeId) {
          senderClient.peer.send({
            type: 'hub.peer_offline',
            targetId: toId,
            channelId
          })
          return
        }
        const targetNode = nodesById.get(senderClient.targetNodeId)
        if (!targetNode) {
          senderClient.peer.send({
            type: 'hub.peer_offline',
            targetId: toId,
            channelId
          })
          return
        }
        if (!checkRelayFrameLimit(senderClient.peer, senderClient.negotiation, targetNode.negotiation, channelId, rawByteLength, binary)) {
          return
        }
        if (!reserve(senderClient.peer, targetNode.nodeId)) return
        channelToClientConn.set(
          clientChannelKey(targetNode.nodeId, senderClient.clientId, channelId),
          senderClient.connectionId
        )
        targetNode.peer.send(message, forwarded)
      }
    },

    unregister(connectionId): void {
      const node = nodesByConn.get(connectionId)
      if (node) {
        nodesByConn.delete(connectionId)
        if (nodesById.get(node.nodeId)?.connectionId === connectionId) {
          nodesById.delete(node.nodeId)
          for (const [pairKey, entry] of [...authorizedNodePairChannels]) {
            if (entry.nodeA === node.nodeId || entry.nodeB === node.nodeId) {
              authorizedNodePairChannels.delete(pairKey)
            }
          }
          for (const [key] of [...channelToClientConn]) {
            if (key.startsWith(`${node.nodeId}:`)) {
              channelToClientConn.delete(key)
            }
          }
        }
        for (const client of [...clientsByConn.values()]) {
          if (client.targetNodeId === node.nodeId) {
            client.peer.send({
              type: 'hub.peer_offline',
              targetId: node.nodeId
            })
            client.peer.close(WS_CLOSE_CODES.HOST_OFFLINE, 'Target host offline')
          }
        }
        pushDirectoryUpdates()
        return
      }

      const client = clientsByConn.get(connectionId)
      if (client) {
        clientsByConn.delete(connectionId)
        const currentCount = clientCountByTargetNode.get(client.targetNodeId) ?? 0
        if (currentCount <= 1) clientCountByTargetNode.delete(client.targetNodeId)
        else clientCountByTargetNode.set(client.targetNodeId, currentCount - 1)

        const group = clientsByActor.get(client.clientId)
        if (group) {
          group.delete(client)
          if (group.size === 0) clientsByActor.delete(client.clientId)
        }
        const targetNode = nodesById.get(client.targetNodeId)
        const prefix = `${client.targetNodeId}:${client.clientId}:`
        for (const [key, connId] of channelToClientConn) {
          if (connId === connectionId) {
            channelToClientConn.delete(key)
            const channelId = key.startsWith(prefix) ? key.slice(prefix.length) : key.slice(key.lastIndexOf(':') + 1)
            targetNode?.peer.send({
              type: 'hub.peer_offline',
              targetId: client.clientId,
              channelId
            })
          }
        }
      }
    },

    closeAll(code = 1001, reason = 'Hub shutting down'): void {
      for (const client of clientsByConn.values()) {
        client.peer.close(code, reason)
      }
      for (const node of nodesByConn.values()) {
        node.peer.close(code, reason)
      }
      nodesById.clear()
      nodesByConn.clear()
      clientsByConn.clear()
      clientsByActor.clear()
      clientCountByTargetNode.clear()
      channelToClientConn.clear()
      authorizedNodePairChannels.clear()
    }
  }
}
