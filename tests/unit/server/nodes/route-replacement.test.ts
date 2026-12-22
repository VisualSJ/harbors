import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FULL_DEVICE_CAPABILITIES } from '@harbor/contracts'
import { expect, it, vi } from 'vitest'
import { createNodes } from '../../../../server/nodes/index.js'
import * as peer from '../../../../server/nodes/internal/peer-e2ee.js'

it('keeps the workbench channel and selects the replacement when the only Hub route closes synchronously', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'hb-route-'))
  const manager = vi.spyOn(peer, 'createPeerHandshakeManager')
  const close = vi.fn()
  const openWorkbench = vi.fn(() => ({ call: async () => ({ result: [] }), close }))
  const nodes = createNodes({
    dataDir, loopbackOnly: true, lanLoopbackOnly: true,
    changed: () => {}, execute: async () => ({}), openWorkbench
  })
  try {
    await nodes.restore()
    expect((await nodes.manageHub({ action: 'setLan', enabled: true })).ok).toBe(true)
    const callbacks = manager.mock.calls[0]![0]
    const id = '1'.repeat(64)
    const key = '2'.repeat(64)
    callbacks.onAutoPairWithInvite(id, key, 'peer', true)
    function newRoute(channelId: string): peer.PeerRouteLink {
      return {
        hubId: 'lan', channelId, peerNodeId: id, peerPublicKey: key,
        grant: 'write', workbench: true, supportsControl: true, pairingVersion: 3,
        taskRead: true, taskWrite: true, taskExecute: true, syncTasks: false,
        delegatedCapCeiling: FULL_DEVICE_CAPABILITIES,
        isReady: () => true, sendPermissions: () => true, sendStream: () => true,
        sendRelease: () => true, call: async () => ({ result: channelId }),
        close() { callbacks.onRouteClosed(this) }
      }
    }
    const old = newRoute('old')
    const closed = vi.spyOn(old, 'close')
    callbacks.onRouteEstablished(old)
    await vi.waitFor(() => expect(nodes.nodeStatus().peers[0]?.online).toBe(true))
    const request = { op: 'workbench', method: 'bot.list', params: {}, channel: 'ui' } as const
    await callbacks.onExecuteRequest(id, request)

    const replacement = newRoute('new')
    callbacks.onRouteEstablished(replacement)
    expect(closed).toHaveBeenCalledOnce()
    await expect(callbacks.onExecuteRequest(id, request)).resolves.toEqual({ result: [] })
    await expect(nodes.callPeer(id, request)).resolves.toEqual({ result: 'new' })
    expect(openWorkbench).toHaveBeenCalledOnce()
    expect(close).not.toHaveBeenCalled()

    replacement.close()
    expect(close).toHaveBeenCalledOnce()
    await expect(callbacks.onExecuteRequest(id, request)).rejects.toThrow('未授权工作台控制')
  } finally {
    await nodes.close()
    manager.mockRestore()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
