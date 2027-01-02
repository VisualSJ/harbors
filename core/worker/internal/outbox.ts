import type { WorkerDispatch, WorkerNotice } from '@harbor/contracts'
import type { DatabaseSync } from 'node:sqlite'

export function createOutbox(db: DatabaseSync, changed: (id: string) => void) {
  // Keep the old worker-keyed queue intact until its pending watches have drained.
  db.exec(`CREATE TABLE IF NOT EXISTS worker_dispatch_notifications (
    dispatch_id TEXT NOT NULL REFERENCES worker_dispatches(dispatch_id) ON DELETE CASCADE,
    event_seq INTEGER NOT NULL, outcome TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,retry_at_ms INTEGER,created_at_ms INTEGER NOT NULL,
    consumed_at_ms INTEGER, PRIMARY KEY(dispatch_id,event_seq));
    CREATE TABLE IF NOT EXISTS worker_silenced(dispatch_id TEXT NOT NULL PRIMARY KEY REFERENCES worker_dispatches(dispatch_id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS worker_due ON worker_dispatch_notifications(status,retry_at_ms);`)
  function notify(d: WorkerDispatch, seq: number, outcome: WorkerNotice['outcome']) {
    if (d.source !== 'bot' || db.prepare('SELECT 1 FROM worker_silenced WHERE dispatch_id=?').get(d.dispatchId)) return
    if (outcome !== 'waiting_input')
      db.prepare(
        "UPDATE worker_dispatch_notifications SET status='superseded' WHERE dispatch_id=? AND status='pending' AND outcome='waiting_input'"
      ).run(d.dispatchId)
    db.prepare(
      'INSERT OR IGNORE INTO worker_dispatch_notifications(dispatch_id,event_seq,outcome,created_at_ms) VALUES (?,?,?,?)'
    ).run(d.dispatchId, seq, outcome, Date.now())
  }
  // A durable parent turn is the receipt, even when shutdown interrupted the RPC response.
  let claimed = false
  function recover() {
    // Only initial ownership may classify sends interrupted by the previous process.
    // A standby connection or a later receipt scan must not touch a live claim.
    if (!claimed) {
      db.exec("UPDATE worker_dispatch_notifications SET status='unknown' WHERE status='sending'")
      claimed = true
    }
    const unknown = db.prepare(`SELECT n.dispatch_id id,n.event_seq seq,d.parent_session_id parent
      FROM worker_dispatch_notifications n JOIN worker_dispatches d USING(dispatch_id)
      WHERE n.status='unknown'`).all()
    for (const row of unknown) {
      const receipt = db.prepare(`SELECT 1 FROM agent_events WHERE session_id=? AND json_valid(event_json)
        AND json_extract(event_json,'$.type')='turn.started'
        AND (
          (json_extract(event_json,'$.workerNotice.dispatchId')=? AND json_extract(event_json,'$.workerNotice.seq')=?)
          OR EXISTS (
            SELECT 1 FROM json_each(event_json,'$.workerNotice.batch')
            WHERE json_extract(value,'$.dispatchId')=? AND json_extract(value,'$.seq')=?
          )
        ) LIMIT 1`).get(row.parent!, row.id!, row.seq!, row.id!, row.seq!)
      if (receipt) transition(String(row.id), Number(row.seq), 'unknown', 'sent')
    }
  }
  function due() {
    return db
      .prepare(
        `SELECT dispatch_id dispatchId,event_seq seq,outcome,attempts FROM worker_dispatch_notifications
      WHERE status='pending' AND (retry_at_ms IS NULL OR retry_at_ms<=?) ORDER BY rowid`
      )
      .all(Date.now()) as unknown as {
      dispatchId: string
      seq: number
      outcome: WorkerNotice['outcome']
      attempts: number
    }[]
  }
  function transition(id: string, seq: number, from: string, to: string, delay?: number) {
    const updated = (
      db
        .prepare(
          `UPDATE worker_dispatch_notifications SET status=?,retry_at_ms=?,attempts=attempts+?
      WHERE dispatch_id=? AND event_seq=? AND status=?`
        )
        .run(to, delay ? Date.now() + delay : null, delay ? 1 : 0, id, seq, from).changes > 0
    )
    if (updated) changed(id)
    return updated
  }
  function consume(id: string, through: number) {
    const result = db.prepare(
      `UPDATE worker_dispatch_notifications SET status='consumed',consumed_at_ms=?
      WHERE dispatch_id=? AND event_seq<=? AND status IN ('pending','sent','sending','unknown')`
    ).run(Date.now(), id, through)
    if (result.changes) changed(id)
  }
  function retire(parent: string, taskId?: string) {
    const scope = taskId === undefined ? 'parent_session_id=?' : 'parent_session_id=? AND task_id=?'
    const args = taskId === undefined ? [parent] : [parent, taskId]
    db.prepare(`INSERT OR IGNORE INTO worker_silenced SELECT dispatch_id FROM worker_dispatches
      WHERE ${scope} AND finished_at_ms IS NULL`).run(...args)
    db.prepare(
      `UPDATE worker_dispatch_notifications SET status='retired' WHERE status='pending'
      AND dispatch_id IN (SELECT dispatch_id FROM worker_dispatches WHERE ${scope})`
    ).run(...args)
  }
  function isSilenced(id: string) {
    return Boolean(db.prepare('SELECT 1 FROM worker_silenced WHERE dispatch_id=?').get(id))
  }
  return { isSilenced, notify, due, transition, consume, retire, recover }
}
