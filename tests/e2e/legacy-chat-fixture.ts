import { DatabaseSync } from 'node:sqlite'

// #212 used the same transition for take and start on assigned bookmarks.
// Reproduce its two on-disk history copies in a closed, isolated test database.
export function legacyStart(path: string, id: string, author = 'user') {
  const db = new DatabaseSync(path)
  try {
    db.exec("DELETE FROM task_meta WHERE key='legacy-start-212'")
    const row = db.prepare('SELECT data FROM tasks WHERE uid=?').get(id)!
    const task = JSON.parse(String(row.data))
    const last = task.history.at(-1)
    if (last.action !== 'take') throw Error('Expected a manual transition')
    last.action = 'start'
    last.author = author
    const { mutationKey, ...entry } = last
    db.prepare('UPDATE tasks SET data=? WHERE uid=?').run(JSON.stringify(task), id)
    db.prepare(`UPDATE task_mutations SET payload_json=? WHERE task_uid=?
      AND origin_node_id || ':' || origin_seq=?`).run(JSON.stringify(entry), id, mutationKey)
  } finally {
    db.close()
  }
}
