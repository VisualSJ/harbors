import { expect, it, vi } from 'vitest'
import { adapterMetadata, moduleStatus } from '../../../../server/rpc-dispatcher/internal/workbench-reads.js'

it('only reads versioned module state and defaults absent or stale rows to disabled', async () => {
  const query = { action: 'status', businessVersion: 1 }
  const read = vi.fn(async () => [
    { id: 'task', business: { version: 1, enabled: true, generation: 'private' }, backend: 'private' },
    { id: 'other', path: 'private' }
  ])
  for (const params of [{ ...query, path: '/private' }, { action: 'restart' }, { action: 'status' }])
    expect((await moduleStatus('id', params, read)).error?.code).toBe('UNAUTHORIZED')
  expect(read).not.toHaveBeenCalled()
  expect((await moduleStatus('id', query, read)).result).toEqual([
    { id: 'task', business: { version: 1, enabled: true } },
    { id: 'bot', business: { version: 1, enabled: false } }
  ])
  expect((await moduleStatus('id', query, async () => [
    { id: 'task', business: { version: 2, enabled: true } }, { id: 'bot', business: { version: 1, enabled: false } }
  ])).result).toEqual(['task', 'bot'].map(id => ({ id, business: { version: 1, enabled: false } })))
  read.mockRejectedValueOnce(Error('/private'))
  const failure = await moduleStatus('id', query, read)
  expect(failure.error?.code).toBe('UNAVAILABLE')
  expect(JSON.stringify(failure)).not.toContain('/private')
})
it('does not invoke the plugin manager or expose paths, updates or diagnostics', () => {
  for (const params of [{ action: 'reload' }, { action: 'checkUpdates' }, { action: 'list', dir: '/private' }])
    expect(adapterMetadata('id', params).error?.code).toBe('UNAUTHORIZED')
  expect(adapterMetadata('id', { action: 'list' }).result).toEqual({
    canManageLocal: false, agentsDir: '', linkedDirs: [], rejected: [],
    hostApiVersion: expect.any(String), harborVersion: expect.any(String)
  })
})
