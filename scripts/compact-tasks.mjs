// Offline, one-time migration & maintenance. Never run from a plugin or during daemon startup.
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { createConnection } from 'node:net'
import { resolve, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'

import { taskDocument } from '../core/dist/task/internal/record.js'

export function compact(task) {
  const result = taskDocument(task)
  result.history = result.history.sort((a, b) => a.time - b.time)
  return JSON.parse(JSON.stringify(result))
}

function check(db) {
  if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw Error('Integrity check failed')
}

function hasUidColumn(db) {
  return db.prepare('PRAGMA table_info(tasks)').all().some((c) => c.name === 'uid')
}

function records(db) {
  const v2 = hasUidColumn(db)
  if (v2) {
    return db.prepare('SELECT uid AS id, data FROM tasks ORDER BY uid').all().map(({ id, data }) => {
      const task = JSON.parse(data)
      if (String(task.id) !== String(id)) throw Error('Task ID mismatch ' + id)
      return task
    })
  }
  return db.prepare('SELECT id, data FROM tasks ORDER BY id').all().map(({ id, data }) => {
    const task = JSON.parse(data)
    if (String(task.id) !== String(id)) throw Error('Task ID mismatch ' + id)
    return task
  })
}

function pruneTombstonesAndReflog(db, retentionDays, nowMs) {
  if (!hasUidColumn(db)) return { prunedTombstones: 0, prunedBatches: 0 }
  const cutoff = nowMs - retentionDays * 86_400_000
  const hasBatches = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_merge_batches'").get()
  const hasMutations = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_mutations'").get()
  const hasClocks = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_field_clocks'").get()
  const hasElems = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_set_elements'").get()
  const hasPeers = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_sync_peers'").get()
  const activePeers = hasPeers
    ? db.prepare('SELECT version_vector_json FROM task_sync_peers WHERE enabled=1').all().map((p) => JSON.parse(p.version_vector_json || '{}'))
    : []
  const rows = db.prepare('SELECT uid, deleted_hlc, restore_hlc FROM tasks WHERE deleted_hlc IS NOT NULL').all()
  let prunedTombstones = 0
  for (const r of rows) {
    if (r.restore_hlc && r.restore_hlc > r.deleted_hlc) continue
    const msPart = Number(String(r.deleted_hlc).slice(0, 15))
    if (!Number.isFinite(msPart) || msPart > cutoff) continue
    if (hasMutations && activePeers.length > 0) {
      const muts = db.prepare('SELECT origin_node_id, MAX(origin_seq) AS s FROM task_mutations WHERE task_uid=? GROUP BY origin_node_id').all(r.uid)
      const coveredByAll = activePeers.every((vec) => muts.every((m) => (vec[m.origin_node_id] ?? 0) >= m.s))
      if (!coveredByAll) continue
    }
    db.prepare('DELETE FROM tasks WHERE uid=?').run(r.uid)
    if (hasClocks) db.prepare('DELETE FROM task_field_clocks WHERE task_uid=?').run(r.uid)
    if (hasElems) db.prepare('DELETE FROM task_set_elements WHERE task_uid=?').run(r.uid)
    if (hasMutations) db.prepare('DELETE FROM task_mutations WHERE task_uid=?').run(r.uid)
    prunedTombstones++
  }
  let prunedBatches = 0
  if (hasBatches) {
    const oldBatches = db
      .prepare('SELECT batch_id FROM task_merge_batches WHERE applied_at_ms <= ? OR (rolled_back_at_ms IS NOT NULL AND rolled_back_at_ms <= ?)')
      .all(cutoff, cutoff)
    for (const b of oldBatches) {
      db.prepare('DELETE FROM task_merge_undo_entries WHERE batch_id=?').run(b.batch_id)
      db.prepare('DELETE FROM task_merge_batches WHERE batch_id=?').run(b.batch_id)
      prunedBatches++
    }
  }
  return { prunedTombstones, prunedBatches }
}

export function probeDaemonSocketAlive(sockPath, timeoutMs = 400) {
  return new Promise((resolveProbe) => {
    if (!existsSync(sockPath)) {
      resolveProbe(false)
      return
    }
    let settled = false
    const done = (alive) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolveProbe(alive)
    }
    const socket = createConnection(sockPath)
    socket.setTimeout(timeoutMs, () => done(true))
    socket.once('connect', () => done(true))
    socket.once('error', (err) => {
      const code = err?.code
      if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK') {
        done(false)
        return
      }
      // Permission errors or unexpected busy errors: fail closed as alive.
      done(true)
    })
  })
}

