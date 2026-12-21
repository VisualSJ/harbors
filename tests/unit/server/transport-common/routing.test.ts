import {
  FRAME_KIND, encodePtyFencedWritePayload, encodePtyFlowPayload, encodePtyWritePayload
} from '@harbor/contracts'
import { expect, it, vi } from 'vitest'
import { createTransportRouter, frameSender, type TransportConnection, type TransportHandler } from '../../../../server/transport-common/index.js'

function peer(handler: Partial<TransportHandler>) {
  const conn: TransportConnection = {
    id: 'client', transport: 'ws', clientKind: 'remote', capabilities: ['binary-frames', 'fenced-write'],
    ...frameSender(() => true, vi.fn()), close: vi.fn()
  }
  const router = createTransportRouter(conn, { handler: { onRpcRequest: vi.fn(), ...handler } }, vi.fn())
  router.onConnect('hello')
  return { conn, router }
}

const data = Uint8Array.of(65, 66)
const write = { kind: FRAME_KIND.PTY_WRITE, payload: encodePtyWritePayload('s', data) }

it('routes only valid PTY frames and ignores frames after a single disconnect', () => {
  const onPtyWrite = vi.fn()
  const onPtyFlow = vi.fn()
  const onPtyFencedWrite = vi.fn()
  const onDisconnect = vi.fn().mockRejectedValue(new Error('already closed'))
  const { conn, router } = peer({ onPtyWrite, onPtyFlow, onPtyFencedWrite, onDisconnect })
  router.onFrame({ kind: FRAME_KIND.PTY_WRITE, payload: Uint8Array.of(1) })
  router.onFrame(write)
  router.onFrame({ kind: FRAME_KIND.PTY_FLOW, payload: encodePtyFlowPayload('s', 'resume') })
  router.onFrame({ kind: FRAME_KIND.PTY_FENCED_WRITE, payload: encodePtyFencedWritePayload('s', 42, data) })
  router.onDisconnect()
  router.onDisconnect()
  router.onFrame(write)
  expect(onPtyWrite).toHaveBeenCalledExactlyOnceWith(conn, 's', data)
  expect(onPtyFlow).toHaveBeenCalledExactlyOnceWith(conn, 's', 'resume')
  expect(onPtyFencedWrite).toHaveBeenCalledExactlyOnceWith(conn, 's', 42, data)
  expect(onDisconnect).toHaveBeenCalledOnce()
  expect(conn.close).not.toHaveBeenCalled()
})

it.each(['throw', 'reject'])('isolates a PTY handler failure (%s) to its connection', async mode => {
  const failed = peer({ onPtyWrite() {
    if (mode === 'throw') throw new Error('handler failure')
    return Promise.reject(new Error('handler failure'))
  } })
  const onPtyWrite = vi.fn()
  const healthy = peer({ onPtyWrite })
  failed.router.onFrame(write)
  await Promise.resolve()
  healthy.router.onFrame(write)
  expect(failed.conn.close).toHaveBeenCalledOnce()
  expect(healthy.conn.close).not.toHaveBeenCalled()
  expect(onPtyWrite).toHaveBeenCalledExactlyOnceWith(healthy.conn, 's', data)
})
