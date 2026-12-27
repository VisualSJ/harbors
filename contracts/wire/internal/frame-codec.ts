import { createHarborError, err, ok, type Result, type SessionId } from '../../primitives/index.js'

export const MAX_FRAME_PAYLOAD_BYTES = 16 * 1024 * 1024

export const FRAME_KIND = {
  CTRL_RPC_REQ: 0x01,
  CTRL_RPC_RES: 0x02,
  CTRL_EVENT: 0x03,
  ATTACHMENT_REQ: 0x04,
  ATTACHMENT_RES: 0x05,
  HISTORY_KEYS: 0x06,
  PTY_WRITE: 0x11,
  PTY_FENCED_WRITE: 0x12,
  PTY_FLOW: 0x13,
  PTY_DATA: 0x81
} as const

export type FrameKind = (typeof FRAME_KIND)[keyof typeof FRAME_KIND]

export interface WireFrame {
  readonly kind: FrameKind
  readonly payload: Uint8Array
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export function encodeFrame(kind: FrameKind, payload: Uint8Array): Result<Uint8Array> {
  if (payload.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Frame payload ${payload.byteLength} exceeds limit ${MAX_FRAME_PAYLOAD_BYTES}`
      )
    )
  }
  const out = new Uint8Array(5 + payload.byteLength)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(0, payload.byteLength, false)
  out[4] = kind
  out.set(payload, 5)
  return ok(out)
}

export function encodeJsonFrame(kind: FrameKind, value: unknown): Result<Uint8Array> {
  const bytes = textEncoder.encode(JSON.stringify(value))
  return encodeFrame(kind, bytes)
}

export function decodeJsonPayload<T = unknown>(payload: Uint8Array): Result<T> {
  try {
    return ok(JSON.parse(textDecoder.decode(payload)) as T)
  } catch (cause) {
    return err(
      createHarborError('INVALID_ARGUMENT', `Invalid JSON payload: ${(cause as Error).message}`)
    )
  }
}

export class FrameDecoder {
  private readonly header = new Uint8Array(5)
  private readonly view = new DataView(this.header.buffer)
  private received = 0
  private length = 0
  private body?: Uint8Array

  push(chunk: Uint8Array): Result<WireFrame[]> {
    const frames: WireFrame[] = []
    let offset = 0
    while (offset < chunk.byteLength) {
      if (this.received < 5) {
        const take = Math.min(5 - this.received, chunk.byteLength - offset)
        this.header.set(chunk.subarray(offset, offset + take), this.received)
        this.received += take
        offset += take
        if (this.received < 5) break
        this.length = this.view.getUint32(0, false)
        if (this.length > MAX_FRAME_PAYLOAD_BYTES) {
          const length = this.length
          this.reset()
          return err(createHarborError(
            'INVALID_ARGUMENT', `Incoming frame payload ${length} exceeds limit ${MAX_FRAME_PAYLOAD_BYTES}`
          ))
        }
      }

      // Grow with bytes actually received. A header alone never allocates the
      // advertised body, and a fragmented page is copied only O(n) bytes.
      const written = this.received - 5
      const take = Math.min(this.length - written, chunk.byteLength - offset)
      const needed = written + take
      if (!this.body || this.body.length < needed) {
        const capacity = Math.min(this.length, Math.max(needed, written * 2))
        const next = new Uint8Array(capacity)
        if (this.body) next.set(this.body.subarray(0, written))
        this.body = next
      }
      this.body.set(chunk.subarray(offset, offset + take), written)
      offset += take
      this.received += take
      if (needed === this.length) {
        frames.push({ kind: this.header[4] as FrameKind, payload: this.body })
        this.reset()
      }
    }
    return ok(frames)
  }

  reset(): void {
    this.received = 0
    this.length = 0
    this.body = undefined
  }
}

function encodeSessionPrefix(sessionId: SessionId, extraBytes: number): {
  readonly buf: Uint8Array
  readonly offset: number
} {
  const sidBytes = textEncoder.encode(sessionId)
  if (sidBytes.byteLength > 0xffff) {
    throw new RangeError('sessionId exceeds u16 byte length')
  }
  const buf = new Uint8Array(2 + sidBytes.byteLength + extraBytes)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  view.setUint16(0, sidBytes.byteLength, false)
  buf.set(sidBytes, 2)
  return { buf, offset: 2 + sidBytes.byteLength }
}

function decodeSessionPrefix(
  payload: Uint8Array,
  minRemaining: number
): Result<{ readonly sessionId: SessionId; readonly offset: number }> {
  if (payload.byteLength < 2) {
    return err(createHarborError('INVALID_ARGUMENT', 'Truncated sessionId length'))
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const sidLen = view.getUint16(0, false)
  const offset = 2 + sidLen
  if (payload.byteLength < offset + minRemaining) {
    return err(createHarborError('INVALID_ARGUMENT', 'Truncated binary PTY frame payload'))
  }
  const sessionId = textDecoder.decode(payload.subarray(2, offset))
  return ok({ sessionId, offset })
}

export function encodePtyWritePayload(sessionId: SessionId, data: Uint8Array): Uint8Array {
  const { buf, offset } = encodeSessionPrefix(sessionId, data.byteLength)
  buf.set(data, offset)
  return buf
}

export function decodePtyWritePayload(
  payload: Uint8Array
): Result<{ readonly sessionId: SessionId; readonly data: Uint8Array }> {
  const prefix = decodeSessionPrefix(payload, 0)
  if (!prefix.ok) return prefix
  return ok({
    sessionId: prefix.value.sessionId,
    data: payload.slice(prefix.value.offset)
  })
}

export function encodePtyFencedWritePayload(
  sessionId: SessionId,
  expectedFgPgid: number,
  data: Uint8Array
): Uint8Array {
  const { buf, offset } = encodeSessionPrefix(sessionId, 4 + data.byteLength)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  view.setInt32(offset, expectedFgPgid, false)
  buf.set(data, offset + 4)
  return buf
}

export function decodePtyFencedWritePayload(
  payload: Uint8Array
): Result<{ readonly sessionId: SessionId; readonly expectedFgPgid: number; readonly data: Uint8Array }> {
  const prefix = decodeSessionPrefix(payload, 4)
  if (!prefix.ok) return prefix
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const expectedFgPgid = view.getInt32(prefix.value.offset, false)
  return ok({
    sessionId: prefix.value.sessionId,
    expectedFgPgid,
    data: payload.slice(prefix.value.offset + 4)
  })
}

export function encodePtyFlowPayload(sessionId: SessionId, action: 'pause' | 'resume'): Uint8Array {
  const { buf, offset } = encodeSessionPrefix(sessionId, 1)
  buf[offset] = action === 'pause' ? 0 : 1
  return buf
}

export function decodePtyFlowPayload(
  payload: Uint8Array
): Result<{ readonly sessionId: SessionId; readonly action: 'pause' | 'resume' }> {
  const prefix = decodeSessionPrefix(payload, 1)
  if (!prefix.ok) return prefix
  const flag = payload[prefix.value.offset]
  if (flag !== 0 && flag !== 1) {
    return err(createHarborError('INVALID_ARGUMENT', `Invalid PTY_FLOW action flag: ${flag}`))
  }
  return ok({
    sessionId: prefix.value.sessionId,
    action: flag === 0 ? 'pause' : 'resume'
  })
}

export function encodePtyDataPayload(
  sessionId: SessionId,
  seq: number,
  fgPgid: number,
  data: Uint8Array
): Uint8Array {
  const { buf, offset } = encodeSessionPrefix(sessionId, 12 + data.byteLength)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  view.setBigUint64(offset, BigInt(seq), false)
  view.setInt32(offset + 8, fgPgid, false)
  buf.set(data, offset + 12)
  return buf
}

export function decodePtyDataPayload(
  payload: Uint8Array
): Result<{
  readonly sessionId: SessionId
  readonly seq: number
  readonly fgPgid: number
  readonly data: Uint8Array
}> {
  const prefix = decodeSessionPrefix(payload, 12)
  if (!prefix.ok) return prefix
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const seq = Number(view.getBigUint64(prefix.value.offset, false))
  const fgPgid = view.getInt32(prefix.value.offset + 8, false)
  return ok({
    sessionId: prefix.value.sessionId,
    seq,
    fgPgid,
    data: payload.slice(prefix.value.offset + 12)
  })
}
