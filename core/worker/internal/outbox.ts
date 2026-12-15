import type { WorkerDispatch, WorkerNotice } from '@harbor/contracts'
import type { DatabaseSync } from 'node:sqlite'

export function createOutbox(db: DatabaseSync) {
  // Keep the old worker-keyed queue intact until its pending watches have drained.
  db.exec(`CREATE TABLE IF NOT EXISTS worker_dispatch_notifications (
    dispatch_id TEXT NOT NULL REFERENCES worker_dispatches(dispatch_id) ON DELETE CASCADE,
    event_seq INTEGER NOT NULL, outcome TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,retry_at_ms INTEGER,created_at_ms INTEGER NOT NULL,
    consumed_at_ms INTEGER, PRIMARY KEY(dispatch_id,event_seq));
    CREATE TABLE IF NOT EXISTS worker_silenced(dispatch_id TEXT NOT NULL PRIMARY KEY REFERENCES worker_dispatches(dispatch_id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS worker_due ON worker_dispatch_notifications(status,retry_at_ms);
    UPDATE worker_dispatch_notifications SET status='unknown' WHERE status='sending';`)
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
    return (
      db
        .prepare(
          `UPDATE worker_dispatch_notifications SET status=?,retry_at_ms=?,attempts=attempts+?
      WHERE dispatch_id=? AND event_seq=? AND status=?`
        )
        .run(to, delay ? Date.now() + delay : null, delay ? 1 : 0, id, seq, from).changes > 0
    )
  }
  function consume(id: string, through: number) {
    db.prepare(
      `UPDATE worker_dispatch_notifications SET status='consumed',consumed_at_ms=?
      WHERE dispatch_id=? AND event_seq<=? AND status IN ('pending','sent','sending','unknown')`
    ).run(Date.now(), id, through)
  }
  function retire(parent: string) {
    db.prepare(`INSERT OR IGNORE INTO worker_silenced SELECT dispatch_id FROM worker_dispatches
      WHERE parent_session_id=? AND finished_at_ms IS NULL`).run(parent)
    db.prepare(
      `UPDATE worker_dispatch_notifications SET status='retired' WHERE status='pending'
      AND dispatch_id IN (SELECT dispatch_id FROM worker_dispatches WHERE parent_session_id=?)`
    ).run(parent)
  }
  return { notify, due, transition, consume, retire }
}
