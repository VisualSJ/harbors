import { expect, it } from 'vitest'
import {
  attachmentMethod,
  decodeHistoryResponse,
  encodeHistoryResponse,
  encodeRelayRpc,
  FRAME_KIND,
  MAX_HUB_FRAME_BYTES,
  packAttachment,
  unpackAttachment
} from '@harbor/contracts'

const method = 'attachment.upload'
const request = (data: unknown) => ({ method, params: { data } })
const json = (value: unknown) => Buffer.from(JSON.stringify(value))

it('keeps attachment paths bound to the RPC and native reads local to single-hop calls', () => {
  const data = 'AAEC'
  const raw = Uint8Array.of(0, 1, 2)
  const input = { op: 'workbench', ...request(data) }
  const result = { meta: { id: '1' }, data }
  for (const [message, response, nested] of [
    [request(data), false, false],
    [{ type: 'request', input }, false, true],
    [{ method: 'node.call', params: { input } }, false, true],
    [{ result }, true, false],
    [{ result: { result } }, true, true]
  ] as const) {
    const before = structuredClone(message)
    if (!response) expect(attachmentMethod(message)).toBe(method)
    const packed = packAttachment(message, response)!
    expect(unpackAttachment(packed, response)).toEqual(before)
    expect(unpackAttachment(packed, response, true)).toEqual(
      nested ? before : response ? { result: { ...result, data: raw } } : request(raw)
    )
    expect(message).toEqual(before)
    for (const binary of [true, false]) {
      const frame = encodeRelayRpc(message, response, binary)
      if (!frame.ok) throw Error('encode failed')
      const kind = response
        ? [FRAME_KIND.CTRL_RPC_RES, FRAME_KIND.ATTACHMENT_RES]
        : [FRAME_KIND.CTRL_RPC_REQ, FRAME_KIND.ATTACHMENT_REQ]
      expect(frame.value[4]).toBe(kind[Number(binary)])
    }
  }
})

it('refuses unsupported uploads, empty or oversize data and oversize metadata', () => {
  for (const data of [null, [], '', 'a'.repeat(360001), new Uint8Array(256 * 1024 + 1)])
    expect(packAttachment(request(data), false)).toBeUndefined()
  for (const message of [
    null,
    { method },
    { method: 'node.call' },
    { type: 'request', input: { op: 'workbench', method: 'other' } }
  ])
    expect(packAttachment(message, false)).toBeUndefined()
  expect(packAttachment({ result: { data: 'AAEC' } }, true)).toBeUndefined()
  const name = 'x'.repeat(65536)
  expect(packAttachment({ ...request('AAEC'), name }, false)).toBeUndefined()
  expect(() => packAttachment({ ...request(Uint8Array.of(1)), name }, false)).toThrow('metadata too large')
})

it('rejects wrong direction, missing or pre-populated targets and invalid lengths before accepting bytes', () => {
  function packet(meta: unknown, size = 1) {
    const bytes = json(meta)
    const header = Buffer.alloc(4)
    header.writeUInt32BE(bytes.length)
    return Buffer.concat([header, bytes, Buffer.alloc(size)])
  }
  for (const invalid of [
    packet({ method, params: {} }, 0),
    packet({ method, params: {} }, 262145),
    packet('x'.repeat(65536))
  ])
    expect(() => unpackAttachment(invalid, false)).toThrow('Invalid attachment size')
  for (const meta of [null, [], { result: { meta: {} } }])
    expect(() => unpackAttachment(packet(meta), false)).toThrow('Invalid attachment envelope')
  for (const meta of [{ method }, request('AAEC')])
    expect(() => unpackAttachment(packet(meta), false)).toThrow('Invalid attachment target')
})

const event = { seq: 1, timestampMs: 3, sessionId: 's', workspaceId: 'w', event: { text: 'y'.repeat(300) } }
const page = (events: unknown) => ({ result: { events } })
it('compacts only fixed rows when the savings and expanded byte budget permit', () => {
  const valid = page(Array(32).fill(event))
  const frame = encodeHistoryResponse(valid)
  if (!frame?.ok) throw Error('expected compact history')
  expect(frame.value[4]).toBe(FRAME_KIND.HISTORY_KEYS)
  expect(decodeHistoryResponse(frame.value.subarray(5), MAX_HUB_FRAME_BYTES)).toEqual(valid)
  expect(encodeHistoryResponse(valid, frame.value.length)).toBeUndefined()
  for (const row of [
    null,
    { extra: 1, ...event },
    { ...event, seq: undefined },
    { ...event, event: '' },
    { ...event, event: 'y'.repeat(2000) }
  ])
    expect(encodeHistoryResponse(page(Array(32).fill(row)))).toBeUndefined()
  for (const events of [null, Array(31).fill(event), Array(4097).fill(event)])
    expect(encodeHistoryResponse(page(events))).toBeUndefined()
})

it('checks history size after expansion and rejects non-tuple rows', () => {
  const sample = json(page([[1, 2, 's', 'w', {}]]))
  expect(() => decodeHistoryResponse(sample, sample.length - 1)).toThrow('History too large')
  expect(() => decodeHistoryResponse(sample, sample.length)).toThrow('Invalid history size')
  for (const invalid of [null, {}, page({}), page(Array(4097).fill([]))])
    expect(() => decodeHistoryResponse(json(invalid), MAX_HUB_FRAME_BYTES)).toThrow('Invalid history size')
  for (const item of [{}, [1, 2]])
    expect(() => decodeHistoryResponse(json(page([item])), MAX_HUB_FRAME_BYTES)).toThrow(
      'Invalid history row'
    )
})
