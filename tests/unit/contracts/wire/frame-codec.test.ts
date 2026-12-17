import { describe, expect, it } from 'vitest'
import {
  FRAME_KIND,
  FrameDecoder,
  MAX_FRAME_PAYLOAD_BYTES,
  decodePtyDataPayload,
  decodePtyFencedWritePayload,
  decodePtyFlowPayload,
  decodePtyWritePayload,
  encodeFrame,
  encodeJsonFrame,
  encodePtyDataPayload,
  encodePtyFencedWritePayload,
  encodePtyFlowPayload,
  encodePtyWritePayload
} from '../../../../contracts/wire/index.js'

describe('wire frame codec invariants', () => {
  it('round-trips chunked binary and JSON frames cleanly', () => {
    const f1 = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id: '1', method: 'daemon.status' })
    const ptyPayload = encodePtyDataPayload('sess-42', 9001, 12345, new TextEncoder().encode('hello 🐳'))
    const f2 = encodeFrame(FRAME_KIND.PTY_DATA, ptyPayload)
    expect(f1.ok && f2.ok).toBe(true)
    if (!f1.ok || !f2.ok) return

    const wire = new Uint8Array(f1.value.byteLength + f2.value.byteLength)
    wire.set(f1.value, 0)
    wire.set(f2.value, f1.value.byteLength)

    const decoder = new FrameDecoder()
    const partA = decoder.push(wire.subarray(0, 7))
    const partB = decoder.push(wire.subarray(7))
    expect(partA.ok && partB.ok).toBe(true)
    if (!partA.ok || !partB.ok) return

    const frames = [...partA.value, ...partB.value]
    expect(frames).toHaveLength(2)
    expect(frames[0]?.kind).toBe(FRAME_KIND.CTRL_RPC_REQ)
    expect(frames[1]?.kind).toBe(FRAME_KIND.PTY_DATA)

    const decodedPty = decodePtyDataPayload(frames[1]!.payload)
    expect(decodedPty.ok).toBe(true)
    if (!decodedPty.ok) return
    expect(decodedPty.value.sessionId).toBe('sess-42')
    expect(decodedPty.value.seq).toBe(9001)
    expect(decodedPty.value.fgPgid).toBe(12345)
    expect(new TextDecoder().decode(decodedPty.value.data)).toBe('hello 🐳')
  })

  it('round-trips PTY_WRITE, PTY_FENCED_WRITE, and PTY_FLOW payloads', () => {
    const w = decodePtyWritePayload(encodePtyWritePayload('s1', new Uint8Array([65, 66])))
    expect(w.ok).toBe(true)
    if (w.ok) {
      expect(w.value.sessionId).toBe('s1')
      expect([...w.value.data]).toEqual([65, 66])
    }

    const fw = decodePtyFencedWritePayload(
      encodePtyFencedWritePayload('s2', 4321, new Uint8Array([10]))
    )
    expect(fw.ok).toBe(true)
    if (fw.ok) {
      expect(fw.value.expectedFgPgid).toBe(4321)
      expect([...fw.value.data]).toEqual([10])
    }

    const fl = decodePtyFlowPayload(encodePtyFlowPayload('s3', 'pause'))
    expect(fl.ok).toBe(true)
    if (fl.ok) {
      expect(fl.value.action).toBe('pause')
    }
  })

  it('owns fragmented input, handles empty frames, and discards partial state on reset', () => {
    const decoder = new FrameDecoder()
    const empty = [0, 0, 0, 0, FRAME_KIND.CTRL_EVENT]
    const body = new Uint8Array(8193).map((_, i) => i % 251)
    const encoded = encodeFrame(FRAME_KIND.CTRL_RPC_RES, body)
    if (!encoded.ok) throw new Error(encoded.error.message)
    const wire = new Uint8Array([...empty, ...encoded.value, ...empty])
    for (const size of [1, 5, 127, wire.length]) {
      decoder.push(encoded.value.subarray(0, 89))
      decoder.reset()
      const frames = []
      for (let i = 0; i < wire.length; i += size) {
        const chunk = wire.slice(i, i + size)
        const result = decoder.push(chunk)
        chunk.fill(0) // A transport can reuse its input buffer after push.
        if (!result.ok) throw new Error(result.error.message)
        frames.push(...result.value)
      }
      expect(frames.map(f => f.kind)).toEqual([FRAME_KIND.CTRL_EVENT, FRAME_KIND.CTRL_RPC_RES, FRAME_KIND.CTRL_EVENT])
      expect(frames.map(f => f.payload.length)).toEqual([0, body.length, 0])
      expect(frames[1]!.payload).toEqual(body)
    }
  })

  it('rejects frames exceeding MAX_FRAME_PAYLOAD_BYTES', () => {
    const oversizedHeader = new Uint8Array(5)
    new DataView(oversizedHeader.buffer).setUint32(0, MAX_FRAME_PAYLOAD_BYTES + 1, false)
    oversizedHeader[4] = FRAME_KIND.CTRL_RPC_REQ

    const decoder = new FrameDecoder()
    const res = decoder.push(oversizedHeader)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('INVALID_ARGUMENT')
    }
  })
})
