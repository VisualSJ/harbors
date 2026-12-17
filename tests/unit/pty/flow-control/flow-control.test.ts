import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BoundedFlowController,
  type FlowBackpressureEvent
} from '../../../../pty/flow-control/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

describe('BoundedFlowController', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('buffers chunks while paused and flushes in FIFO order on resume', () => {
    const delivered: string[] = []
    const controller = new BoundedFlowController<Uint8Array>({
      onDeliver: (chunk) => delivered.push(dec.decode(chunk))
    })

    controller.push(enc.encode('a'))
    expect(delivered).toEqual(['a'])

    controller.pause()
    expect(controller.isPaused).toBe(true)

    controller.push(enc.encode('b'))
    controller.push(enc.encode('c'))
    expect(delivered).toEqual(['a'])
    expect(controller.bufferedBytes).toBe(2)
    expect(controller.queuedCount).toBe(2)

    controller.resume()
    expect(controller.isPaused).toBe(false)
    expect(controller.bufferedBytes).toBe(0)
    expect(delivered).toEqual(['a', 'b', 'c'])

    controller.dispose()
  })

  it('enforces maxBufferedBytes cap by evicting oldest chunks and reporting backpressure', () => {
    const delivered: string[] = []
    const backpressureEvents: FlowBackpressureEvent[] = []
    const controller = new BoundedFlowController<Uint8Array>({
      maxBufferedBytes: 5,
      onDeliver: (chunk) => delivered.push(dec.decode(chunk)),
      onBackpressure: (evt) => backpressureEvents.push(evt)
    })

    controller.pause()
    controller.push(enc.encode('111')) // 3 bytes
    controller.push(enc.encode('22')) // 5 bytes total
    expect(controller.bufferedBytes).toBe(5)
    expect(backpressureEvents).toHaveLength(0)

    const overflowResult = controller.push(enc.encode('333')) // evicts '111' -> keeps '22' + '333' (5 bytes)
    expect(overflowResult.droppedChunks).toBe(1)
    expect(overflowResult.droppedBytes).toBe(3)
    expect(controller.bufferedBytes).toBe(5)
    expect(controller.totalDroppedBytes).toBe(3)
    expect(backpressureEvents).toHaveLength(1)

    controller.resume()
    expect(delivered).toEqual(['22', '333'])

    controller.dispose()
  })

  it('auto-resumes after the 5s failsafe timeout when left paused', () => {
    vi.useFakeTimers()
    const delivered: string[] = []
    const onAutoResume = vi.fn()
    const controller = new BoundedFlowController<Uint8Array>({
      onDeliver: (chunk) => delivered.push(dec.decode(chunk)),
      onAutoResume
    })

    controller.pause()
    controller.push(enc.encode('delayed'))
    expect(delivered).toEqual([])

    vi.advanceTimersByTime(4999)
    expect(controller.isPaused).toBe(true)
    expect(delivered).toEqual([])

    vi.advanceTimersByTime(1)
    expect(onAutoResume).toHaveBeenCalledTimes(1)
    expect(controller.isPaused).toBe(false)
    expect(delivered).toEqual(['delayed'])

    controller.dispose()
  })
})
