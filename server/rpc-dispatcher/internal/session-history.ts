import { redactSharedText, sliceUtf16Safe, createHarborError, err, ok, type AgentEventEnvelope, type AgentHistoryPage, type AgentHistoryQuery } from '@harbor/contracts'

// Project only human-visible conversation fields. Never serialize raw events, IDs
// from the provider, tool payloads, approval details, or internal notices.
export function conversationHistory(
  params: Record<string, unknown>,
  read: (query: AgentHistoryQuery) => AgentHistoryPage,
  shared = false
) {
  const invalid = () => err(createHarborError('INVALID_ARGUMENT', 'Invalid session history query'))
  for (const key of ['from', 'to', 'recent', 'detail', 'before', 'limit', 'offset']) {
    const n = params[key]
    if (n !== undefined && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < (key === 'offset' ? 0 : 1))) return invalid()
  }
  const from = Number(params.from ?? 1)
  const to = Number(params.to ?? Number.MAX_SAFE_INTEGER)
  const limit = Number(params.limit ?? 30)
  const recent = Number(params.recent ?? (params.search || params.from || params.to ? Infinity : 5))
  const offset = Number(params.offset ?? 0)
  const detail = Number(params.detail ?? 0)
  const search = params.search ?? ''
  if (typeof search !== 'string' || search.length > 256 || limit > 100 ||
      (params.recent && recent > 100) || from > to || (offset && !detail)) return invalid()

  let throughSeq = params.before ? Math.min(to, Number(params.before) - 1) : to
  const events: AgentEventEnvelope[] = []
  let incomplete = false
  let continuation: number | undefined
  let nextBefore: number | undefined
  let turns = 0
  // Bound a sparse search even if the log contains millions of tool events.
  if (detail) {
    // Reassemble a streamed reply from the first visible delta, including
    // adjacent chunks across physical pages. Stop at a gap or message boundary.
    let cursor = detail - 1
    scan: for (let i = 0; i < 4; i++) {
      const page = read({ afterSeq: cursor, limit: 500, maxBytes: 2 * 1024 * 1024 })
      for (const item of page.events) {
        if (item.seq !== cursor + 1) { incomplete = true; break scan }
        const first = events[0]?.event
        const event = item.event
        if (first && (first.type !== 'message.delta' || event.type !== 'message.delta' ||
            event.role !== 'assistant' || event.turnId !== first.turnId || event.messageId !== first.messageId)) break scan
        // Reserve the last verified adjacent delta as a continuation cursor.
        // Never point the caller at the next message or across a gap.
        if (i === 3 && page.hasNewer && item === page.events.at(-1)) {
          continuation = item.seq
          break scan
        }
        events.push(item)
        cursor = item.seq
        if (event.type !== 'message.delta' || event.role !== 'assistant') break scan
      }
      if (page.gaps.length) { incomplete = true; break }
      if (!page.hasNewer) break
    }
    events.reverse()
  }
  // Reserve one physical page for the older half of a split search hit.
  // The continuation still scans that page normally if the fragment didn't match.
  const pages = search.length > 1 ? 3 : 4
  let overlap: number | undefined
  for (let pageIndex = 0; !detail && pageIndex < pages && throughSeq >= from; pageIndex++) {
    const page = read({ throughSeq, limit: 500, maxBytes: 2 * 1024 * 1024 })
    incomplete ||= page.gaps.length > 0
    for (let i = page.events.length - 1; i >= 0; i--) {
      const item = page.events[i]!
      if (item.seq < from) break
      events.push(item)
      if (item.event.type === 'turn.started' && ++turns >= recent) break
    }
    if (turns >= recent || !page.hasOlder || page.fromSeq <= from) {
      const earliest = events.at(-1)?.seq
      nextBefore = turns >= recent && earliest && earliest > from ? earliest : undefined
      break
    }
    nextBefore = page.fromSeq
    throughSeq = page.fromSeq - 1
  }

  const first = events.at(-1)
  if (!detail && pages === 3 && nextBefore && turns < recent && first?.seq === nextBefore &&
      first.event.type === 'message.delta' && first.event.role === 'assistant') {
    const older = read({ throughSeq: first.seq - 1, limit: 500, maxBytes: 2 * 1024 * 1024 })
    let cursor = first.seq
    for (let i = older.events.length - 1; i >= 0; i--) {
      const item = older.events[i]!
      const event = item.event
      if (item.seq < from || item.seq !== cursor - 1 || event.type !== 'message.delta' ||
          event.role !== 'assistant' || event.messageId !== first.event.messageId ||
          event.turnId !== first.event.turnId) break
      events.push(item)
      overlap = cursor = item.seq
    }
    if (overlap === older.fromSeq && older.hasOlder && older.partialStart && older.fromSeq > from) {
      // The same message still continues beyond the bounded lookbehind.
      incomplete = true
    }
  }

  const rows: { seq: number; endSeq: number; role: string; text: string }[] = []
  let previous: AgentEventEnvelope | undefined
  for (const item of events.reverse()) {
    const { event, seq } = item
    if (event.type === 'turn.started' && !event.workerNotice && event.userPrompt) {
      rows.push({ seq, endSeq: seq, role: 'user', text: event.userPrompt })
    } else if (event.type === 'message.delta' && event.role === 'assistant') {
      const prior = previous?.event
      if (prior?.type === 'message.delta' && prior.role === 'assistant' &&
          prior.turnId === event.turnId && prior.messageId === event.messageId && previous!.seq === seq - 1) {
        const last = rows.at(-1)!
        last.text += event.delta
        last.endSeq = seq
      } else rows.push({ seq, endSeq: seq, role: 'assistant', text: event.delta })
    } else if (event.type === 'session.status' && event.agentSwitch) {
      rows.push({ seq, endSeq: seq, role: 'switch', text: event.agentSwitch.from + ' → ' + event.agentSwitch.to })
    }
    previous = item
  }
  // Mask after joining streamed deltas, before search, preview and detail offsets.
  if (shared) {
    for (const row of rows) row.text = redactSharedText(row.text)
  }
  const needle = search.toLowerCase()
  const matches = rows.filter(row => !needle || row.text.toLowerCase().includes(needle))
  if (overlap !== undefined && matches[0]?.seq === overlap) {
    nextBefore = overlap > from ? overlap : undefined
  }
  const selected = matches.slice(-limit)
  if (matches.length > limit) nextBefore = selected[0]!.seq
  const items = selected.map(row => {
    const text = sliceUtf16Safe(row.text.slice(offset), detail ? 32768 : 1500)
    const nextDetail = continuation && offset + text.length >= row.text.length ? continuation : undefined
    return {
      ...row, text, truncated: Boolean(continuation) || text.length + offset < row.text.length,
      ...(nextDetail ? { nextDetail } : {})
    }
  })
  return ok({ items, nextBefore, incomplete })
}
