import {
  createHarborError, encodeJsonFrame, FRAME_KIND, type HarborErrorCode, type RpcRequest,
  type RpcResponse, type TraceContext
} from '@harbor/contracts'

export interface RpcDelivery {
  readonly id: string
  readonly trace?: TraceContext
  readonly code?: HarborErrorCode
  readonly sent: boolean
}
export type RpcDeliveryObserver = (delivery: RpcDelivery) => void
export interface RpcReceiver<C> {
  onRpcRequest(conn: C, request: RpcRequest): Promise<RpcResponse>
  onRpcDelivery?(conn: C, method: string, delivery: RpcDelivery): void
}

export async function dispatchRpcRequest<C>(
  receiver: RpcReceiver<C>, conn: C, request: RpcRequest,
  send: (response: RpcResponse, observer: RpcDeliveryObserver) => void
): Promise<void> {
  const { id, method, trace } = request
  let response
  try {
    response = await receiver.onRpcRequest(conn, request)
  } catch {
    response = { id, trace, error: createHarborError('INTERNAL', 'Request failed') }
  }
  send(response, delivery => receiver.onRpcDelivery?.(conn, method, delivery))
}

interface Output {
  active(): boolean
  write(bytes: Uint8Array, done: (error?: Error | null) => void): void
  abort(): void
}

// Report only the actual write callback, independently of domain success.
// Never re-dispatch a command or include the response body in the observer.
export function writeRpcResponse(response: RpcResponse, output: Output, observer?: RpcDeliveryObserver) {
  const { id, trace } = response
  let code = response.error?.code
  let settled = false
  function complete(error?: Error | null) {
    if (settled) return
    settled = true
    try {
      const result: unknown = observer?.({ id, trace, code, sent: !error })
      if (result !== undefined) void Promise.resolve(result).catch(() => {})
    } catch {
      // A diagnostic failure cannot produce a second response.
    }
    if (error) {
      try {
        const closing: unknown = output.abort()
        if (closing !== undefined) void Promise.resolve(closing).catch(() => {})
      } catch { /* This peer is already unavailable. */ }
    }
  }
  try {
    if (!output.active()) return complete(new Error('Connection unavailable'))
    let frame
    try {
      frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, response)
    } catch {
      code = 'OUTCOME_UNKNOWN'
      frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, {
        id, trace, error: createHarborError(code, 'Response encoding failed. Check the current state.')
      })
    }
    if (!frame.ok) {
      code = 'BACKPRESSURE'
      frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, {
        id, trace, error: createHarborError(code, 'RPC response exceeds the frame limit. Request a smaller page.')
      })
    }
    if (!frame.ok) return complete(new Error('Invalid response id'))
    const queued: unknown = output.write(frame.value, complete)
    if (queued !== undefined) void Promise.resolve(queued).catch(() => complete(new Error('Response write failed')))
  } catch {
    complete(new Error('Response write failed'))
  }
}
