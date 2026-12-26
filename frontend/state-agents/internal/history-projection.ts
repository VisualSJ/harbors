import { isSessionAgentEvent, type AgentEventEnvelope, type AgentHistoryPage, type SessionId } from '@harbor/contracts'
import { createEmptyAgentSession, reduceAgentEvent } from './agent-reducer.js'

/** A cursor may cross a missing physical sequence only when the server reports a gap. */
export function pageEvents(page: AgentHistoryPage, id: SessionId, workspace?: string) {
  const { fromSeq, toSeq, throughSeq, events, gaps } = page
  if (page.sessionId !== id || ![fromSeq, toSeq, throughSeq].every(Number.isSafeInteger) ||
      fromSeq < 0 || toSeq < fromSeq || throughSeq < toSeq || !Array.isArray(events) || !Array.isArray(gaps)) {
    throw new Error('Invalid agent history page')
  }
  if (fromSeq === 0) {
    if (toSeq || events.length || gaps.length) throw new Error('Invalid empty agent history page')
    return []
  }
  const unique = new Map<number, AgentEventEnvelope>()
  for (const event of events) {
    if (!isSessionAgentEvent(event.event) || event.sessionId !== id || (workspace && workspace !== event.workspaceId) ||
        !Number.isSafeInteger(event.seq) || event.seq < fromSeq || event.seq > toSeq) {
      throw new Error('Unexpected agent history event')
    }
    unique.set(event.seq, event)
  }
  const sorted = [...unique.values()].sort((a, b) => a.seq - b.seq)
  let next = fromSeq
  const spans = [...gaps, ...sorted.map(({ seq }) => ({ fromSeq: seq, toSeq: seq }))]
  for (const span of spans.sort((a, b) => a.fromSeq - b.fromSeq)) {
    if (!Number.isSafeInteger(span.fromSeq) || !Number.isSafeInteger(span.toSeq) ||
        span.fromSeq !== next || span.toSeq < span.fromSeq || span.toSeq > toSeq) {
      throw new Error('Unconfirmed agent history gap')
    }
    next = span.toSeq + 1
  }
  if (next !== toSeq + 1) throw new Error('Unconfirmed agent history gap')
  return sorted
}

// Keep the transcript reducer separate from the live runtime projection. Only
// the turn IDs intersecting a prepended page need their newer deltas replayed.
export class HistoryProjection {
  private readonly perTurn = new Map<string, AgentEventEnvelope[]>()
  private readonly transitions: AgentEventEnvelope[] = []
  private readonly empty = createEmptyAgentSession('', '')
  private model = this.empty

  get turns() { return this.model.turns }
  get approvals() { return this.model.approvals }

  apply(events: readonly AgentEventEnvelope[], prepend: boolean, hasOlder: boolean) {
    if (prepend) {
      const touched = new Set<string>()
      for (const { event } of events) {
        if ('turnId' in event && event.type !== 'approval.requested') touched.add(event.turnId)
      }
      const replay = this.transitions.filter(({ event }) => event.type !== 'session.status' || !event.agentSwitch)
      for (const id of touched) {
        for (const item of this.perTurn.get(id) ?? []) replay.push(item)
      }
      replay.sort((a, b) => a.seq - b.seq)
      const older = [...events, ...replay].reduce(reduceAgentEvent, this.empty)
      this.model = {
        ...this.model,
        turns: [...older.turns, ...this.model.turns.filter(turn => !touched.has(turn.turnId))],
        approvals: older.approvals
      }
    } else {
      this.model = events.reduce(reduceAgentEvent, this.model)
    }

    if (!hasOlder) {
      this.perTurn.clear()
      this.transitions.length = 0
      return
    }
    for (const envelope of events) {
      const { event } = envelope
      if (event.type === 'approval.requested' || event.type === 'approval.resolved' ||
          event.type === 'session.status' || event.type === 'agent.exited') {
        this.transitions.push(envelope)
      } else if ('turnId' in event) {
        const group = this.perTurn.get(event.turnId)
        if (group) group.push(envelope)
        else this.perTurn.set(event.turnId, [envelope])
      }
    }
  }
}
