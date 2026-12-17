import type { DatabaseSync } from 'node:sqlite'
import { taskOperation, type TaskRecord } from '@harbor/contracts'

function lifecycle(status: string) {
  switch (status) {
    case 'todo': case 'done': case 'cancelled': return status
    case 'in_progress': case 'needs_me': case 'queued': case 'running':
    case 'tracking': case 'waiting': case 'review': case 'failed': return 'in_progress'
    default: throw Error('Unknown task status')
  }
}

export function taskDocument(t: TaskRecord) {
  const { id, title, description, acceptance, bot, priority, tags, parent, depends,
    planned, due, source, version, archived, created, author, linked, schedule } = t
  const history: TaskRecord['history'] = []
  for (const event of t.history) {
    const op = taskOperation(event)
    if (op) history.push(op)
  }
  return { id, title, description, acceptance, bot, priority, tags, parent, depends, followUpOf: t.followUpOf,
    planned, due, source, version, archived, created, author, linked, schedule, status: lifecycle(t.status), history }
}

export function createTaskRepository(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
  const write = db.prepare('INSERT OR REPLACE INTO tasks(id,data) VALUES(?,?)')
  return {
    sequence: Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='tasks'").get()?.seq ?? 0),
    list() {
      return db.prepare('SELECT data FROM tasks ORDER BY id').all().map(row =>
        JSON.parse(String(row.data)) as TaskRecord)
    },
    save(t: TaskRecord) { write.run(t.id, JSON.stringify(taskDocument(t))) },
    remove(id: number) { db.prepare('DELETE FROM tasks WHERE id=?').run(id) }
  }
}
