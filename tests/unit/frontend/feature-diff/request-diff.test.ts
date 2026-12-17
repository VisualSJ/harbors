import { createHarborError, err, ok } from '@harbor/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { useWorkspacesStore } from '../../../../frontend/state-workspaces/index.js'
import { requestDiff, type DiffResult } from '../../../../frontend/feature-diff/internal/request-diff.js'

afterEach(() => {
  vi.restoreAllMocks()
})

function pendingDiff() {
  let resolve!: (reply: DiffResult) => void
  const promise = new Promise<DiffResult>((done) => { resolve = done })
  return { promise, resolve }
}

it.each(['a', 'b'])('drops stale replies after replacing a query for a with one for %s', async (id) => {
  const stale = pendingDiff()
  const current = pendingDiff()
  const load = vi.spyOn(useWorkspacesStore.getState(), 'loadDiff')
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(current.promise)
  const receive = vi.fn()

  const dispose = requestDiff('a', receive)
  await Promise.resolve()
  dispose()
  const close = requestDiff(id, receive)
  await Promise.resolve()
  current.resolve(ok([]))
  await current.promise
  stale.resolve(err(createHarborError('TIMEOUT', 'old request')))
  await stale.promise
  close()

  expect(load.mock.calls.map(([workspace]) => workspace)).toEqual(['a', id])
  expect(load.mock.calls[0]?.[2]?.aborted).toBe(true)
  expect(receive.mock.calls).toEqual([[ok([])]])
})

it('does not deliver results to an unmounted panel', async () => {
  const pending = pendingDiff()
  const load = vi.spyOn(useWorkspacesStore.getState(), 'loadDiff').mockReturnValue(pending.promise)
  const receive = vi.fn()
  const endProbe = requestDiff('a', receive)
  endProbe()
  const close = requestDiff('a', receive)
  await Promise.resolve()
  close()
  pending.resolve(ok([]))
  await pending.promise
  expect(load).toHaveBeenCalledTimes(1)
  expect(receive).not.toHaveBeenCalled()
})
