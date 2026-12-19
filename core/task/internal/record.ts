import type { DatabaseSync } from 'node:sqlite'
import { taskOperation, type TaskRecord, type TaskStatus } from '@harbor/contracts'

function lifecycle(status: string): TaskStatus {
  switch (status) {
    case 'todo': case 'done': case 'cancelled': return status
    case 'in_progress': case 'needs_me': case 'queued': case 'running':
    case 'tracking': case 'waiting': case 'review': case 'failed': return 'in_progress'
    default: throw Error('Unknown task status')
  }
}

export function normalizeSessionIds(sessionIds?: readonly string[], sessionId?: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const raw = [...(sessionIds ?? []), ...(sessionId ? [sessionId] : [])]
  for (const item of raw) {
    const clean = item.trim()
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

export function taskDocument(t: TaskRecord): TaskRecord {
  const { id, title, description, acceptance, priority, tags, parent, depends,
    planned, due, source, assigneeBotId, sessionIds, sessionId, version, archived, created, author, schedule } = t
  const history: TaskRecord['history'] = []
  for (const event of t.history) {
    const op = taskOperation(event)
    if (op) history.push(op)
  }
  const normalizedAuthor =
    author === 'user' || author === 'system' || /^schedule #\d+$/.test(author) ? author : 'user'
  const linked = normalizeSessionIds(sessionIds, sessionId)
  return {
    id,
    title,
    description: description ?? '',
    acceptance: acceptance ?? '',
    priority: priority ?? 2,
    tags: tags ?? [],
    parent: parent ?? null,
    depends: depends ?? [],
    planned: planned ?? null,
    due: due ?? null,
    source: source ?? '',
    assigneeBotId: typeof assigneeBotId === 'string' && assigneeBotId.trim() ? assigneeBotId.trim() : null,
    sessionIds: linked,
    ...(linked[0] ? { sessionId: linked[0] } : {}),
    ...(t.launchError ? { launchError: t.launchError } : {}),
    version,
    archived: Boolean(archived),
    created,
    author: normalizedAuthor,
    ...(schedule ? { schedule } : {}),
    status: lifecycle(t.status),
    history
  }
}

export function createTaskRepository(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
  const write = db.prepare('INSERT OR REPLACE INTO tasks(id,data) VALUES(?,?)')
  return {
    sequence: Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='tasks'").get()?.seq ?? 0),
    list() {
      return db.prepare('SELECT data FROM tasks ORDER BY id').all().map(row =>
        taskDocument(JSON.parse(String(row.data)) as TaskRecord))
    },
    save(t: TaskRecord) { write.run(t.id, JSON.stringify(taskDocument(t))) },
    remove(id: number) { db.prepare('DELETE FROM tasks WHERE id=?').run(id) }
  }
}
