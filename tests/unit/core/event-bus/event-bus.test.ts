import { expect, it, vi } from 'vitest'
import { createEventBus, RuntimeDiagnostics } from '../../../../core/event-bus/index.js'

it('isolates synchronous throws and rejections from listeners and the error reporter', async () => {
  const diagnostics = new RuntimeDiagnostics()
  const error = new Error('private detail')
  const reporter = vi.fn().mockImplementationOnce(() => { throw error }).mockRejectedValue(error)
  const bus = createEventBus({ diagnostics, onListenerError: reporter })
  const event = { kind: 'workspace', payload: { type: 'workspace.removed', workspaceId: 'ws' } } as const
  const first = bus.subscribe(() => { throw error })
  const second = bus.subscribe(async () => { throw error })
  const healthy = vi.fn()
  bus.subscribe(healthy)
  bus.publish(event)
  expect(healthy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(event))
  first()
  second()
  bus.publish(event)
  await new Promise<void>(done => setImmediate(done))
  expect(healthy).toHaveBeenCalledTimes(2)
  expect(reporter).toHaveBeenCalledTimes(2)
  const { records } = diagnostics.read({})
  for (const name of ['event.listener', 'event.reporter']) {
    expect(records.filter(r => r.name === name)).toHaveLength(2)
  }
  expect(JSON.stringify(records)).not.toContain(error.message)
  diagnostics.dispose()
})
