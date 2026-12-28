import { expect, it, vi } from 'vitest'
import { createTaskSync } from '../../../../server/bootstrap/internal/task-sync.js'

it.each([false, true])('drops an old ledger response after disable (reactivated=%s)', async reactivated => {
  vi.useFakeTimers()
  let enabled = true
  let finish!: (value: unknown) => void
  const nodes = {
    nodeId: () => 'local',
    ledgerPeers: () => [{ nodeId: 'first', name: 'First' }, { nodeId: 'other', name: 'Other' }],
    callPeer: vi.fn(() => new Promise(resolve => { finish = resolve })),
    publish: vi.fn(), setClockDrift: vi.fn()
  }
  const tasks = {
    setNodeId: vi.fn(), setSyncPeerEnabled: vi.fn(), getVersionVector: () => ({}),
    exportSyncDelta: vi.fn(() => ({ versionVector: {}, mutations: [], hasMore: true })),
    applySyncBatch: vi.fn(() => ({ applied: true, insertedCount: 1, updatedCount: 0, cycleFixes: [] }))
  }
  const tick = vi.fn()
  const sync = createTaskSync(() => enabled, () => nodes, () => tasks, tick)
  try {
    sync.scheduleTaskSync()
    await vi.advanceTimersByTimeAsync(70)
    expect(nodes.callPeer).toHaveBeenCalledOnce()
    enabled = false
    sync.resetTaskSync()
    enabled = reactivated
    finish({ versionVector: {}, mutations: [{}], hasMore: true, clockDriftMs: 10 })
    await vi.advanceTimersByTimeAsync(200)
    expect(nodes.setClockDrift).not.toHaveBeenCalled()
    expect(nodes.callPeer).toHaveBeenCalledOnce()
    expect(tasks.applySyncBatch).not.toHaveBeenCalled()
    expect(nodes.publish).not.toHaveBeenCalled()
    expect(tick).not.toHaveBeenCalled()
    if (reactivated) {
      sync.scheduleTaskSync('first')
      await vi.advanceTimersByTimeAsync(70)
      expect(nodes.callPeer).toHaveBeenCalledTimes(2)
    }
  } finally {
    sync.resetTaskSync()
    vi.useRealTimers()
  }
})
