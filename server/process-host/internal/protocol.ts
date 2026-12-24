import type {
  HarborError,
  HostedProcessExit,
  HostedProcessInfo,
  HostedProcessMetadata,
  HostedProcessSpawnOptions,
  HostedProcessStream,
  SessionId
} from '@harbor/contracts'

export interface ProcessHostRpcRequest {
  readonly id: string
  readonly method: string
  readonly params?: unknown
}

export interface ProcessHostRpcResponse<T = unknown> {
  readonly id: string
  readonly result?: T
  readonly error?: HarborError
}

export type ProcessHostEventPayload =
  | {
      readonly event: 'exit'
      readonly sessionId: SessionId
      readonly exit: HostedProcessExit
    }
  | {
      readonly event: 'fg'
      readonly sessionId: SessionId
      readonly fgPgid: number
    }

export const HOST_METHOD = {
  HELLO: 'hello',
  LIST: 'list',
  SPAWN: 'spawn',
  ATTACH: 'attach',
  DETACH: 'detach',
  WRITE: 'write',
  END_STDIN: 'endStdin',
  RESIZE: 'resize',
  UPDATE_META: 'updateMeta',
  KILL: 'kill',
  PREPARE_HANDOVER: 'prepareHandover',
  SHUTDOWN: 'shutdown'
} as const

export interface HostWriteParams {
  readonly sessionId: SessionId
  readonly dataBase64: string
}

export interface HostHelloParams {
  readonly token: string
  readonly claimController?: boolean
}

export interface HostHelloResult {
  readonly pid: number
  readonly hostedCount: number
}

export interface HostListResult {
  readonly processes: readonly HostedProcessInfo[]
}

export type HostSpawnParams = HostedProcessSpawnOptions

export interface HostSpawnResult {
  readonly info: HostedProcessInfo
}

export interface HostAttachParams {
  readonly sessionId: SessionId
  readonly afterSeq?: number
}

export interface HostAttachResult {
  readonly info: HostedProcessInfo
}

export interface HostDetachParams {
  readonly sessionId: SessionId
}

export interface HostEndStdinParams {
  readonly sessionId: SessionId
}

export interface HostResizeParams {
  readonly sessionId: SessionId
  readonly cols: number
  readonly rows: number
}

export interface HostUpdateMetaParams {
  readonly sessionId: SessionId
  readonly patch: Partial<HostedProcessMetadata>
  readonly ackSeq?: number
}

export interface HostUpdateMetaResult {
  readonly info: HostedProcessInfo
}

export interface HostKillParams {
  readonly sessionId: SessionId
  readonly signal?: string
}

const STREAM_TO_CODE: Record<HostedProcessStream, number> = {
  stdout: 1,
  stderr: 2,
  pty: 3
}

const CODE_TO_STREAM: Record<number, HostedProcessStream> = {
  1: 'stdout',
  2: 'stderr',
  3: 'pty'
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export function encodeHostOutputPayload(
  sessionId: SessionId,
  seq: number,
  stream: HostedProcessStream,
  data: Uint8Array
): Uint8Array {
  const sidBytes = textEncoder.encode(sessionId)
  if (sidBytes.byteLength > 0xffff) {
    throw new RangeError('sessionId exceeds u16 byte length')
  }
  const buf = new Uint8Array(2 + 1 + 8 + sidBytes.byteLength + data.byteLength)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  view.setUint16(0, sidBytes.byteLength, false)
  buf[2] = STREAM_TO_CODE[stream]
  view.setFloat64(3, seq, false)
  buf.set(sidBytes, 11)
  buf.set(data, 11 + sidBytes.byteLength)
  return buf
}

export function decodeHostOutputPayload(payload: Uint8Array): {
  readonly sessionId: SessionId
  readonly seq: number
  readonly stream: HostedProcessStream
  readonly data: Uint8Array
} | null {
  if (payload.byteLength < 11) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const sidLen = view.getUint16(0, false)
  const stream = CODE_TO_STREAM[payload[2] ?? 0]
  if (!stream || payload.byteLength < 11 + sidLen) return null
  const seq = view.getFloat64(3, false)
  const sessionId = textDecoder.decode(payload.subarray(11, 11 + sidLen)) as SessionId
  const data = payload.subarray(11 + sidLen)
  return { sessionId, seq, stream, data }
}

export function encodeHostWritePayload(sessionId: SessionId, data: Uint8Array): Uint8Array {
  const sidBytes = textEncoder.encode(sessionId)
  if (sidBytes.byteLength > 0xffff) {
    throw new RangeError('sessionId exceeds u16 byte length')
  }
  const buf = new Uint8Array(2 + sidBytes.byteLength + data.byteLength)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  view.setUint16(0, sidBytes.byteLength, false)
  buf.set(sidBytes, 2)
  buf.set(data, 2 + sidBytes.byteLength)
  return buf
}

export function decodeHostWritePayload(payload: Uint8Array): {
  readonly sessionId: SessionId
  readonly data: Uint8Array
} | null {
  if (payload.byteLength < 2) return null
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const sidLen = view.getUint16(0, false)
  if (payload.byteLength < 2 + sidLen) return null
  const sessionId = textDecoder.decode(payload.subarray(2, 2 + sidLen)) as SessionId
  const data = payload.subarray(2 + sidLen)
  return { sessionId, data }
}
