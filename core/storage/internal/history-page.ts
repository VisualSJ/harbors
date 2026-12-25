import type { DatabaseSync } from 'node:sqlite'
import type {
  AgentEventEnvelope, AgentHistoryGap, AgentHistoryPage, AgentHistoryQuery
} from '@harbor/contracts'
import { isSessionAgentEvent, salvageTurnStartedEvent } from '@harbor/contracts'

export const MAX_HISTORY_BYTES = 2 * 1024 * 1024
const MAX_SALVAGE_TURN_RAW_BYTES = 16 * 1024 * 1024
const MAX_SEQ = Number.MAX_SAFE_INTEGER

type Span = AgentHistoryGap | {
  fromSeq: number
  toSeq: number
  envelope: AgentEventEnvelope
  bytes: number
}

function decode(row: Record<string, unknown>, maxBytes: number): Span {
  const seq = Number(row.seq)
  const invalid: AgentHistoryGap = { fromSeq: seq, toSeq: seq, reason: 'invalid' }
  const oversized: AgentHistoryGap = { fromSeq: seq, toSeq: seq, reason: 'oversized' }
  if (typeof row.timestamp_ms !== 'number' || !row.matches) {
    return row.oversized ? oversized : invalid
  }
  if (typeof row.payload !== 'string') {
    return row.oversized ? oversized : invalid
  }
  const sessionId = String(row.session_id)
  const workspaceId = String(row.workspace_id)
  const timestampMs = row.timestamp_ms
  try {
    const rawEvent: unknown = JSON.parse(row.payload)
    if (!isSessionAgentEvent(rawEvent)) {
      return row.oversized ? oversized : invalid
    }
    if (!row.oversized) {
      const envelope: AgentEventEnvelope = {
        sessionId,
        workspaceId,
        seq,
        timestampMs,
        event: rawEvent
      }
      const bytes = Buffer.byteLength(JSON.stringify(envelope))
      if (bytes <= maxBytes) return { fromSeq: seq, toSeq: seq, envelope, bytes }
    }
    if (rawEvent.type === 'turn.started') {
      const salvaged = salvageTurnStartedEvent(rawEvent, {
        maxEnvelopeBytes: maxBytes,
        sessionId,
        workspaceId,
        seq,
        timestampMs
      })
      if (salvaged && isSessionAgentEvent(salvaged)) {
        const envelope: AgentEventEnvelope = {
          sessionId,
          workspaceId,
          seq,
          timestampMs,
          event: salvaged
        }
        const bytes = Buffer.byteLength(JSON.stringify(envelope))
        if (bytes <= maxBytes) return { fromSeq: seq, toSeq: seq, envelope, bytes }
      }
    }
    return oversized
  } catch {
    return row.oversized ? oversized : invalid
  }
}

function boundary(left: Span | undefined, right: Span | undefined): boolean {
  const a = left && 'envelope' in left ? left.envelope.event : undefined
  const b = right && 'envelope' in right ? right.envelope.event : undefined
  if (a?.type === 'turn.finished' || b?.type === 'turn.started') return true
  const before = a && 'turnId' in a ? a.turnId : undefined
  const after = b && 'turnId' in b ? b.turnId : undefined
  if (!before && !after) return true
  return !!before && !!after && before !== after
}

// Keep the requested edge. If the opposite edge cuts through a turn, drop
// just that fragment when a complete boundary is available within this page.
function align(spans: Span[], extra: Span, forward: boolean) {
  // Metadata next to a huge turn must not become a page by itself.
  const inTurn = (span: Span) => 'envelope' in span && 'turnId' in span.envelope.event
  if (forward) {
    if (boundary(spans.at(-1), extra)) return
    const firstTurn = spans.findIndex(inTurn)
    if (firstTurn < 0) return
    for (let i = spans.length - 1; i > firstTurn; --i) {
      if (boundary(spans[i - 1], spans[i])) {
        spans.splice(i)
        return
      }
    }
  } else {
    if (boundary(extra, spans[0])) return
    const lastTurn = spans.findLastIndex(inTurn)
    for (let i = 1; i <= lastTurn; ++i) {
      if (boundary(spans[i - 1], spans[i])) {
        spans.splice(0, i)
        return
      }
    }
  }
}

