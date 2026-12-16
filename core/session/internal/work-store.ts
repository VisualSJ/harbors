import type { DatabaseSync } from 'node:sqlite'

// A work interval can start before its session is allocated. Keep its cursor and
// interactions together, separate from the durable list of task operations.
export function createSessionWorkStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_work (
      work_id INTEGER PRIMARY KEY, session TEXT, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_deliveries (
      work_id INTEGER NOT NULL, version INTEGER NOT NULL, session TEXT, data TEXT NOT NULL,
      PRIMARY KEY(work_id, version)
    )`)
  const read = db.prepare('SELECT data FROM session_work WHERE work_id=?')
  const write = db.prepare('INSERT OR REPLACE INTO session_work VALUES(?,?,?)')
  const saveDelivery = db.prepare('INSERT OR IGNORE INTO session_deliveries VALUES(?,?,?,?)')
  const readDelivery = db.prepare('SELECT data FROM session_deliveries WHERE work_id=? AND version=?')
  const forget = db.prepare('DELETE FROM session_work WHERE work_id=?')
  return {
    read(id: number): string | undefined {
      const row = read.get(id)
      return row && String(row.data)
    },
    save(id: number, session: string | null, data: string | undefined) {
      if (data) write.run(id, session, data)
      else forget.run(id)
    },
    submit(id: number, version: number, session: string | null, data: string) {
      saveDelivery.run(id, version, session, data)
    },
    delivery: (id: number, version: number) => readDelivery.get(id, version),
    remove(id: number) {
      forget.run(id)
      db.prepare('DELETE FROM session_deliveries WHERE work_id=?').run(id)
    }
  }
}
