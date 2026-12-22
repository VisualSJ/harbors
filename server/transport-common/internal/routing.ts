import {
  COMPAT_PROTOCOL_TAG, COMPAT_PROTOCOL_VERSION, COMPAT_STEPS, FRAME_KIND,
  MAX_FRAME_PAYLOAD_BYTES, RPC_METHOD, RpcRequestSchema, requiredRpcCapability,
  createHarborError, decodeJsonPayload, decodePtyFencedWritePayload, decodePtyFlowPayload,
  decodePtyWritePayload, encodeFrame, encodeJsonFrame, encodePtyDataPayload,
  runCompatDown, runCompatUp,
  type AuthzContext, type AuthzPort, type CompatStep, type DeviceCapability, type FrameKind, type HarborError, type HelloParams, type RpcResponse, type SecurityAuditPort, type ServerEvent, type SessionId, type WireFrame
} from '@harbor/contracts'
import { dispatchRpcRequest, type RpcDeliveryObserver, type RpcReceiver } from './response.js'

export interface TransportConnection {
  /** Assigned by the authenticated gateway, never copied from HELLO. */
  readonly deviceId?: string
  readonly fullTrust?: boolean
  readonly multiHost?: boolean
  /** Optional explicit 11-capability grant for remote devices (persisted in M2.3). */
  readonly deviceCapabilities?: Partial<Record<DeviceCapability, boolean>>
  /** Provenance bound by server-verified managed token (or legacy downgrade-only HELLO). */
  readonly managedSessionId?: string
  readonly managedAgent?: boolean
  readonly managedBotId?: string
  readonly managedWorkerOwner?: string
  readonly managedDelegatedBy?: string
  readonly id: string
  readonly transport: 'unix' | 'ws'
  readonly clientKind: HelloParams['clientKind']
  readonly capabilities: readonly string[]
  /** Optional live authorization re-check hook for async commit points (SEC-02). */
  readonly recheckAuthorization?: (
    action: string,
    params: Readonly<Record<string, unknown>> | undefined,
    options?: {
      readonly authz?: AuthzPort
      readonly securityAudit?: SecurityAuditPort
      readonly resource?: AuthzContext['resource']
    }
  ) => HarborError | undefined
  sendFrame(kind: FrameKind, payload: Uint8Array): boolean
  sendEvent(event: ServerEvent): boolean
  sendPtyData(sessionId: SessionId, seq: number, fgPgid: number, data: Uint8Array): boolean
  close(reason?: string): void
}

export interface TransportListeners {
  onConnect(conn: TransportConnection): void
  onDisconnect(conn: TransportConnection): void
  onPtyWrite(conn: TransportConnection, sessionId: SessionId, data: Uint8Array): void
  onPtyFencedWrite(conn: TransportConnection, sessionId: SessionId, expectedFgPgid: number, data: Uint8Array): void
  onPtyFlow(conn: TransportConnection, sessionId: SessionId, action: 'pause' | 'resume'): void
  onPermissionsChanged?(conn: TransportConnection): void
}

export type TransportHandler = RpcReceiver<TransportConnection> & Partial<TransportListeners>

export function frameSender(
  active: () => boolean, write: (bytes: Uint8Array) => void
): Pick<TransportConnection, 'sendFrame' | 'sendEvent' | 'sendPtyData'> {
  function send(frame: ReturnType<typeof encodeFrame>) {
    if (!frame.ok) return false
    write(frame.value)
    return true
  }
  return {
    sendFrame: (kind, payload) => active() && send(encodeFrame(kind, payload)),
    sendEvent: event => active() && send(encodeJsonFrame(FRAME_KIND.CTRL_EVENT, event)),
    sendPtyData: (sessionId, seq, fgPgid, data) =>
      active() && send(encodeFrame(FRAME_KIND.PTY_DATA, encodePtyDataPayload(sessionId, seq, fgPgid, data)))
  }
}

// Only authenticated connections reach this router. The transport retains
// ownership of credentials, revocation, backpressure and the socket itself.
export interface TransportHelloMetadata {
  readonly compatTag?: string
  readonly protocolVersion?: number
  readonly wireVersion?: number
  readonly capabilities?: readonly string[]
  readonly maxFrameBytes?: number
  readonly buildId?: string
  readonly buildIdMismatch?: boolean
  readonly compatSteps?: readonly CompatStep<any, any>[]
}

