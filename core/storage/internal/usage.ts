import type { DatabaseSync } from 'node:sqlite'
import { isSessionAgentEvent, type AgentEventEnvelope } from '@harbor/contracts'
import { MAX_HISTORY_BYTES } from './history-page.js'

type Transaction = (write: () => void) => void
const BATCH_SIZE = 128
const tokens = (n?: number) => n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : null

// Each database belongs to one host. No foreign keys to deletable history,
// and no message, title, path, external thread ID or launch JSON in the facts.
export function createUsage(db: DatabaseSync, transaction: Transaction) {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS usage_sessions (
      session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, bot_id TEXT,
      session_kind TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
      agent_kind TEXT, model TEXT, through_seq INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS usage_turns (
      session_id TEXT NOT NULL, seq INTEGER NOT NULL, finished_at_ms INTEGER NOT NULL,
      agent_kind TEXT, model TEXT, outcome TEXT NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
      PRIMARY KEY(session_id, seq)
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO usage_sessions
      (session_id, workspace_id, bot_id, session_kind, created_at_ms, agent_kind)
      SELECT session_id, workspace_id, bot_id, session_kind, created_at_ms,
        CASE WHEN json_extract(CASE WHEN json_valid(launch_json) THEN launch_json END, '$.switchedAtSeq') IS NOT NULL
          THEN NULL ELSE agent_kind END
      FROM sessions s WHERE NOT EXISTS
        (SELECT 1 FROM usage_sessions u WHERE u.session_id=s.session_id);
  `))
  const add = db.prepare(`INSERT OR IGNORE INTO usage_sessions
    (session_id, workspace_id, bot_id, session_kind, created_at_ms, agent_kind, model)
    SELECT session_id, workspace_id, bot_id, session_kind, created_at_ms, agent_kind,
      json_extract(launch_json, '$.model') FROM sessions WHERE session_id = ?`)
  const turn = db.prepare(`INSERT OR IGNORE INTO usage_turns
    (session_id, seq, finished_at_ms, agent_kind, model, outcome, input_tokens, output_tokens, cache_read_tokens)
    SELECT session_id, ?, ?, agent_kind, model, ?, ?, ?, ? FROM usage_sessions WHERE session_id = ?`)
  const agent = db.prepare(`UPDATE usage_sessions SET model = CASE WHEN agent_kind IS ? THEN model END,
    agent_kind = ? WHERE session_id = ?`)
  const model = db.prepare('UPDATE usage_sessions SET model = ? WHERE session_id = ?')
  const advance = db.prepare('UPDATE usage_sessions SET through_seq = max(through_seq, ?) WHERE session_id = ?')
  function record(id: string, seq: number, time: number, event: AgentEventEnvelope['event']) {
    if (event.type === 'turn.finished') {
      const usage = event.usage
      turn.run(seq, time, event.outcome, tokens(usage?.inputTokens), tokens(usage?.outputTokens),
        tokens(usage?.cacheReadTokens), id)
    } else if (event.type === 'agent.detected') {
      agent.run(event.agentKind, event.agentKind, id)
    } else if (event.type === 'session.status' && event.agentSwitch) {
      agent.run(event.agentSwitch.to, event.agentSwitch.to, id)
    } else if (event.type === 'config.updated' && isSessionAgentEvent(event)) {
      const value = event.options.find(option => option.id === 'model')?.currentValue
      if (typeof value === 'string') model.run(value, id)
    }
  }

  // Indexed tail probes only at startup. Replay in sequence so switches and
  // model changes apply to subsequent turns, never to an entire old session.
  const pending = new Set(db.prepare(`SELECT u.session_id FROM usage_sessions u JOIN sessions USING(session_id)
    WHERE EXISTS (SELECT 1 FROM agent_events e WHERE e.session_id=u.session_id AND e.seq>u.through_seq
      AND typeof(e.seq)='integer' AND e.seq<=${Number.MAX_SAFE_INTEGER})`)
    .all().map(row => String(row.session_id)))
  const batch = db.prepare(`SELECT seq, CAST(timestamp_ms AS REAL) AS timestamp_ms, CASE WHEN octet_length(event_json) <= ${MAX_HISTORY_BYTES}
    THEN CASE WHEN json_valid(event_json) THEN CASE WHEN json_extract(event_json, '$.type') IN
      ('turn.finished','agent.detected','session.status','config.updated') THEN event_json END END END AS payload
    FROM agent_events WHERE session_id=? AND seq>(SELECT through_seq FROM usage_sessions WHERE session_id=?)
      AND typeof(seq)='integer' AND seq<=${Number.MAX_SAFE_INTEGER}
    ORDER BY seq LIMIT ${BATCH_SIZE}`)
  function replay(id: string) {
    let last = 0
    let count = 0
    for (const row of batch.iterate(id, id)) {
      last = Number(row.seq)
      count++
      if (typeof row.payload !== 'string' || typeof row.timestamp_ms !== 'number' ||
          !Number.isSafeInteger(row.timestamp_ms) || row.timestamp_ms < 0) continue
      let event: unknown
      try { event = JSON.parse(row.payload) } catch { continue }
      if (isSessionAgentEvent(event)) record(id, last, row.timestamp_ms, event)
    }
    if (count) advance.run(last, id)
    return count < BATCH_SIZE
  }
  let timer: NodeJS.Immediate | undefined
  const failed = new Set<string>()
  function schedule() {
    const id = pending.values().next().value
    if (id === undefined) return
    timer = setImmediate(() => {
      let done = false
      try {
        transaction(() => { done = replay(id) })
      } catch (error) {
        // Leave its cursor intact for restart, without starving other sessions.
        failed.add(id)
        process.emitWarning('Usage backfill deferred for one session: ' + String(error))
      }
      if (done || failed.has(id)) pending.delete(id)
      schedule()
    }).unref()
  }
  schedule()

  const totals = db.prepare(`SELECT
    (SELECT count(*) FROM usage_sessions) AS sessions,
    count(*) AS turns, count(DISTINCT date(finished_at_ms / 1000, 'unixepoch')) AS activeDaysUtc,
    count(*) FILTER (WHERE input_tokens IS NULL OR output_tokens IS NULL) AS unknownTurns,
    sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
    sum(cache_read_tokens) AS cacheReadTokens FROM usage_turns`)
  return {
    summary() {
      const row = totals.get()!
      return {
        sessions: Number(row.sessions), turns: Number(row.turns), activeDaysUtc: Number(row.activeDaysUtc),
        unknownTurns: Number(row.unknownTurns), inputTokens: row.inputTokens as number | null,
        outputTokens: row.outputTokens as number | null, cacheReadTokens: row.cacheReadTokens as number | null,
        backfilling: pending.size > 0, deferredSessions: failed.size
      }
    },
    created(id: string) { add.run(id) },
    append({ sessionId, event, seq, timestampMs }: AgentEventEnvelope) {
      if (pending.has(sessionId) || failed.has(sessionId)) return
      record(sessionId, seq, timestampMs, event)
      advance.run(seq, sessionId)
    },
    beforeDelete(id: string) {
      // Same transaction as deletion. Never discard an unprocessed tail.
      if (pending.has(id) || failed.has(id)) while (!replay(id)) { /* drain */ }
    },
    close() { if (timer) clearImmediate(timer) }
  }
}
