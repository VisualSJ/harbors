import { afterEach, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { settings } from '../../../../frontend/state-settings/index.js'

it('routes run defaults read and save requests to the selected host', async () => {
  const remote = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue({ ok: true, value: {
    rows: [{ scope: 'workspace', id: 'ws', version: 1, values: { agent: 'codex' } },
      { scope: 'agent', id: 'codex', version: 2, values: { effort: 'low' } }], codex: []
  } })
  const host = 'a'.repeat(64)
  expect(await settings.read(host)).toMatchObject({ ok: true, value: {
    rows: [{ id: '@' + host + '/ws' }, { id: 'codex' }]
  } })
  expect(await settings.save({ scope: 'workspace', id: '@' + host + '/ws', version: 1, values: {} },
    'b'.repeat(64))).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
  expect(remote).toHaveBeenCalledTimes(1)
  await settings.save(
    { scope: 'workspace', id: '@' + host + '/ws', version: 1, values: { agent: 'codex', model: 'gpt-5', effort: 'high' } }
  )
  expect(remote).toHaveBeenNthCalledWith(1, host, 'settings.read', {}, undefined, undefined)
  expect(remote).toHaveBeenNthCalledWith(2, host, 'settings.save', {
    scope: 'workspace',
    id: 'ws',
    version: 1,
    values: { agent: 'codex', model: 'gpt-5', effort: 'high' }
  })
})

afterEach(() => vi.restoreAllMocks())
