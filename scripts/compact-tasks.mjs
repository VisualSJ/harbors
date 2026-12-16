// Offline, one-time migration. Never run from a plugin or during daemon startup.
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'

import { taskDocument } from '../core/dist/task/internal/record.js'

export function compact(task) {
  const result = taskDocument(task)
  const history = result.history
  for (const run of task.runs ?? []) {
    if (run.session && !history.some(e => e.session === run.session)) {
      history.push({time:run.start, action:'link', author:run.bot, note:'', session:run.session})
    }
  }
  result.history = history.sort((a,b) => a.time - b.time)
  return JSON.parse(JSON.stringify(result))
}

function check(db) {
  if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw Error('Integrity check failed')
}

function records(db) {
  return db.prepare('SELECT id,data FROM tasks ORDER BY id').all().map(({id,data}) => {
    const task = JSON.parse(data)
    if (task.id !== id) throw Error('Task ID mismatch ' + id)
    return task
  })
}

export function migrate(home, apply = false) {
  const path = join(home,'data','state.db')
  const artifacts = join(home,'data','task-artifacts')
  if (apply && existsSync(join(home,'run','daemon.sock'))) throw Error('Stop the daemon first')
  if (!existsSync(path)) throw Error('No state.db')
  const db = new DatabaseSync(path, {readOnly:!apply})
  let moved = false
  let backup
  try {
    db.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN')
    check(db)
    const before = records(db)
    const after = before.map(compact)
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_deliveries'").get()
    const report = {
      tasks:after.length, changed:after.filter((t,i) => !isDeepStrictEqual(t,before[i])).length,
      events:before.reduce((n,t)=>n+t.history.length,0), kept:after.reduce((n,t)=>n+t.history.length,0),
      comments:after.flatMap(t=>t.history).filter(e=>e.action==='comment').length,
      links:after.flatMap(t=>t.history).filter(e=>e.session).length,
      deliveries:table ? db.prepare('SELECT count(*) n FROM task_deliveries').get().n : 0
    }
    if (!apply || (!report.changed && !table)) return report
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_deliveries'").get()
        && db.prepare('SELECT 1 FROM session_deliveries LIMIT 1').get())
      throw Error('New deliveries already exist. Do not mix generations.')
    if (before.some(t => t.runs?.some(r=>!r.end && (r.sending || r.uncertain || t.phase==='running'))))
      throw Error('Check unfinished dispatches before migration')
    backup = join(home,'backups','tasks-' + Date.now())
    mkdirSync(backup,{recursive:true, mode:0o700})
    const snapshot = join(backup,'state.db')
    const source = new DatabaseSync(path,{readOnly:true})
    try { source.prepare('VACUUM INTO ?').run(snapshot) } finally { source.close() }
    const copy = new DatabaseSync(snapshot,{readOnly:true})
    try {
      check(copy)
      if (!isDeepStrictEqual(records(copy),before)) throw Error('Snapshot mismatch')
    } finally { copy.close() }
    const update = db.prepare('UPDATE tasks SET data=? WHERE id=?')
    for (const t of after) update.run(JSON.stringify(t),t.id)
    db.exec('DROP TABLE IF EXISTS task_deliveries')
    if (!isDeepStrictEqual(records(db),after)) throw Error('Readback mismatch')
    check(db)
    if (existsSync(artifacts)) {
      renameSync(artifacts,join(backup,'task-artifacts'))
      moved = true
    }
    db.exec('COMMIT')
    return {...report,backup}
  } catch(error) {
    if (moved) renameSync(join(backup,'task-artifacts'),artifacts)
    throw error
  } finally { db.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , home, flag] = process.argv
  if (!home || (flag && flag !== '--apply')) throw Error('Usage: node scripts/compact-tasks.mjs HOME [--apply]')
  process.umask(0o077)
  console.log(migrate(resolve(home),flag === '--apply'))
}
