import { afterEach, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { settings } from '../../../../frontend/state-settings/index.js'

it('routes run defaults read and save requests to the selected host', async () => {
  const remote = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue({ ok: true, value: {} as never })
  await settings.read('peer-a')
  await settings.save(
    { scope: 'global', id: '', version: 1, values: { agent: 'codex', model: 'gpt-5', effort: 'high' } },
    'peer-a'
  )
  expect(remote).toHaveBeenNthCalledWith(1, 'peer-a', 'settings.read', {}, undefined, undefined)
  expect(remote).toHaveBeenNthCalledWith(2, 'peer-a', 'settings.save', {
    scope: 'global',
    id: '',
    version: 1,
    values: { agent: 'codex', model: 'gpt-5', effort: 'high' }
  })
})

afterEach(() => vi.restoreAllMocks())
