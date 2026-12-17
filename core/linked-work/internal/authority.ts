import type { TaskRecord } from '@harbor/contracts'

// Admission only. Existing command validation, actor checks and review rules
// remain mandatory even when this operation needs no execution lease.
export function requiresExecution(input: Record<string, unknown>, list: () => readonly TaskRecord[]) {
  const action = input.action
  if (typeof action !== 'string') return false
  if (action === 'followup' || (action === 'reopen' && input.session)) return true
  if (['delegate', 'start', 'plan', 'workflow', 'schedule', 'resume', 'ask', 'answer', 'track'].includes(action)) return true
  if ((action === 'create' || action === 'edit') && input.minutes !== undefined) return true
  if (action === 'update' && input.author && ['resolved', 'skipped'].includes(String(input.event))) return true
  return action === 'reject' && list().some(t => t.id === input.id && t.linked?.length)
}

export function needsExecutionOwner(t: TaskRecord) {
  return !!t.runs.at(-1)?.uncertain || !!t.runs.at(-1)?.sending || t.runs.some(run => run.end === undefined)
}

export function needsTaskOwner(t: TaskRecord) {
  return needsExecutionOwner(t) || !!t.pending || !!t.discussion || !!t.continuation || t.phase === 'queued'
}
