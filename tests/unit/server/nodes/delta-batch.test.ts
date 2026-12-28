import { afterEach, expect, it, vi } from 'vitest'
import {
  createDeltaBatch,
  deltaKey,
  MAX_BATCH_BYTES,
  MAX_BATCH_ITEMS
} from '../../../../server/nodes/internal/delta-batch.js'

afterEach(() => {
  vi.useRealTimers()
})

it('batches only message deltas with the same route, session, turn and message', () => {
  const key = (sessionId = 's', turnId = 't', messageId = 'm', channel?: string) =>
    deltaKey(
      { kind: 'agent', payload: { sessionId, event: { type: 'message.delta', turnId, messageId } } },
      channel
    )
  expect(deltaKey(null)).toBeUndefined()
  expect(deltaKey({ kind: 'agent', payload: { event: { type: 'turn.started' } } })).toBeUndefined()
  expect(key()).toEqual(JSON.stringify(['', 's', 't', 'm']))
  expect(
    new Set([key(), key('s2'), key('s', 't2'), key('s', 't', 'm2'), key('s', 't', 'm', 'remote')]).size
  ).toBe(5)
})

it('discards buffered peer events if any authorization is revoked before the flush', () => {
  vi.useFakeTimers()
  let authorized = true
  const sent: unknown[] = []
  const failed = vi.fn()
  const batch = createDeltaBatch(
    () => true,
    (frame) => {
      sent.push(JSON.parse(Buffer.from(frame).toString()))
      return true
    },
    failed,
    true
  )
  const push = (value: string, allowed: () => boolean) =>
    batch.push(Buffer.from(JSON.stringify(value)), 's', allowed)
  push('first', () => true)
  push('pending', () => true)
  push('sensitive', () => authorized)
  authorized = false
  vi.advanceTimersByTime(8)
  expect(sent).toEqual(['first'])
  push('after', () => true)
  push('最后', () => true)
  vi.advanceTimersByTime(8)
  expect(sent).toEqual(['first', ['after', '最后']])
  push('cancelled', () => true)
  batch.clear()
  batch.clear()
  vi.advanceTimersByTime(8)
  expect(sent).toHaveLength(2)
  expect(failed).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('flushes binary batches on item, byte and channel boundaries and sends large units individually', () => {
  vi.useFakeTimers()
  let limit = 2
  const sizes: number[] = []
  const batch = createDeltaBatch(
    (n) => n <= limit,
    (bytes) => {
      sizes.push(bytes.length)
      return true
    },
    vi.fn()
  )
  const push = (n: number) => batch.push(new Uint8Array(n), 's')
  push(1)
  push(1)
  push(2)
  push(3)
  limit = Infinity
  push(4)
  push(MAX_BATCH_BYTES)
  push(MAX_BATCH_BYTES + 1)
  for (let i = 0; i < MAX_BATCH_ITEMS; i++) push(4)
  push(2)
  batch.push(new Uint8Array(7), 'other')
  batch.push(new Uint8Array(9))
  expect(sizes).toEqual([1, 1, 2, 3, 4, MAX_BATCH_BYTES, MAX_BATCH_BYTES + 1, MAX_BATCH_ITEMS * 4, 2, 7, 9])
  expect(batch.flush()).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['stream', 'size', 'timer'])(
  'stops after a failed flush on %s and never submits the following item',
  (mode) => {
    vi.useFakeTimers()
    const failed = vi.fn()
    const send = vi.fn(() => true)
    const batch = createDeltaBatch((n) => n < 2, send, failed)
    batch.push(Buffer.of(1), 's')
    batch.push(Buffer.of(2), 's')
    if (mode === 'timer') {
      send.mockImplementationOnce(() => {
        throw Error('channel closed')
      })
      vi.advanceTimersByTime(8)
    } else {
      send.mockReturnValueOnce(false)
      expect(batch.push(Buffer.of(3), mode === 'stream' ? 'other' : 's')).toBe(false)
    }
    expect(failed).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith(Buffer.of(2))
    expect(vi.getTimerCount()).toBe(0)
  }
)
