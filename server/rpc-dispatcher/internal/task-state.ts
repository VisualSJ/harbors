import type { SessionRecord, TaskRecord } from '@harbor/contracts'

// Keep live waits out of the persisted state machine. A discussion has no open TaskRun.
export function taskState(
  t: TaskRecord,
  workers: TaskRecord['workerRuns'],
  get: (id: string) => SessionRecord | null | undefined
): Pick<TaskRecord, 'signal' | 'actionSession'> {
  if (t.archived || t.status === 'done' || t.status === 'cancelled' || t.status === 'todo' ||
      t.attention === 'review') return {}
  const linked = t.linked ?? []
  const sessions = [...linked, ...(workers ?? []).filter(w => w.blocked).map(w => w.worker)]
    .map(get).filter((s): s is SessionRecord => !!s && s.management !== 'archived')
  const approval = sessions.find(s => s.pendingApprovalCount || s.status === 'waiting_approval')
  if (approval) return { signal: 'approval', actionSession: approval.sessionId }
  const input = sessions.find(s => s.status === 'waiting_input')
  if (input) return { signal: 'input', actionSession: input.sessionId }
  if (t.status === 'needs_me') return {}
  const active = sessions.find(s => linked.includes(s.sessionId) &&
    s.status === 'running')
  if (t.phase === 'discussing') return { signal: active ? 'working' : 'decision' }
  if (t.phase !== 'tracking') return {}
  if (active) return { signal: 'working', actionSession: active.sessionId }
  if (workers?.some(w => w.status === 'uncertain')) return { signal: 'checkWorker' }
  if (workers?.some(w => w.blocked && ['pending', 'running'].includes(w.status))) return { signal: 'worker' }
  if (workers?.some(w => w.failures?.length)) return { signal: 'checkWorker' }
  // An explicitly tracked conversation and a quiet scheduled check need no intervention.
  const last = t.runs.at(-1)
  if (last?.kind === 'work' && last.end && !/^schedule #\d+$/.test(t.author)) return { signal: 'blocked' }
  return {}
}
