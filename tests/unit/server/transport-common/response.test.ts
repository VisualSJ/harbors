import { createTrace } from '@harbor/contracts'
import { expect, it, vi } from 'vitest'
import { dispatchRpcRequest, writeRpcResponse, type RpcDelivery } from '../../../../server/transport-common/index.js'

const response = { id: 'rpc', trace: createTrace(), result: { content: 'private' } }

it('records a single delivery only upon completion, without retaining a body in the observer', async () => {
  const observer = vi.fn().mockRejectedValue(new Error('observer unavailable'))
  let finish!: (error?: Error | null) => void
  const abort = vi.fn()
  writeRpcResponse(response, {
    active: () => true, write: (_, callback) => { finish = callback }, abort
  }, observer)
  expect(observer).not.toHaveBeenCalled()
  finish()
  finish(new Error('duplicate callback'))
  await Promise.resolve()
  expect(abort).not.toHaveBeenCalled()
  expect(observer).toHaveBeenCalledExactlyOnceWith({ id: 'rpc', trace: response.trace, sent: true })
})

it.each(['closed', 'throw', 'reject', 'callback'] as const)('isolates %s on one transport without retrying the command', async mode => {
  const results: RpcDelivery[] = []
  const request = vi.fn(async () => response)
  const abort = vi.fn(() => { throw new Error('already closed') })
  await dispatchRpcRequest({
    onRpcRequest: request,
    onRpcDelivery(_, _method, record) {
      results.push(record)
      throw new Error('observer unavailable')
    }
  }, {}, { id: 'rpc', method: 'agent.approve' }, (reply, observer) =>
    writeRpcResponse(reply, {
      active: () => mode !== 'closed',
      write(_, done) {
        if (mode === 'throw') throw new Error('write threw')
        if (mode === 'reject') return Promise.reject(new Error('write rejected'))
        queueMicrotask(() => done(new Error('write callback error')))
      },
      abort
    }, observer))
  expect(request).toHaveBeenCalledOnce()
  expect(abort).toHaveBeenCalledOnce()
  expect(results).toEqual([{ id: 'rpc', trace: response.trace, sent: false }])
})
