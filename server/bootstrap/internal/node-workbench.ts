import { randomUUID } from 'node:crypto'
import type { ChatAttachmentStore } from '@harbor/core'
import {
  CHAT_ATTACHMENT_LIMITS,
  CLIENT_CAPABILITIES,
  createHarborError,
  RPC_METHOD,
  type AgentModelOptions,
  type AuthzPort,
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
  readonly peerGrant?: Partial<PeerEffectiveGrant> | null
  readonly delegatedCapabilities?: Partial<Record<DeviceCapability, boolean>> | null
  readonly sourceForwardPolicy?: Partial<Record<DeviceCapability, boolean>> | null
  readonly targetResourcePolicy?: Partial<Record<DeviceCapability, boolean>> | null
}

// One dispatcher connection per paired link and originating browser. The node
// protocol allow-list excludes management, credentials, plugins and node routing.
export function openNodeWorkbench(
  handler: DispatcherTransportHandler,
  nodeId: string,
  send: (data: unknown) => void,
  models: () => Promise<AgentModelOptions[]>,
  attachments: ChatAttachmentStore,
  viaPhone: boolean,
  authzOptions?: NodeWorkbenchAuthzOptions
) {
  const authorize = authzOptions?.authz
    ? (ctx: Parameters<typeof authorizeAction>[0]) => authzOptions.authz!.authorize(ctx)
    : authorizeAction
  const hasStrictPeerGrant = authzOptions?.peerGrant !== undefined
  // Partial transfers belong to this browser channel and cannot cross a reconnect.
  const uploads = new Map<string, AttachmentUploadState>()
  const transfer = (method: string, params: Record<string, unknown>) =>
    transferAttachmentChunk(attachments, uploads, method, params)

  const conn: DispatcherConnection = {
    id: 'peer-' + nodeId.slice(0, 12) + '-' + randomUUID(),
    transport: 'ws',
    clientKind: 'frontend',
    ...(viaPhone && { deviceId: 'phone-' + nodeId, multiHost: true }),
    capabilities: CLIENT_CAPABILITIES,
    sendFrame: () => false,
    sendEvent(event) {
      if (['agent', 'agent.historyGap', 'terminal', 'quota'].includes(event.kind)) send(event)
      return true
    },
    sendPtyData(sessionId, seq, fgPgid, data) {
      send({ kind: 'pty', sessionId, seq, fgPgid, data: Buffer.from(data).toString('base64') })
      return true
    },
    close: () => {
      uploads.clear()
      handler.onDisconnect(conn)
    }
  }
  handler.onConnect(conn)
  return {
    close: conn.close,
    async call({ method, params = {} }: Extract<NodeOperation, { op: 'workbench' }>) {
      const authzAction = method === 'agent.models' ? RPC_METHOD.AGENT_CATALOG : method
      const decision = authorize({
        subject: {
          kind: 'peer_node',
          nodeId,
          viaPhone,
          ...(hasStrictPeerGrant
            ? {
                peerGrant: authzOptions!.peerGrant,
                delegatedCapabilities: authzOptions!.delegatedCapabilities,
                sourceForwardPolicy: authzOptions!.sourceForwardPolicy,
                targetResourcePolicy: authzOptions!.targetResourcePolicy
              }
            : {
                // M2.1 legacyCompatibilityBridge: switch to strict PeerEffectiveGrant in M2.3/M2.4
                legacyCompatibilityBridge: true
              })
        },
        action: authzAction,
        params,
        viaPhone
      })
      if (!decision.allowed) {
        return {
          error: createHarborError(
            'UNAUTHORIZED',
            method === 'agent.plugins' && (params.action === 'installLink' || params.action === 'uninstall')
              ? '自定义 Agent 适配器本地目录挂载与卸载仅限目标主机本机执行'
              : decision.reason
          )
        }
      }
      if (method === 'agent.models') return { result: await models() }
      if (method.startsWith('pty.')) {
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
      return response
    }
  }
}
