import type { DatabaseSync } from 'node:sqlite'
import type { SessionQueue } from '@harbor/contracts'

export interface StoredQueue extends SessionQueue {
  stopSeq?: number
  insertSeq?: number
  afterSeq?: number
  acceptedSeq?: number
  acceptedUnknownSeq?: number
  deliveredClientIds?: string[]
}

// Keep the list and its delivery cursor in one atomic SQLite write.
export function createMessageQueues(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS session_queues(session_id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  const lookup = db.prepare('SELECT data FROM session_queues WHERE session_id=?')
  const save = db.prepare('INSERT OR REPLACE INTO session_queues VALUES (?,?)')
  const ready = db.prepare("SELECT session_id FROM session_queues WHERE json_array_length(data,'$.items') > 0")
  function get(id: string): StoredQueue {
    const data = lookup.get(id)?.data
    return data ? JSON.parse(String(data)) : { version: 0, items: [] }
  }
  function put(id: string, queue: StoredQueue) {
    queue.version++
    save.run(id, JSON.stringify(queue))
  }
  for (const row of ready.all()) {
    const id = String(row.session_id)
    const queue = get(id)
    if (queue.sending) {
      queue.paused = 'unknown'
      delete queue.sending
      put(id, queue)
    }
  }
  return { get, put, pending: () => ready.all().map(row => String(row.session_id)) }
}
