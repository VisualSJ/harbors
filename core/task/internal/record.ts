import { taskOperation, type TaskRecord } from '@harbor/contracts'

function lifecycle(status: string) {
  switch (status) {
    case 'todo': case 'done': case 'cancelled': return status
    case 'in_progress': case 'needs_me': case 'queued': case 'running':
    case 'tracking': case 'waiting': case 'review': case 'failed': return 'in_progress'
    default: throw Error('Unknown task status')
  }
}

export function taskDocument(t: TaskRecord) {
  const { id, title, description, acceptance, project, bot, priority, tags, parent, depends,
    due, source, version, archived, created, author, linked, schedule } = t
  const history: TaskRecord['history'] = []
  for (const event of t.history) {
    const op = taskOperation(event)
    if (op) history.push(op)
  }
  return { id, title, description, acceptance, project, bot, priority, tags, parent, depends,
    due, source, version, archived, created, author, linked, schedule, status: lifecycle(t.status), history }
}

// Old callers use event offsets for questions and answers. Preserve the offsets
// without copying task comments into the execution journal.
export function executionJournal(t: TaskRecord) {
  const { phase, attention, stage, steps, checkpoint, continuation, waitReason,
    pending, discussion, openDecisions, deliveryVersion, runs } = t
  const events = t.history.flatMap((event, index) => taskOperation(event) ? [] : [[index, event]])
  if (!events.length && !runs.length && !attention && !stage && !steps && !continuation &&
      !pending && !discussion && !t.delivery && (!phase || phase === 'tracking')) return
  return JSON.stringify({
    phase, attention, stage, steps, checkpoint, continuation, waitReason, pending, discussion,
    openDecisions, deliveryVersion, runs, events, delivery: deliveryVersion ? undefined : t.delivery
  })
}

export function restoreWork(document: TaskRecord, data?: string) {
  if (!data) return document
  const { events, ...work } = JSON.parse(data)
  for (const [index, event] of events) document.history.splice(index, 0, event)
  return { ...document, ...work, status: work.attention ? 'needs_me' : document.status }
}
