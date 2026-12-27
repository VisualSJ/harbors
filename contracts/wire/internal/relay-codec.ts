import { base64ToBytes, bytesToBase64 } from './e2ee.js'
import { FRAME_KIND, encodeFrame, encodeJsonFrame } from './frame-codec.js'
import { MAX_HUB_FRAME_BYTES } from './hub.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
type Row = Record<string, unknown>
function row(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined
}

// The path comes from the RPC, never from an arbitrary field path in a blob header.
function attachmentPath(message: Row, response: boolean): string[] | undefined {
  if (response) {
    const result = row(message.result)
    if (row(result?.meta)) return ['result']
    if (row(row(result?.result)?.meta)) return ['result', 'result']
    return
  }
  if (message.method === 'attachment.upload') return ['params']
  const peer = message.type === 'request'
  const input = row(peer ? message.input : message.method === 'node.call' ? row(message.params)?.input : undefined)
  if (input?.op !== 'workbench' || input.method !== 'attachment.upload') return
  return peer ? ['input', 'params'] : ['params', 'input', 'params']
}

export function attachmentMethod(message: unknown): unknown {
  const request = row(message)
  if (request?.method === 'node.call') return row(row(request.params)?.input)?.method
  if (request?.type === 'request') return row(request.input)?.method
  return request?.method
}

const chunkLimit = 256 * 1024
const metadataLimit = 64 * 1024

export function packAttachment(message: unknown, response: boolean): Uint8Array | undefined {
  const copy = { ...row(message) }
  const path = attachmentPath(copy, response)
  if (!path) return
  let target = copy
  for (const key of path) {
    const child = row(target[key])
    if (!child) return
    const next = { ...child }
    target[key] = next
    target = next
  }
  const data = target.data
  if (!(data instanceof Uint8Array) && (typeof data !== 'string' || data.length > 360000)) return
  const bytes = typeof data === 'string' ? base64ToBytes(data) : data
  if (!bytes.length || bytes.length > chunkLimit) return
  delete target.data
  const meta = encoder.encode(JSON.stringify(copy))
  if (meta.length > metadataLimit) {
    if (data instanceof Uint8Array) throw Error('Attachment metadata too large')
    return
  }
  const out = new Uint8Array(4 + meta.length + bytes.length)
  new DataView(out.buffer).setUint32(0, meta.length)
  out.set(meta, 4)
  out.set(bytes, 4 + meta.length)
  return out
}

export function unpackAttachment(bytes: Uint8Array, response: boolean, native = false): Row {
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0)
  const length = bytes.length - size - 4
  if (size > metadataLimit || length < 1 || length > chunkLimit) throw Error('Invalid attachment size')
  const message = row(JSON.parse(decoder.decode(bytes.subarray(4, 4 + size))))
  const path = message && attachmentPath(message, response)
  if (!message || !path) throw Error('Invalid attachment envelope')
  let target: Row | undefined = message
  for (const key of path) target = row(target?.[key])
  if (!target || Object.hasOwn(target, 'data')) throw Error('Invalid attachment target')
  const chunk = bytes.subarray(4 + size)
  target.data = native && path.length === 1 ? chunk : bytesToBase64(chunk)
  return message
}

// Static schema compression. Only constant public envelope keys are elided.
// No values, user keys, cross-frame state or learned dictionaries participate.
const keys = ['seq', 'timestampMs', 'sessionId', 'workspaceId', 'event']
const savedPerRow = keys.reduce((sum, key) => sum + key.length + 3, 0)
const maxRows = 4096

export function encodeHistoryResponse(message: unknown, limit = MAX_HUB_FRAME_BYTES) {
  const response = row(message)
  const page = row(response?.result)
  const events = page?.events
  if (!Array.isArray(events) || events.length < 32 || events.length > maxRows) return
  const tuples: unknown[][] = []
  for (const event of events) {
    const item = row(event)
    if (!item || Object.keys(item).length !== keys.length || keys.some(k => item[k] === undefined)) return
    tuples.push(keys.map(k => item[k]))
  }
  const compact = encoder.encode(JSON.stringify({ ...response, result: { ...page, events: tuples } }))
  const expanded = compact.length + savedPerRow * tuples.length
  if (expanded < 8192 || expanded > Math.min(limit, MAX_HUB_FRAME_BYTES) || compact.length > expanded * 0.95) return
  return encodeFrame(FRAME_KIND.HISTORY_KEYS, compact)
}

export function decodeHistoryResponse(bytes: Uint8Array, limit: number): Row {
  if (bytes.length > Math.min(limit, MAX_HUB_FRAME_BYTES)) throw Error('History too large')
  const response = row(JSON.parse(decoder.decode(bytes)))
  const page = row(response?.result)
  const tuples = page?.events
  if (!response || !page || !Array.isArray(tuples) || tuples.length > maxRows ||
      bytes.length + savedPerRow * tuples.length > Math.min(limit, MAX_HUB_FRAME_BYTES)) throw Error('Invalid history size')
  page.events = tuples.map(tuple => {
    if (!Array.isArray(tuple) || tuple.length !== keys.length) throw Error('Invalid history row')
    return Object.fromEntries(keys.map((key, i) => [key, tuple[i]]))
  })
  return response
}

export function encodeRelayRpc(message: unknown, response: boolean, attachment: boolean) {
  const bytes = attachment && packAttachment(message, response)
  if (bytes) return encodeFrame(response ? FRAME_KIND.ATTACHMENT_RES : FRAME_KIND.ATTACHMENT_REQ, bytes)
  return encodeJsonFrame(response ? FRAME_KIND.CTRL_RPC_RES : FRAME_KIND.CTRL_RPC_REQ, message)
}