export async function migrate(home, apply = false, pruneDays = 90) {
  const path = join(home, 'data', 'state.db')
  const artifacts = join(home, 'data', 'task-artifacts')
  if (apply && await probeDaemonSocketAlive(join(home, 'run', 'daemon.sock'))) {
    throw Error('Stop the daemon first')
  }
  if (!existsSync(path)) throw Error('No state.db')
  const db = new DatabaseSync(path, { readOnly: !apply })
  let moved = false
  let backup
  try {
    db.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN')
    check(db)
    const v2 = hasUidColumn(db)
    const before = records(db)
    const after = before.map(compact)
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_deliveries'").get()
    const cutoff = Date.now() - pruneDays * 86_400_000
    const staleTombstones = v2
      ? db.prepare('SELECT deleted_hlc, restore_hlc FROM tasks WHERE deleted_hlc IS NOT NULL').all()
          .filter((r) => !(r.restore_hlc && r.restore_hlc > r.deleted_hlc) && Number(String(r.deleted_hlc).slice(0, 15)) <= cutoff).length
      : 0
    const hasBatches = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_merge_batches'").get()
    const staleBatches = hasBatches
      ? db.prepare('SELECT count(*) n FROM task_merge_batches WHERE applied_at_ms <= ? OR (rolled_back_at_ms IS NOT NULL AND rolled_back_at_ms <= ?)').get(cutoff, cutoff).n
      : 0
    const report = {
      tasks: before.length,
      changed: after.filter((t, i) => !isDeepStrictEqual(t, before[i])).length,
      events: before.reduce((n, t) => n + t.history.length, 0),
      kept: after.reduce((n, t) => n + t.history.length, 0),
      comments: after.flatMap((t) => t.history).filter((e) => e.action === 'comment').length,
      deliveries: table ? db.prepare('SELECT count(*) n FROM task_deliveries').get().n : 0,
      staleTombstones,
      staleBatches
    }
    if (!apply || (!report.changed && !table && !staleTombstones && !staleBatches)) return report
    if (before.some((t) => t.runs?.some((r) => !r.end && (r.sending || r.uncertain || t.phase === 'running'))))
      throw Error('Check unfinished dispatches before migration')
    backup = join(home, 'backups', 'tasks-' + Date.now())
    mkdirSync(backup, { recursive: true, mode: 0o700 })
    const snapshot = join(backup, 'state.db')
    const source = new DatabaseSync(path, { readOnly: true })
    try { source.prepare('VACUUM INTO ?').run(snapshot) } finally { source.close() }
    const copy = new DatabaseSync(snapshot, { readOnly: true })
    try {
      check(copy)
      if (!isDeepStrictEqual(records(copy), before)) throw Error('Snapshot mismatch')
    } finally { copy.close() }
    const update = v2
      ? db.prepare('UPDATE tasks SET data=? WHERE uid=?')
      : db.prepare('UPDATE tasks SET data=? WHERE id=?')
    for (const t of after) update.run(JSON.stringify(t), t.id)
    db.exec('DROP TABLE IF EXISTS task_deliveries; DROP TABLE IF EXISTS session_deliveries; DROP TABLE IF EXISTS session_work')
    const pruned = pruneTombstonesAndReflog(db, pruneDays, Date.now())
    if (pruned.prunedTombstones === 0 && !isDeepStrictEqual(records(db), after)) throw Error('Readback mismatch')
    check(db)
    if (existsSync(artifacts)) {
      renameSync(artifacts, join(backup, 'task-artifacts'))
      moved = true
    }
    db.exec('COMMIT')
    return { ...report, ...pruned, backup }
  } catch (error) {
    if (moved) renameSync(join(backup, 'task-artifacts'), artifacts)
    throw error
  } finally { db.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const home = args[0]
  const apply = args.includes('--apply')
  const pruneIdx = args.indexOf('--prune-days')
  const pruneDays = pruneIdx >= 0 ? Number(args[pruneIdx + 1]) : 90
  if (!home || !Number.isFinite(pruneDays) || pruneDays < 0)
    throw Error('Usage: node scripts/compact-tasks.mjs HOME [--apply] [--prune-days N]')
  process.umask(0o077)
  console.log(await migrate(resolve(home), apply, pruneDays))
}
