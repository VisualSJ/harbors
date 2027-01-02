import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    callbacks.onAutoPairWithInvite(id, key, 'peer')
    function newRoute(channelId: string): peer.PeerRouteLink {
      return {
        hubId: 'lan', channelId, peerNodeId: id, peerPublicKey: key,
        workbench: true, supportsControl: true, syncTasks: false,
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

    const local = { id: 'local', sendEvent: () => true, sendPtyData: () => true }
    const browser = { ...local, deviceId: 'phone' }
    const sync = { op: 'taskSync', versionVector: {} } as const
    for (const nodeId of [id, nodes.nodeStatus().nodeId]) {
      await expect(nodes.request('node.call', { nodeId, input: sync }, local)).rejects.toThrow('仅限内部')
      await expect(nodes.request('node.call', { nodeId, input: sync }, browser)).rejects.toThrow()
    }
    await expect(nodes.callPeer(id, sync)).rejects.toThrow('未开启')
    const task = { op: 'task', command: { action: 'create', fields: { title: 'Test' } } }
    await expect(nodes.request('node.call', { nodeId: id, input: task }, browser)).resolves.toBe(true)
    await expect(nodes.request('node.call', { nodeId: id, input: task }, local)).resolves.toBe(true)
    await expect(nodes.request('node.call', { nodeId: id, input: request }, browser)).resolves.toEqual({ result: 'new' })
    await expect(nodes.request('node.call', { nodeId: id, input: { ...request, method: 'device.rename' } }, browser)).resolves.toEqual({ result: 'new' })
    for (const method of ['daemon.shutdown', 'node.call']) {
      await expect(nodes.request('node.call', { nodeId: id, input: { ...request, method } }, browser)).rejects.toThrow()
    }

    replacement.close()
    expect(close).toHaveBeenCalledOnce()
    await expect(callbacks.onExecuteRequest(id, request)).rejects.toThrow('未授权工作台控制')
  } finally {
    await nodes.close()
    manager.mockRestore()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it.each([false, true])('sends hello before streams and fences legacy ledger operations (legacy=%s)', async legacy => {
  const { generateEd25519KeyPair, nodeIdFromPublicKey, NODE_CAPABILITIES } = await import('../../../../contracts/index.js')
  const kpA = generateEd25519KeyPair()
  const kpB = generateEd25519KeyPair()
  const idA = { nodeId: nodeIdFromPublicKey(kpA.publicKey), publicKey: kpA.publicKey, secretKey: kpA.secretKey }
  const idB = { nodeId: nodeIdFromPublicKey(kpB.publicKey), publicKey: kpB.publicKey, secretKey: kpB.secretKey }

  const streamReceivedByB: unknown[] = []
  let mgrB!: ReturnType<typeof peer.createPeerHandshakeManager>
  const mgrA = peer.createPeerHandshakeManager({
    identity: idA,
    sendRelay: (hubId, _toId, channelId, payload) => {
      mgrB.handleRelay(hubId, idA.nodeId, channelId, payload)
      return true
    },
    getKnownPeer: (nid) => (nid === idB.nodeId ? { nodeId: idB.nodeId, publicKey: idB.publicKey, fullTrust: true } : undefined),
    getLocalPermissions: () => ({ name: 'Alpha', workbench: true, syncTasks: true }),
    verifyAndConsumeInvite: () => false,
    onAutoPairWithInvite() {},
    onQueueSasApproval() {},
    onRouteEstablished(route) {
      expect(route.isReady()).toBe(false) // responder hello has not arrived yet
      // Simulate live workbench channel pushing a node.changed stream event synchronously inside onRouteEstablished!
      route.sendStream('wb-1', { kind: 'node', payload: { type: 'node.changed' } })
    },
    onRouteUpdated() {},
    onRouteClosed() {},
    onExecuteRequest: async () => ({}),
    onStreamPacket() {},
    onReleaseChannel() {}
  })
  let routeOnB: peer.PeerRouteLink | undefined
  mgrB = peer.createPeerHandshakeManager({
    identity: idB,
    capabilities: NODE_CAPABILITIES.filter(cap => !legacy || cap !== 'task-progression-v1'),
    sendRelay: (hubId, _toId, channelId, payload) => {
      mgrA.handleRelay(hubId, idB.nodeId, channelId, payload)
      return true
    },
    getKnownPeer: (nid) => (nid === idA.nodeId ? { nodeId: idA.nodeId, publicKey: idA.publicKey, fullTrust: true } : undefined),
    getLocalPermissions: () => ({ name: 'Beta', workbench: true, syncTasks: true }),
    verifyAndConsumeInvite: () => false,
    onAutoPairWithInvite() {},
    onQueueSasApproval() {},
    onRouteEstablished(route) {
      routeOnB = route
      route.sendStream('wb-2', { kind: 'node', payload: { type: 'node.changed' } })
    },
    onRouteUpdated() {},
    onRouteClosed() {},
    onExecuteRequest: async () => ({}),
    onStreamPacket(_peerId, _channel, data) {
      streamReceivedByB.push(data)
    },
    onReleaseChannel() {}
  })

  try {
    const establishedA = await mgrA.initiatePeerChannel({
      hubId: 'hub_a',
      targetNodeId: idB.nodeId,
      localName: 'Alpha'
    })
    expect(establishedA.isReady()).toBe(true)
    expect(establishedA.workbench).toBe(true)
    expect(routeOnB?.isReady()).toBe(true)
    expect(routeOnB?.workbench).toBe(true)
    expect(streamReceivedByB).toHaveLength(1)
    for (const route of [establishedA, routeOnB!]) {
      expect(route.syncTasks).toBe(!legacy)
      route.sendPermissions('changed', { name: 'Updated', workbench: true, syncTasks: true })
      if (legacy) {
        await expect(route.call({ op: 'workbench', method: 'task.list' })).rejects.toThrow('未协商')
        await expect(route.call({
          op: 'delegate', action: 'start', origin: { botId: 'harbor-task', sessionId: 'old' }
        })).rejects.toThrow('未协商')
        await expect(route.call({ op: 'delegate', action: 'status', sessionId: 'previous' })).resolves.toEqual({})
        await expect(route.call({ op: 'taskSync', versionVector: {} })).rejects.toThrow('未协商')
        await expect(route.call({ op: 'task', command: { action: 'complete', id: 'old' } })).rejects.toThrow('未协商')
      }
    }
    expect(establishedA.syncTasks).toBe(!legacy)
    expect(routeOnB!.syncTasks).toBe(!legacy)
  } finally {
    mgrA.closeAll()
    mgrB.closeAll()
  }
})
