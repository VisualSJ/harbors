import { randomUUID } from 'node:crypto'
import type { ChatAttachmentStore } from '@harbor/core'
import {
  CHAT_ATTACHMENT_LIMITS,
  CLIENT_CAPABILITIES,
  createHarborError,
  type AuthzContext,
  type AuthzPort,
  type NodeOperation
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
  params: Record<string, unknown>,
  native = false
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
    const bytes = file.bytes.subarray(offset, offset + 256 * 1024)
    return { meta: file.meta, data: native ? bytes : bytes.toString('base64') }
  }
  if (!attachments.isActive(sessionId)) throw Error()
  if (typeof data === 'string') {
    if (!data || data.length > 360000) throw Error()
  } else if (!native || !(data instanceof Uint8Array) || !data.length || data.length > 256 * 1024) {
    throw Error()
  }
  for (const [key, item] of uploads) if (Date.now() - item.updated > 60000) uploads.delete(key)
  if (offset === 0 && uploads.size < 8)
    uploads.set(id, { sessionId, chunks: [], size: 0, updated: Date.now() })
  const item = uploads.get(id)
  if (!item || item.sessionId !== sessionId || item.size !== offset) throw Error()
  const chunk = typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data)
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
  readonly trusted?: boolean
  readonly syncTasks?: boolean
}

const FORWARDED_PEER_EVENT_KINDS: ReadonlySet<string> = new Set([
  'agent',
  'agent.historyGap',
  'terminal',
  'quota',
  'session',
  'queue',
  'hub',
  'lan',
  'node',
  'settings',
  'bot',
  'workspace'
])

// One dispatcher connection per paired peer link and originating browser.
// Paired peer hosts share full personal workbench access (excluding local-only & multi-hop node.call).
export function openNodeWorkbench(
  handler: DispatcherTransportHandler,
  nodeId: string,
  send: (data: unknown) => void,
  attachments: ChatAttachmentStore,
  authzOptions?: NodeWorkbenchAuthzOptions
) {
  let liveAuthz: NodeWorkbenchAuthzOptions = { ...authzOptions }
  let closed = false
  const isTrusted = () => !closed && liveAuthz.trusted !== false
  const buildPeerSubject = (): AuthzContext['subject'] => ({
    kind: 'peer_node',
    nodeId,
    trusted: isTrusted(),
    syncTasks: liveAuthz.syncTasks === true
  })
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
    deviceId: 'peer-' + nodeId,
    get trusted() {
      return isTrusted()
    },
    capabilities: CLIENT_CAPABILITIES,
    recheckAuthorization(action, params, options) {
      if (closed) {
        return createHarborError('UNAUTHORIZED', 'Peer workbench session closed')
      }
      if (options?.securityAudit?.isPeerRevoked(nodeId)) {
        return createHarborError('UNAUTHORIZED', 'Peer authorization revoked')
      }
      const authorize = options?.authz
        ? (ctx: AuthzContext) => options.authz!.authorize(ctx)
        : getAuthorize()
      const decision = authorize({
        subject: buildPeerSubject(),
        action,
        params,
        ...(options?.resource ? { resource: options.resource } : {})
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
      if (isTrusted() && FORWARDED_PEER_EVENT_KINDS.has(event.kind)) {
        send(event)
      }
      return true
    },
    sendPtyData(sessionId, seq, fgPgid, data) {
      if (isTrusted()) {
        send({ kind: 'pty', sessionId, seq, fgPgid, data: Buffer.from(data).toString('base64') })
      }
      return true
    },
    close: () => {
      closed = true
      liveAuthz = { ...liveAuthz, trusted: false, syncTasks: false }
      uploads.clear()
      handler.onDisconnect(conn)
    }
  }
  handler.onConnect(conn)
  return {
    close: conn.close,
    updateAuthz(nextAuthz: Partial<NodeWorkbenchAuthzOptions>) {
      liveAuthz = { ...liveAuthz, ...nextAuthz }
      if (!isTrusted()) {
        uploads.clear()
      }
      handler.onPermissionsChanged?.(conn)
    },
    async call({
      method,
      params = {}
    }: Extract<NodeOperation, { op: 'workbench' }>) {
      const decision = getAuthorize()({
        subject: buildPeerSubject(),
        action: method,
        params
      })
      if (!decision.allowed) {
        if (method === 'attachment.upload') {
          uploads.clear()
        }
        return {
          error: createHarborError('UNAUTHORIZED', decision.reason)
        }
      }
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
      // SEC-02: Re-check live peer trust after async RPC completes.
      const postCheck = getAuthorize()({
        subject: buildPeerSubject(),
        action: method,
        params
      })
      if (!postCheck.allowed) {
        return { error: createHarborError('UNAUTHORIZED', postCheck.reason) }
      }
      return response
    }
  }
}
