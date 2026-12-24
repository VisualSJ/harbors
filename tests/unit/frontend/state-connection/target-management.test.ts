import { afterEach, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { connectionService } from '../../../../frontend/state-connection/index.js'

it('routes target connection, hub, node, and autostart management RPCs to the selected host', async () => {
  const remote = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue({ ok: true, value: {} })
  await connectionService.hubStatus('peer-a')
  await connectionService.hubManage({ action: 'createInvite', kind: 'device' }, 'peer-a')
  await connectionService.autostart('enable', 'peer-a')
  await connectionService.nodeStatus('peer-a')
  await connectionService.nodeManage({ action: 'enable' }, 'peer-a')
  expect(remote).toHaveBeenNthCalledWith(1, 'peer-a', 'hub.status', {})
  expect(remote).toHaveBeenNthCalledWith(2, 'peer-a', 'hub.manage', { action: 'createInvite', kind: 'device' })
  expect(remote).toHaveBeenNthCalledWith(3, 'peer-a', 'daemon.autostart', { action: 'enable' })
  expect(remote).toHaveBeenNthCalledWith(4, 'peer-a', 'node.status')
  expect(remote).toHaveBeenNthCalledWith(5, 'peer-a', 'node.manage', { action: 'enable' })
})

afterEach(() => vi.restoreAllMocks())
