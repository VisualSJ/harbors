import { afterEach, expect, it, vi } from 'vitest'
import {
  BINARY_RELAY, HUB_CAPABILITIES, MAX_HUB_FRAME_BYTES, FRAME_KIND, createE2eeChannel,
  decodeBinaryRelay, encodeBinaryRelay, fitsRelayFrame, encodeHistoryResponse, decodeHistoryResponse,
  encodeJsonFrame, encodeRelayRpc, unpackAttachment, packAttachment, type Result
} from '@harbor/contracts'
import { createHubRouter } from '../../../../hub/router/index.js'
import { createDeltaBatch } from '../../../../server/nodes/internal/delta-batch.js'

const from = 'a'.repeat(64)
const to = 'b'.repeat(64)
const channelId = 'bc_12345678901234567890'
const limit = MAX_HUB_FRAME_BYTES
const frame = { kind: 'e2ee.frame' as const, seq: 1, data: new Uint8Array(32) }
const key = new Uint8Array(32)
function channel(role: 'initiator' | 'responder') {
  return createE2eeChannel({ channelId, role, sendKey: key, recvKey: key })
}
function unwrap<T>(r: Result<T>) {
  if (!r.ok) throw Error(r.error.message)
  return r.value
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('preserves AEAD and sequence across raw and JSON, rejects malformed headers and exact-limit overflow', () => {
  const sender = channel('initiator')
  const receiver = channel('responder')
  const bytes = encodeBinaryRelay(to, channelId, { ...frame, ...sender.sealBytes(frame.data) }, from)
  expect(fitsRelayFrame(32, channelId, 1, bytes.length, true)).toBe(true)
  expect(fitsRelayFrame(32, channelId, 1, bytes.length - 1, true)).toBe(false)
  expect(() => decodeBinaryRelay(bytes, true, bytes.length - 1)).toThrow()
  expect(() => decodeBinaryRelay(bytes.subarray(0, -33), true, limit)).toThrow()
  for (const index of [0, 2, 3, 4, 12, 76, 140]) {
    const bad = bytes.slice()
    bad[index] = 255
    expect(() => decodeBinaryRelay(bad, true, limit)).toThrow()
  }
  const msg = decodeBinaryRelay(bytes, true, limit)
  expect(msg).toMatchObject({ fromId: from, toId: to, channelId })
  const corrupt = msg.payload.data.slice()
  corrupt[0] = corrupt[0]! ^ 1
  expect(receiver.open(1, corrupt).ok).toBe(false)
  expect(receiver.open(2, msg.payload.data).ok).toBe(false)
  expect(unwrap(receiver.open(1, msg.payload.data))).toEqual(frame.data)
  expect(receiver.open(1, msg.payload.data).ok).toBe(false)
  expect(unwrap(receiver.open(2, sender.seal(frame.data).data))).toEqual(frame.data)
})

it('checks both legs and stamped overhead, and reuses the measured JSON envelope', () => {
  const router = createHubRouter()
  const a = { connectionId: from, send: vi.fn(), close: vi.fn() }
  const b = { connectionId: to, send: vi.fn(), close: vi.fn() }
  const register = (peer: typeof a, caps: readonly string[], maxFrameBytes = limit) => router.registerNode({
    peer, nodeId: peer.connectionId, publicKey: peer.connectionId, visibility: 'discoverable',
    activeInvites: [], allowedClients: [], negotiation: { wireVersion: 1, effectiveCapabilities: caps, maxFrameBytes }
  })
  register(a, HUB_CAPABILITIES)
  register(b, HUB_CAPABILITIES.filter(c => c !== BINARY_RELAY))
  router.relay(from, to, channelId, frame)
  expect(a.send).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'CAPABILITY_PATH_UNSUPPORTED' }))
  const spy = vi.spyOn(JSON, 'stringify')
  router.relay(from, to, channelId, { ...frame, data: 'abcd' })
  const calls = spy.mock.calls.length
  spy.mockRestore()
  expect(calls).toBe(1)
  const [message, encoded] = b.send.mock.calls.at(-1)!
  expect(encoded).toBe(JSON.stringify(message))
  const length = encodeBinaryRelay(to, channelId, frame, from).length
  register(b, HUB_CAPABILITIES, length - 1)
  router.relay(from, to, channelId, frame, length - 64)
  expect(a.send).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'FRAME_LIMIT_EXCEEDED' }))
  register(b, HUB_CAPABILITIES, length)
  router.relay(from, to, channelId, frame)
  expect(decodeBinaryRelay(b.send.mock.calls.at(-1)![1], true, limit).fromId).toBe(from)
})

