import type { SessionRecord, TaskRecord } from '@harbor/contracts'

// Keep live waits out of the persisted state machine. A discussion has no open TaskRun.
export function taskState(
  t: TaskRecord,
  get: (id: string) => SessionRecord | null | undefined
): Pick<TaskRecord, 'signal' | 'actionSession'> {
  if (t.archived || t.status === 'done' || t.status === 'cancelled' || t.status === 'todo' ||
      t.attention === 'review') return {}
  const linked = (t.linked ?? []).map(get)
    .filter((s): s is SessionRecord => !!s && s.management !== 'archived')
  const sessions = linked.map(s => s.execution ?? { status: s.status, sessionId: s.sessionId, pendingApprovalCount: s.pendingApprovalCount, reason: undefined })
  // A dependent request cannot be granted until the owner's decision is settled.
  if (t.pending || t.discussion) {
    const ownerWait = sessions.some(s => !s.reason && (s.status === 'waiting_input' || s.status === 'waiting_approval'))
    if (!ownerWait && sessions.some(s => s.reason && (s.status === 'waiting_input' || s.status === 'waiting_approval')))
      return t.phase === 'discussing' ? { signal: 'decision' } : {}
  }
  const approval = sessions.find(s => s.pendingApprovalCount || s.status === 'waiting_approval')
  if (approval) return { signal: 'approval', actionSession: approval.sessionId }
  const input = sessions.find(s => s.status === 'waiting_input')
  if (input) return { signal: 'input', actionSession: input.sessionId }
  const decision = linked.find(s => s.interaction?.kind === 'confirm' && !s.interaction.busy)
  if (decision && t.attention !== 'failed') return { signal: 'decision', actionSession: decision.sessionId }
  if (t.status === 'needs_me') return {}
  const active = sessions.find(s => s.status === 'running')
  if (t.phase === 'discussing') return { signal: active ? 'working' : 'decision' }
  if (t.phase !== 'tracking') return {}
  if (sessions.some(s => s.reason === 'uncertain' || s.reason === 'failure')) return { signal: 'checkWorker' }
  if (active?.reason) return { signal: 'worker' }
  if (active) return { signal: 'working', actionSession: active.sessionId }
  // Manual tasks and quiet scheduled checks need no intervention.
  if (t.linked?.length && !/^schedule #\d+$/.test(t.author)) return { signal: 'blocked' }
  return {}
}
