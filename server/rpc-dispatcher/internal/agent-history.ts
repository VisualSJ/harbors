import {
  createHarborError, RPC_METHOD, type AgentEventEnvelope, type AgentHistoryPage, type AgentHistoryQuery,
  type RpcResponse, type SessionId
} from '@harbor/contracts'
import type { IAgentSupervisor, ISessionService } from '@harbor/core'

const MAX_REPLAY_BYTES = 2 * 1024 * 1024
const MAX_REPLAY_COUNT = 500

// Budget the live snapshot independently of the history page. A long queue of
// approvals must not be serialized as one giant string or silently truncated.
function snapshotFits(page: AgentHistoryPage): boolean {
  let bytes = Buffer.byteLength('{"pendingApprovals":[],"configOptions":[]}')
  for (const list of [page.pendingApprovals ?? [], page.configOptions ?? []]) {
    for (const [index, entry] of list.entries()) {
      bytes += Buffer.byteLength(JSON.stringify(entry)) + (index ? 1 : 0)
      if (bytes > MAX_REPLAY_BYTES) return false
    }
  }
  return true
}

function parseQuery(params: Record<string, unknown>): AgentHistoryQuery | null {
  const query: Record<string, number> = {}
  for (const name of ['afterSeq', 'beforeSeq', 'throughSeq', 'limit', 'maxBytes']) {
    const value = params[name]
    if (value === undefined) continue
    const min = name === 'limit' || name === 'maxBytes' ? 1 : 0
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) return null
    query[name] = value
  }
  return query.beforeSeq !== undefined && query.afterSeq !== undefined ? null : query
}

export function createAgentSubscriptions(supervisor: IAgentSupervisor, sessions: ISessionService) {
  let all = false
  const subscribed = new Set<SessionId>()
  const excluded = new Set<SessionId>()

  function remove(id: SessionId) {
    subscribed.delete(id)
    excluded.delete(id)
  }

  function handle(
    id: string, method: string, params: Record<string, unknown>, remote: boolean
  ): RpcResponse {
    const invalid = () => ({ id, error: createHarborError('INVALID_ARGUMENT', 'Invalid agent history query') })
    const tooLarge = () => ({ id, error: createHarborError(
      'BACKPRESSURE', 'Use paged agent.subscribe and agent.history to read this history'
    ) })
    const subscribe = method === RPC_METHOD.AGENT_SUBSCRIBE
    const paged = params.paged === true
    const target = params.sessionId ?? (subscribe && !paged ? 'all' : undefined)
    if (typeof target !== 'string' || !target.trim()) return invalid()
    if (method === RPC_METHOD.AGENT_UNSUBSCRIBE) {
      if (target === 'all') {
        all = false
        subscribed.clear()
        excluded.clear()
      } else {
        subscribed.delete(target)
        if (all) excluded.add(target)
      }
      return { id, result: { sessionId: target, unsubscribed: true } }
    }

    const query = parseQuery(params)
    if (!query || (params.paged !== undefined && typeof params.paged !== 'boolean')) return invalid()
    if (target === 'all') {
      if (!subscribe || paged) return invalid()
      if (remote) return { id, error: createHarborError('UNAUTHORIZED', 'Subscribe to one session at a time') }
    } else if (!sessions.getSession(target)) {
      return { id, error: createHarborError('NOT_FOUND', 'Session not found') }
    }
    if (!subscribe) return { id, result: supervisor.readAgentHistory(target, query) }
    if (query.beforeSeq !== undefined || query.throughSeq !== undefined) return invalid()

    if (paged) {
      // Claim interest first. Events can arrive on the socket before the
      // initial page; its throughSeq separates replay from the live stream.
      const existing = subscribed.has(target)
      const muted = excluded.delete(target)
      subscribed.add(target)
      let ready = false
      try {
        const page = supervisor.readAgentHistory(target, query, true)
        if (!snapshotFits(page)) {
          return { id, error: createHarborError(
            'BACKPRESSURE', 'Live approval and configuration snapshot too large. Read agent.history separately.'
          ) }
        }
        ready = true
        return { id, result: page }
      } finally {
        if (!ready) {
          if (!existing) subscribed.delete(target)
          if (muted) excluded.add(target)
        }
      }
    }

    // Older clients expect a complete array. Fail explicitly on incomplete
    // history and leave subscriptions unchanged; never send a truncated array.
    const replay: AgentEventEnvelope[] = []
    let bytes = 2
    if (params.liveOnly !== true) {
      const cursors = params.afterSeqBySession
      if (cursors !== undefined && (!cursors || typeof cursors !== 'object' || Array.isArray(cursors))) return invalid()
      const ids = target === 'all' ? sessions.listSessions().map(s => s.sessionId) : [target]
      for (const sessionId of ids) {
        const cursor = (cursors as Record<string, unknown> | undefined)?.[sessionId] ?? query.afterSeq ?? 0
        if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) return invalid()
        const page = supervisor.readAgentHistory(sessionId, {
          afterSeq: cursor, limit: MAX_REPLAY_COUNT, maxBytes: MAX_REPLAY_BYTES
        })
        if (page.hasNewer || page.gaps.length || replay.length + page.events.length > MAX_REPLAY_COUNT) return tooLarge()
        for (const event of page.events) {
          bytes += Buffer.byteLength(JSON.stringify(event)) + 1
          if (bytes > MAX_REPLAY_BYTES) return tooLarge()
          replay.push(event)
        }
      }
    }
    if (target === 'all') {
      all = true
      excluded.clear()
      replay.sort((a, b) => a.timestampMs - b.timestampMs || a.seq - b.seq)
    } else {
      subscribed.add(target)
      excluded.delete(target)
    }
    return { id, result: replay }
  }

  function clear() {
    all = false
    subscribed.clear()
    excluded.clear()
  }

  return {
    handle, remove, clear, size: () => all ? 1 : subscribed.size,
    includes: (id: SessionId) => all ? !excluded.has(id) : subscribed.has(id)
  }
}
