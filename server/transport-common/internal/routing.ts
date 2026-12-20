import {
  CLIENT_CAPABILITIES, FRAME_KIND, PROTOCOL_VERSION, RPC_METHOD, RpcRequestSchema,
  createHarborError, decodeJsonPayload, decodePtyFencedWritePayload, decodePtyFlowPayload,
  decodePtyWritePayload, encodeFrame, encodeJsonFrame, encodePtyDataPayload,
  type DeviceCapability, type FrameKind, type HelloParams, type RpcResponse, type ServerEvent, type SessionId, type WireFrame
} from '@harbor/contracts'
import { dispatchRpcRequest, type RpcDeliveryObserver, type RpcReceiver } from './response.js'

export interface TransportConnection {
  /** Assigned by the authenticated gateway, never copied from HELLO. */
  readonly deviceId?: string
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
export function createTransportRouter(
  conn: TransportConnection,
  { handler, getServerInfo }: { handler: TransportHandler; getServerInfo?: () => Readonly<Record<string, unknown>> },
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
    send({
      id,
      result: {
        ...getServerInfo?.(),
        protocolVersion: PROTOCOL_VERSION,
        capabilities: [...CLIENT_CAPABILITIES],
        authenticated: true,
        clientKind: conn.clientKind
      }
    })
  }

  function dispatch(frame: WireFrame) {
    switch (frame.kind) {
      case FRAME_KIND.CTRL_RPC_REQ: {
        const json = decodeJsonPayload<unknown>(frame.payload)
        if (!json.ok) return
        const parsed = RpcRequestSchema.safeParse(json.value)
        if (!parsed.success) {
          const id = (json.value as { id?: unknown } | null)?.id
          if (typeof id === 'string') send({ id, error: createHarborError('INVALID_ARGUMENT', 'Invalid RPC request') })
          return
        }
        const req = parsed.data
        if (req.method === RPC_METHOD.HELLO) return hello(req.id)
        void dispatchRpcRequest(handler, conn, req, send)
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