it('bounds the delta window, flushes before interaction, and cancels stale or failed queues', () => {
  vi.useFakeTimers()
  const sent: number[][] = []
  const failed = vi.fn()
  let writable = true
  const batch = createDeltaBatch(n => n <= 3, bytes => { sent.push([...bytes]); return writable }, failed)
  const push = (n: number) => batch.push(Uint8Array.of(n), 'session/turn/message')
  push(1)
  push(2)
  push(3)
  expect(sent).toEqual([[1]])
  vi.advanceTimersByTime(8)
  expect(sent).toEqual([[1], [2, 3]])
  for (let i = 4; i <= 7; i++) push(i)
  batch.push(Uint8Array.of(8))
  push(9)
  expect(sent).toEqual([[1], [2, 3], [4, 5, 6], [7], [8], [9]])
  push(10)
  batch.clear()
  vi.advanceTimersByTime(8)
  expect(sent).toHaveLength(6)
  push(11)
  writable = false
  vi.advanceTimersByTime(8)
  expect(failed).toHaveBeenCalledTimes(1)
})

it('measures forwarded ciphertext for 256 KiB upload and read and bounds attachment decoding', () => {
  const bytes = Buffer.alloc(256 * 1024, 0xab)
  for (const response of [false, true]) {
    const data = bytes.toString('base64')
    const rpc = response ? { id: '1', result: { meta: { id: 'a' }, data } }
      : { id: '1', method: 'attachment.upload', params: { id: 'a', data } }
    const legacy = unwrap(encodeRelayRpc(rpc, response, false))
    const compact = unwrap(encodeRelayRpc(rpc, response, true))
    expect(unpackAttachment(compact.subarray(5), response)).toEqual(rpc)
    expect(() => unpackAttachment(compact.subarray(5, 8), response)).toThrow()
    expect(() => unpackAttachment(Buffer.concat([compact.subarray(5), Buffer.of(1)]), response)).toThrow()
    const oldBytes = Buffer.byteLength(JSON.stringify({ type: 'hub.relay', fromId: from, toId: to, channelId,
      payload: { kind: 'e2ee.frame', ...channel('initiator').seal(legacy) } }))
    const newBytes = encodeBinaryRelay(to, channelId, { ...frame, ...channel('initiator').sealBytes(compact) }, from).length
    console.info(response ? 'read' : 'upload', oldBytes, newBytes)
    expect(newBytes).toBeLessThan(oldBytes * 0.57)
  }
  expect(packAttachment({ method: 'settings.save', params: { data: 'abcd' } }, false)).toBeUndefined()
})

it('compresses only static history keys while preserving opaque values and rejecting expansion over budget', () => {
  const event = { type: 'message.delta', delta: 'private "timestampMs": 外部文本', messageId: 'x' }
  const events = Array.from({ length: 500 }, (_, seq) => ({ seq, timestampMs: 1234567890000, sessionId: 's', workspaceId: 'w', event }))
  const response = { id: '1', result: { events } }
  const legacy = unwrap(encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, response))
  const compact = unwrap(encodeHistoryResponse(response)!)
  console.info('history', legacy.length, compact.length)
  expect(compact.length).toBeLessThan(legacy.length * 0.8)
  expect(decodeHistoryResponse(compact.subarray(5), legacy.length - 5)).toEqual(response)
  expect(() => decodeHistoryResponse(compact.subarray(5), legacy.length - 6)).toThrow()
  expect(encodeHistoryResponse({ result: { events: events.slice(0, 1) } })).toBeUndefined()
  expect(encodeHistoryResponse({ result: { events: events.map(e => ({ ...e, token: 'opaque' })) } })).toBeUndefined()
})

it('reduces a synchronous 1000-delta burst to 34 ordered sends including the end barrier', () => {
  const frames: Uint8Array[] = []
  const batch = createDeltaBatch(() => true, bytes => { frames.push(bytes); return true }, () => { throw Error() })
  for (let i = 0; i < 1000; i++) batch.push(Buffer.from(String(i) + ','), 'a')
  batch.push(Buffer.from('end'))
  expect(frames.length).toBe(34)
  expect(Buffer.concat(frames).toString()).toBe(Array.from({ length: 1000 }, (_, i) => i).join(',') + ',end')
})
