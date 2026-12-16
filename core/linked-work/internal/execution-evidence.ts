import type { TaskRecord } from '@harbor/contracts'

// Preserve the historic resolution rule, but never pass history or review data
// to a dispatch store. Only pair-specific, timestamped evidence crosses over.
export function executionEvidence(task: Pick<TaskRecord, 'id' | 'linked' | 'history'>) {
  const resolved = new Map<string, Map<string, number>>()
  for (const h of task.history) {
    if (h.action !== 'execution' || !h.dispatch || !h.worker || !h.note.trim() || !Number.isFinite(h.time)) continue
    const byWorker = resolved.get(h.dispatch) ?? new Map<string, number>()
    byWorker.set(h.worker, Math.max(byWorker.get(h.worker) ?? -Infinity, h.time))
    resolved.set(h.dispatch, byWorker)
  }
  return {
    id: task.id,
    linked: task.linked?.slice(),
    resolved(dispatch: string, worker: string, finished: number) {
      const time = resolved.get(dispatch)?.get(worker)
      return time !== undefined && time >= finished
    }
  }
}
