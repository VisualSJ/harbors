import { expect, it, vi } from 'vitest'
import { createTaskService } from '@harbor/core'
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

it('sends nothing before consent and only missing mutations after a live vector exchange', async () => {
  vi.useFakeTimers()
  const local = 'a'.repeat(64)
  const remote = 'b'.repeat(64)
  const tasks = createTaskService(':memory:', { nodeId: local })
  const task = tasks.command({ action: 'create', fields: { title: 'Already shared' } })
  const known = tasks.getVersionVector()
  tasks.command({ action: 'edit', id: task.id, fields: { title: 'New title' } })
  const delta = tasks.exportSyncDelta(known)
  let enabled = false
  const nodes = {
    nodeId: () => local,
    ledgerPeers: () => enabled ? [{ nodeId: remote, name: 'Laptop' }] : [],
    callPeer: vi.fn()
      .mockResolvedValueOnce({ versionVector: known, mutations: [] })
      .mockResolvedValue({ versionVector: delta.versionVector, mutations: [] }),
    publish: vi.fn(), setClockDrift: vi.fn()
  }
  const sync = createTaskSync(() => true, () => nodes, () => tasks, vi.fn())
  try {
    sync.scheduleTaskSync()
    await vi.advanceTimersByTimeAsync(100)
    expect(nodes.callPeer).not.toHaveBeenCalled()
    enabled = true
    sync.scheduleTaskSync()
    await vi.advanceTimersByTimeAsync(100)
    const probe = { op: 'taskSync', versionVector: delta.versionVector }
    expect(delta.mutations.length).toBeGreaterThan(0)
    expect(nodes.callPeer.mock.calls).toEqual([
      [remote, probe], [remote, { ...probe, mutations: delta.mutations }]
    ])
    sync.scheduleTaskSync()
    await vi.advanceTimersByTimeAsync(100)
    expect(nodes.callPeer).toHaveBeenCalledTimes(3)
    expect(nodes.callPeer).toHaveBeenLastCalledWith(remote, probe)
  } finally {
    sync.resetTaskSync()
    tasks.close()
    vi.useRealTimers()
  }
})