export function createTransportRouter(
  conn: TransportConnection,
  {
    handler,
    getServerInfo,
    getHelloMetadata
  }: {
    handler: TransportHandler
    getServerInfo?: () => Readonly<Record<string, unknown>>
    getHelloMetadata?: () => TransportHelloMetadata | undefined
  },
  send: (response: RpcResponse, observer?: RpcDeliveryObserver) => void
) {
  let state: 'open' | 'closing' | 'closed' = 'open'

  function fail() {
    if (state !== 'open') return
    state = 'closing'
    try { conn.close('transport handler failed') } catch { /* Already unavailable. */ }
  }

  function invoke(action: () => void) {
    try {
      const result: unknown = action()
      if (result !== undefined) void Promise.resolve(result).catch(fail)
    } catch {
      fail()
    }
  }

  function hello(id: string) {
    const meta = getHelloMetadata?.()
    const capabilities = meta?.capabilities ?? conn.capabilities
    const info = getServerInfo?.()
    send({
      id,
      result: {
        ...info,
        ...(capabilities.includes('chat-attachments') ? {} : { chatAttachments: undefined }),
        compatTag: meta?.compatTag ?? COMPAT_PROTOCOL_TAG,
        protocolVersion: meta?.protocolVersion ?? COMPAT_PROTOCOL_VERSION,
        wireVersion: meta?.wireVersion ?? COMPAT_PROTOCOL_VERSION,
        capabilities: [...capabilities],
        maxFrameBytes: meta?.maxFrameBytes ?? MAX_FRAME_PAYLOAD_BYTES,
        ...(meta?.buildId ? { buildId: meta.buildId } : {}),
        ...(meta?.buildIdMismatch !== undefined ? { buildIdMismatch: meta.buildIdMismatch } : {}),
        authenticated: true,
        clientKind: conn.clientKind
      }
    })
  }

  function dispatch(frame: WireFrame) {
    const meta = getHelloMetadata?.()
    const localVersion = meta?.protocolVersion ?? COMPAT_PROTOCOL_VERSION
    const wireVersion = meta?.wireVersion ?? localVersion
    const compatSteps = meta?.compatSteps ?? COMPAT_STEPS
    if (frame.kind !== FRAME_KIND.CTRL_RPC_REQ && !conn.capabilities.includes('binary-frames')) return
    if (frame.kind === FRAME_KIND.PTY_FENCED_WRITE && !conn.capabilities.includes('fenced-write')) return
    switch (frame.kind) {
      case FRAME_KIND.CTRL_RPC_REQ: {
        const json = decodeJsonPayload<unknown>(frame.payload)
        if (!json.ok) return
        const upgraded =
          localVersion > wireVersion
            ? runCompatUp<unknown>(json.value, wireVersion, localVersion, compatSteps)
            : json.value
        const parsed = RpcRequestSchema.safeParse(upgraded)
        if (!parsed.success) {
          const id = (upgraded as { id?: unknown } | null)?.id
          if (typeof id === 'string') send({ id, error: createHarborError('INVALID_ARGUMENT', 'Invalid RPC request') })
          return
        }
        const req = parsed.data
        if (req.method === RPC_METHOD.HELLO) return hello(req.id)
        const required = requiredRpcCapability(req.method, req.params)
        if (required && !conn.capabilities.includes(required)) {
          send({ id: req.id, error: createHarborError('UNAVAILABLE', 'RPC capability not negotiated') })
          return
        }
        void dispatchRpcRequest(handler, conn, req, (response, observer) => {
          const outgoing =
            localVersion > wireVersion
              ? runCompatDown<RpcResponse>(response, localVersion, wireVersion, compatSteps)
              : response
          send(outgoing, observer)
        })
        return
      }
      case FRAME_KIND.PTY_WRITE: {
        const parsed = decodePtyWritePayload(frame.payload)
        if (parsed.ok) return handler.onPtyWrite?.(conn, parsed.value.sessionId, parsed.value.data)
        return
      }
      case FRAME_KIND.PTY_FENCED_WRITE: {
        const parsed = decodePtyFencedWritePayload(frame.payload)
        if (parsed.ok) return handler.onPtyFencedWrite?.(
          conn, parsed.value.sessionId, parsed.value.expectedFgPgid, parsed.value.data
        )
        return
      }
      case FRAME_KIND.PTY_FLOW: {
        const parsed = decodePtyFlowPayload(frame.payload)
        if (parsed.ok) return handler.onPtyFlow?.(conn, parsed.value.sessionId, parsed.value.action)
      }
    }
  }

  return {
    onConnect(id: string) {
      invoke(() => handler.onConnect?.(conn))
      if (state === 'open') invoke(() => hello(id))
    },
    onFrame(frame: WireFrame) {
      if (state === 'open') invoke(() => dispatch(frame))
    },
    onDisconnect() {
      if (state === 'closed') return
      state = 'closed'
      invoke(() => handler.onDisconnect?.(conn))
    }
  }
}
