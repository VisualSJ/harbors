import type { DatabaseSync } from 'node:sqlite'
import type { AgentEvent, AgentEventEnvelope } from '@harbor/contracts'
import { MAX_HISTORY_BYTES } from './history-page.js'

const BATCH = 128

// The original table remains authoritative. The suffix records the contiguous
// area we have indexed, including gaps. Opening an old store scans no events.
export function createEventIndex(db: DatabaseSync, transaction: (write: () => void) => void) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_event_types (
      session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY (session_id, type, seq)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_event_suffix (
      session_id TEXT PRIMARY KEY, first_seq INTEGER NOT NULL, through_seq INTEGER NOT NULL
    ) WITHOUT ROWID;
  `)
  const add = db.prepare('INSERT OR IGNORE INTO agent_event_types (session_id, type, seq) VALUES (?, ?, ?)')
  const advance = db.prepare(`
    INSERT INTO agent_event_suffix VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      first_seq = CASE WHEN through_seq + 1 = excluded.first_seq THEN first_seq ELSE excluded.first_seq END,
      through_seq = excluded.through_seq
  `)
  const bounds = db.prepare('SELECT first_seq, through_seq FROM agent_event_suffix WHERE session_id = ?')
  const setBounds = db.prepare('INSERT OR REPLACE INTO agent_event_suffix VALUES (?, ?, ?)')
  const latest = db.prepare(`
    SELECT seq FROM agent_event_types
    WHERE session_id = ? AND type = ? AND seq BETWEEN ? AND ? ORDER BY seq DESC LIMIT 1
  `)
  // Return only a bounded discriminator, never the bodies of unrelated events.
  const batch = db.prepare(`
    SELECT seq, CASE WHEN octet_length(event_json) <= ${MAX_HISTORY_BYTES}
      THEN CASE WHEN json_valid(event_json) THEN substr(json_extract(event_json, '$.type'), 1, 64) END END AS type
    FROM agent_events WHERE session_id = ? AND seq >= 1 AND seq < ? AND typeof(seq) = 'integer'
    ORDER BY seq DESC LIMIT ${BATCH}
  `)
  const deleteTypes = db.prepare('DELETE FROM agent_event_types WHERE session_id = ?')
  const deleteBounds = db.prepare('DELETE FROM agent_event_suffix WHERE session_id = ?')

  return {
    append({ sessionId, event, seq }: AgentEventEnvelope) {
      add.run(sessionId, event.type, seq)
      advance.run(sessionId, seq, seq)
    },
    remove(sessionId: string) {
      deleteTypes.run(sessionId)
      deleteBounds.run(sessionId)
    },
    find(sessionId: string, type: AgentEvent['type'], tail: number, through: number,
      read: (seq: number) => AgentEventEnvelope | undefined): AgentEventEnvelope | undefined {
      const state = bounds.get(sessionId)
      let floor = state?.through_seq === tail ? Number(state.first_seq) : tail + 1
      while (through >= 1) {
        const hit = floor <= through && latest.get(sessionId, type, floor, through)
        if (hit) {
          const candidate = read(Number(hit.seq))
          if (candidate?.event.type === type) return candidate
          // A damaged payload must not hide an earlier valid match.
          through = Number(hit.seq) - 1
          continue
        }
        if (floor <= 1) break
        transaction(() => {
          const rows = batch.all(sessionId, floor)
          for (const row of rows) {
            if (typeof row.type === 'string') add.run(sessionId, row.type, row.seq!)
          }
          floor = rows.length < BATCH ? 1 : Number(rows.at(-1)!.seq)
          setBounds.run(sessionId, floor, tail)
        })
      }
      return undefined
    }
  }
}
