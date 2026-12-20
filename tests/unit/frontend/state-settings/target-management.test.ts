import { afterEach, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { settings } from '../../../../frontend/state-settings/index.js'

it('routes target management to the selected host', async () => {
  const remote = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue({ ok: true, value: {} })
  await settings.hubStatus('peer-a')
  await settings.hubManage({ action: 'createInvite', kind: 'device' }, 'peer-a')
  await settings.autostart('enable', 'peer-a')
  expect(remote).toHaveBeenNthCalledWith(1, 'peer-a', 'hub.status', {})
  expect(remote).toHaveBeenNthCalledWith(2, 'peer-a', 'hub.manage', { action: 'createInvite', kind: 'device' })
  expect(remote).toHaveBeenNthCalledWith(3, 'peer-a', 'daemon.autostart', { action: 'enable' })
})

afterEach(() => vi.restoreAllMocks())
