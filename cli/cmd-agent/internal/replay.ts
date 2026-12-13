import {
  RPC_METHOD, createHarborError, type AgentEventEnvelope, type AgentHistoryPage,
  type HarborError, type SessionRecord
} from '@harbor/contracts'
import type { HarborRpcClient } from '../../rpc-client/index.js'

interface Reader {
  id: string
  cursor: number
  through?: number
  events: AgentEventEnvelope[]
  done: boolean
}

// Subscribe before listing/snapshotting. Each reader has its own fixed upper
// bound. Merge the heads in timestamp order without sorting the entire log.
export async function replayHistory(
  client: HarborRpcClient, sessionId: string, after: number,
  emit: (event: AgentEventEnvelope) => void, stopped: () => boolean
): Promise<HarborError | undefined> {
  const all = sessionId === 'all'
  let ids = [sessionId]
  if (all) {
    const live = await client.call(RPC_METHOD.AGENT_SUBSCRIBE, { sessionId, liveOnly: true })
    if (!live.ok) return live.error
    const sessions = await client.call<SessionRecord[]>(RPC_METHOD.SESSION_LIST, { includeArchived: true })
    if (!sessions.ok) return sessions.error
    ids = sessions.value.map(session => session.sessionId)
  }
  const readers: Reader[] = []
  const limit = Math.max(1, Math.floor(500 / ids.length))
  async function advance(reader: Reader): Promise<HarborError | undefined> {
    while (!reader.done && !reader.events.length && !stopped()) {
      const first = !all && reader.through === undefined
      const response = await client.call<AgentHistoryPage>(first ? RPC_METHOD.AGENT_SUBSCRIBE : RPC_METHOD.AGENT_HISTORY, {
        sessionId: reader.id, afterSeq: reader.cursor, throughSeq: reader.through,
        ...(first ? { paged: true } : {}), limit, maxBytes: 2 * 1024 * 1024
      })
      if (!response.ok) {
        if (all && response.error.code === 'NOT_FOUND') return
        return response.error
      }
      const page = response.value
      if (page.sessionId !== reader.id || !Array.isArray(page.events) ||
          (page.hasNewer && page.toSeq <= reader.cursor)) {
        return createHarborError('INVALID_ARGUMENT', 'Invalid history page or incompatible daemon')
      }
      for (const gap of page.gaps) {
        process.stderr.write(`Incomplete history ${reader.id} #${gap.fromSeq}–${gap.toSeq} (${gap.reason})\n`)
      }
      reader.cursor = page.toSeq
      reader.through = page.throughSeq
      reader.done = !page.hasNewer
      reader.events.push(...page.events)
    }
  }
  for (const id of ids) {
    if (stopped()) return
    const reader: Reader = { id, cursor: after, done: false, events: [] }
    const error = await advance(reader)
    if (error) return error
    if (reader.events.length) readers.push(reader)
  }
  while (readers.length && !stopped()) {
    const next = readers.reduce((left, right) => {
      const a = left.events[0]!
      const b = right.events[0]!
      return (a.timestampMs - b.timestampMs || a.seq - b.seq) <= 0 ? left : right
    })
    emit(next.events.shift()!)
    const error = await advance(next)
    if (error) return error
    if (!next.events.length) readers.splice(readers.indexOf(next), 1)
  }
}
