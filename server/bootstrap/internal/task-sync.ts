import type { TaskMutation } from '@harbor/contracts'
import type { createNodes } from '../../nodes/index.js'
import type { createTaskService } from '@harbor/core'

export function createTaskSync(
  available: (id: 'task') => boolean,
  getNodes: () => Pick<ReturnType<typeof createNodes>, 'ledgerPeers' | 'nodeId' | 'callPeer' | 'setClockDrift' | 'publish'>,
  getTasks: () => Pick<ReturnType<typeof createTaskService>, 'setNodeId' | 'setSyncPeerEnabled' | 'exportSyncDelta' | 'getVersionVector' | 'applySyncBatch'>,
  tick: () => void
) {
  let syncingTaskPeers = new Set<string>()
  const dirtyTaskPeers = new Set<string>()
  let syncAll = false
  let taskSyncDebounce: ReturnType<typeof setTimeout> | undefined

  function scheduleTaskSync(peerId?: string) {
    if (!available('task')) return
    if (peerId) dirtyTaskPeers.add(peerId)
    else syncAll = true
    if (taskSyncDebounce) return
    taskSyncDebounce = setTimeout(() => {
      taskSyncDebounce = undefined
      const targets = syncAll ? undefined : [...dirtyTaskPeers]
      syncAll = false
      dirtyTaskPeers.clear()
      void syncTaskPeers(targets)
    }, 60)
    taskSyncDebounce.unref()
  }

  // Each activation owns a separate set. Even an immediate re-enable cannot
  // authorize a response issued by the previous owner.
  function resetTaskSync() {
    clearTimeout(taskSyncDebounce)
    taskSyncDebounce = undefined
    dirtyTaskPeers.clear()
    syncAll = false
    syncingTaskPeers = new Set()
  }

  async function syncTaskPeers(targetIds?: readonly string[]) {
    if (!available('task')) return
    const owner = syncingTaskPeers
    const current = () => owner === syncingTaskPeers && available('task')
    const tasks = getTasks()
    const nodes = getNodes()
    const nid = nodes.nodeId()
    if (nid) tasks.setNodeId(nid)
    const peers = nodes.ledgerPeers().filter((p) => !targetIds || targetIds.includes(p.nodeId))
    for (const peer of peers) {
      if (!current()) return
      if (!nodes.ledgerPeers().some(p => p.nodeId === peer.nodeId)) continue
      if (syncingTaskPeers.has(peer.nodeId)) {
        dirtyTaskPeers.add(peer.nodeId)
        continue
      }
      syncingTaskPeers.add(peer.nodeId)
      try {
        tasks.setSyncPeerEnabled(peer.nodeId, true)
        // Probe the live peer before exporting. A cached vector may predate a
        // restore or unmerge, and starting from {} would replay the first page.
        let outbound: TaskMutation[] = []
        let pullMore = true
        let changed = false
        for (let round = 0; round < 20 && pullMore; round++) {
          const res = (await nodes.callPeer(peer.nodeId, {
            op: 'taskSync',
            versionVector: tasks.getVersionVector(),
            ...(outbound.length > 0 ? { mutations: outbound } : {})
          })) as {
            versionVector: Record<string, number>
            mutations: TaskMutation[]
            hasMore?: boolean
            clockDriftMs?: number
          }
          if (!current()) return
          if (!nodes.ledgerPeers().some((p) => p.nodeId === peer.nodeId)) break
          if (res.clockDriftMs) nodes.setClockDrift(peer.nodeId, res.clockDriftMs)
          let progressed = outbound.some(m => (res.versionVector[m.originNodeId] ?? 0) >= m.originSeq)
          if (res.mutations.length > 0) {
            const applied = tasks.applySyncBatch(peer.nodeId, peer.name, res.mutations)
            if (applied.clockDriftMs) nodes.setClockDrift(peer.nodeId, applied.clockDriftMs)
            if (applied.applied) {
              changed = true
              progressed = true
            }
          }
          if (round > 0 && !progressed) break
          const behind = Object.entries(tasks.getVersionVector()).some(
            ([origin, seq]) => seq > (res.versionVector[origin] ?? 0)
          )
          outbound = behind ? tasks.exportSyncDelta(res.versionVector, 500).mutations : []
          pullMore = Boolean(res.hasMore || outbound.length)
          if (round === 19 && pullMore) scheduleTaskSync(peer.nodeId)
        }
        if (changed) {
          // Commit completed before triggering Bot dispatch or relaying to other ledger peers.
          tick()
          nodes.publish('tasks')
          const others = nodes.ledgerPeers().filter((p) => p.nodeId !== peer.nodeId).map((p) => p.nodeId)
          if (others.length > 0) {
            for (const otherId of others) scheduleTaskSync(otherId)
          }
        }
      } catch {
        // Transient peer disconnect or sync disabled; retry on next event/timer.
      } finally {
        owner.delete(peer.nodeId)
        if (current() && dirtyTaskPeers.has(peer.nodeId)) scheduleTaskSync(peer.nodeId)
      }
    }
  }
  return { scheduleTaskSync, resetTaskSync }
}