export function createHistoryReader(db: DatabaseSync) {
  const tail = db.prepare(`
    SELECT seq FROM agent_events WHERE session_id = ? AND seq BETWEEN 1 AND ${MAX_SEQ}
      AND typeof(seq) = 'integer' ORDER BY seq DESC LIMIT 1
  `)
  // Node 22 treats numbered SQLite placeholders as named parameters, not positional slots.
  const ordered = (order: 'DESC' | 'ASC') => db.prepare(`
    SELECT session_id, seq, workspace_id,
      workspace_id = (SELECT workspace_id FROM sessions WHERE session_id = :id) AS matches,
      CASE WHEN typeof(timestamp_ms) = 'integer' AND timestamp_ms BETWEEN 0 AND ${MAX_SEQ}
        THEN timestamp_ms END AS timestamp_ms,
      octet_length(event_json) > :bytes AS oversized,
      CASE WHEN typeof(event_json) = 'text' AND (
        octet_length(event_json) <= :bytes OR (
          octet_length(event_json) <= ${MAX_SALVAGE_TURN_RAW_BYTES}
          AND instr(event_json, '"turn.started"') > 0
        )
      ) THEN event_json END AS payload
    FROM agent_events WHERE session_id = :id AND seq BETWEEN :first AND :last AND typeof(seq) = 'integer'
    ORDER BY seq ${order}
  `)
  const asc = ordered('ASC')
  const desc = ordered('DESC')

  function lastAgentSeq(id: string): number {
    return Number(tail.get(id)?.seq ?? 0)
  }

  function at(id: string, seq: number, bytes = MAX_HISTORY_BYTES): Span | undefined {
    const row = asc.get({ id, bytes, first: seq, last: seq })
    return row && decode(row, bytes)
  }

  // Iterate, don't materialize an entire SQL result. A sparse sequence may
  // span millions of missing events, represented by one inclusive gap.
  function* ranges(id: string, first: number, last: number, bytes: number, forward: boolean): Generator<Span> {
    let expected = forward ? first : last
    for (const row of (forward ? asc : desc).iterate({ id, bytes, first, last })) {
      const seq = Number(row.seq)
      if (seq !== expected) {
        yield forward
          ? { fromSeq: expected, toSeq: seq - 1, reason: 'missing' }
          : { fromSeq: seq + 1, toSeq: expected, reason: 'missing' }
      }
      yield decode(row, bytes)
      expected = seq + (forward ? 1 : -1)
    }
    if (expected >= first && expected <= last) {
      yield { fromSeq: forward ? expected : first, toSeq: forward ? last : expected, reason: 'missing' }
    }
  }

  function readAgentHistory(id: string, query: AgentHistoryQuery): AgentHistoryPage {
    const { beforeSeq, afterSeq, throughSeq: upper, limit = 160, maxBytes = 512 * 1024 } = query
    if ((afterSeq !== undefined && beforeSeq !== undefined) ||
      [beforeSeq, afterSeq, upper].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)) ||
      !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError('Invalid history bounds')
    }
    const throughSeq = Math.min(upper ?? MAX_SEQ, lastAgentSeq(id))
    const forward = afterSeq !== undefined
    const first = (afterSeq ?? 0) + 1
    const last = Math.min(throughSeq, beforeSeq === undefined ? throughSeq : beforeSeq - 1)
    const budget = Math.min(maxBytes, MAX_HISTORY_BYTES)
    const spans: Span[] = []
    let bytes = 0
    let extra: Span | undefined
    if (last >= first) {
      for (const span of ranges(id, first, last, budget, forward)) {
        const size = ('bytes' in span ? span.bytes : Buffer.byteLength(JSON.stringify(span))) + (spans.length ? 1 : 0)
        // Even a tiny budget must return a gap when a single record cannot fit.
        if (spans.length && (spans.length >= Math.min(500, limit) || bytes + size > budget)) {
          extra = span
          break
        }
        spans.push(span)
        bytes += size
      }
    }
    if (!forward) spans.reverse()
    if (extra) align(spans, extra, forward)

    const events: AgentEventEnvelope[] = []
    const gaps: AgentHistoryGap[] = []
    for (const span of spans) {
      if ('envelope' in span) events.push(span.envelope)
      else {
        const prior = gaps.at(-1)
        if (prior && prior.reason === span.reason && prior.toSeq + 1 === span.fromSeq) {
          gaps[gaps.length - 1] = { ...prior, toSeq: span.toSeq }
        } else gaps.push(span)
      }
    }
    const fromSeq = spans[0]?.fromSeq ?? 0
    const toSeq = spans.at(-1)?.toSeq ?? 0
    const hasOlder = fromSeq > 1
    const hasNewer = toSeq > 0 && toSeq < throughSeq
    return {
      sessionId: id, throughSeq, fromSeq, toSeq, events, gaps, hasOlder, hasNewer,
      partialStart: hasOlder && !boundary(at(id, fromSeq - 1, budget), spans[0]),
      partialEnd: hasNewer && !boundary(spans.at(-1), at(id, toSeq + 1, budget))
    }
  }

  return {
    lastAgentSeq,
    readAgentHistory,
    atOrBefore(id: string, throughSeq: number) {
      const row = desc.get({ id, bytes: MAX_HISTORY_BYTES, first: 1, last: throughSeq })
      const span = row && decode(row, MAX_HISTORY_BYTES)
      return span && 'envelope' in span ? span.envelope : undefined
    },
    listAgentEvents(id: string, after = 0): AgentEventEnvelope[] {
      const events: AgentEventEnvelope[] = []
      for (const row of asc.iterate({ id, bytes: MAX_HISTORY_BYTES, first: after + 1, last: MAX_SEQ })) {
        const span = decode(row, MAX_HISTORY_BYTES)
        if ('envelope' in span) events.push(span.envelope)
      }
      return events
    }
  }
}
