import { taskOperation, type TaskRecord } from '@harbor/contracts'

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
