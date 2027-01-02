import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  formatHlc,
  isTaskSessionAuthor,
  TaskRunRecordSchema,
  taskIdPrefix,
  taskExecutionSessionId,
  taskOperation,
  type TaskCycleUndoSnapshot,
  type TaskMergeBatch,
  type TaskMergeCycleFix,
  type TaskMutation,
  type TaskPendingLaunchOverride,
  type TaskRecord,
  type TaskRunRecord,
  type TaskSessionSnapshot,
  type TaskStatus,
  type TaskSyncPeerState,
  type VersionVector
} from '@harbor/contracts'

function lifecycle(status: string): TaskStatus {
  switch (status) {
    case 'paused':
    case 'pending_review':
    case 'todo':
    case 'done':
    case 'cancelled':
      return status
    case 'in_progress':
    case 'needs_me':
    case 'queued':
    case 'running':
    case 'tracking':
    case 'waiting':
    case 'review':
    case 'failed':
      return 'in_progress'
    default:
      throw Error('Unknown task status')
  }
}

export function normalizeSessionIds(sessionIds?: readonly string[], sessionId?: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const raw = [...(sessionIds ?? []), ...(sessionId ? [sessionId] : [])]
  for (const item of raw) {
    const clean = String(item).trim()
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

export function taskDocument(rawInput: TaskRecord): TaskRecord {
  const t = rawInput as unknown as Record<string, unknown>
  const id = String(t.id ?? '').trim()
  const parent =
    t.parent === null || t.parent === undefined || t.parent === '' ? null : String(t.parent).trim()
  const depends = Array.isArray(t.depends)
    ? t.depends.map((d) => String(d).trim()).filter(Boolean)
    : []
  const history: TaskRecord['history'] = []
  const rawHistory = Array.isArray(t.history) ? t.history : []
  for (const event of rawHistory) {
    const op = taskOperation(event as TaskRecord['history'][number])
    if (op) history.push(op)
  }
  const authorStr = typeof t.author === 'string' ? t.author : 'user'
  const normalizedAuthor =
    authorStr === 'user' ||
    authorStr === 'system' ||
    /^schedule (?:#\d+|[A-Za-z0-9_-]+)$/.test(authorStr) ||
    isTaskSessionAuthor(authorStr)
      ? authorStr
      : 'user'
  const linked = normalizeSessionIds(
    Array.isArray(t.sessionIds) ? (t.sessionIds as string[]) : undefined,
    typeof t.sessionId === 'string' ? t.sessionId : undefined
  )
  const sessionRefs =
    t.sessionRefs && typeof t.sessionRefs === 'object' && !Array.isArray(t.sessionRefs)
      ? (t.sessionRefs as Record<string, TaskSessionSnapshot>)
      : undefined
  const schedule =
    t.schedule && typeof t.schedule === 'object' ? (t.schedule as TaskRecord['schedule']) : undefined
  const legacyLocalId =
    typeof t.legacyLocalId === 'number' && Number.isSafeInteger(t.legacyLocalId) && t.legacyLocalId > 0
      ? t.legacyLocalId
      : undefined
  const originNodeId =
    typeof t.originNodeId === 'string' && t.originNodeId.trim() ? t.originNodeId.trim() : undefined
  const deletedHlc =
    typeof t.deletedHlc === 'string' && t.deletedHlc.trim() ? t.deletedHlc.trim() : null
  const sourceRuleId = typeof t.sourceRuleId === 'string' && t.sourceRuleId ? t.sourceRuleId : undefined
  const missedScheduleAtMs =
    typeof t.missedScheduleAtMs === 'number' ? t.missedScheduleAtMs : undefined
  const launchSafetyMode =
    typeof t.launchSafetyMode === 'string' && t.launchSafetyMode
      ? (t.launchSafetyMode as TaskRecord['launchSafetyMode'])
      : undefined
  const nativeMode = t.nativeLaunchMode && typeof t.nativeLaunchMode === 'object'
    ? (t.nativeLaunchMode as Record<string, unknown>) : undefined
  const nativeLaunchMode = nativeMode && typeof nativeMode.agent === 'string' && typeof nativeMode.value === 'string'
    ? { agent: nativeMode.agent, value: nativeMode.value } : undefined
  const launchSessionId =
    typeof t.launchSessionId === 'string' && t.launchSessionId.trim()
      ? t.launchSessionId.trim()
      : undefined
  const dispatchRequestedAtMs =
    typeof t.dispatchRequestedAtMs === 'number' && Number.isFinite(t.dispatchRequestedAtMs)
      ? t.dispatchRequestedAtMs
      : undefined
  const activeCycleRunId =
    typeof t.activeCycleRunId === 'string' && t.activeCycleRunId.trim()
      ? t.activeCycleRunId.trim()
      : undefined
  const activeLaunchId =
    typeof t.activeLaunchId === 'string' && t.activeLaunchId.trim()
      ? t.activeLaunchId.trim()
      : undefined
  const pendingLaunchOverride =
    t.pendingLaunchOverride && typeof t.pendingLaunchOverride === 'object' && !Array.isArray(t.pendingLaunchOverride)
      ? (t.pendingLaunchOverride as TaskPendingLaunchOverride)
      : undefined
  const lastCompletedCycle =
    t.lastCompletedCycle && typeof t.lastCompletedCycle === 'object' && !Array.isArray(t.lastCompletedCycle)
      ? (t.lastCompletedCycle as TaskCycleUndoSnapshot)
      : undefined
  const runs: TaskRunRecord[] = []
  if (Array.isArray(t.runs)) {
    for (const rawRun of t.runs) {
      const parsedRun = TaskRunRecordSchema.safeParse(rawRun)
      if (parsedRun.success) runs.push(parsedRun.data)
    }
    runs.sort((a, b) => b.triggeredAtMs - a.triggeredAtMs || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0))
  }
  const task: TaskRecord = {
    id,
    ...(legacyLocalId !== undefined ? { legacyLocalId } : {}),
    ...(originNodeId ? { originNodeId } : {}),
    ...(deletedHlc ? { deletedHlc } : {}),
    ...(sourceRuleId ? { sourceRuleId } : {}),
    ...(missedScheduleAtMs !== undefined ? { missedScheduleAtMs } : {}),
    ...(launchSafetyMode ? { launchSafetyMode } : {}),
    ...(nativeLaunchMode ? { nativeLaunchMode } : {}),
    ...(rawInput.inlineParent === true ? { inlineParent: true } : {}),
    ...(launchSessionId ? { launchSessionId } : {}),
    ...(rawInput.pauseFence === true ? { pauseFence: true } : {}),
    ...(rawInput.cancelFence === true ? { cancelFence: true } : {}),
    ...(rawInput.manualHold === true ? { manualHold: true } : {}),
    ...(typeof rawInput.stopAck === 'string' ? { stopAck: rawInput.stopAck } : {}),
    ...(rawInput.stopRequest && typeof rawInput.stopRequest.id === 'string' &&
      typeof rawInput.stopRequest.host === 'string' && typeof rawInput.stopRequest.root === 'string' &&
      (!rawInput.stopRequest.session || typeof rawInput.stopRequest.session === 'string') &&
      (!rawInput.stopRequest.delegate || typeof rawInput.stopRequest.delegate === 'string')
      ? { stopRequest: rawInput.stopRequest } : {}),
    ...(rawInput.pendingDelivery && typeof rawInput.pendingDelivery.id === 'string' &&
      typeof rawInput.pendingDelivery.sessionId === 'string' ? { pendingDelivery: rawInput.pendingDelivery } : {}),
    ...(dispatchRequestedAtMs !== undefined ? { dispatchRequestedAtMs } : {}),
    ...(activeCycleRunId ? { activeCycleRunId } : {}),
    ...(typeof t.pausedLaunchId === 'string' && t.pausedLaunchId ? { pausedLaunchId: t.pausedLaunchId } : {}),
    ...(typeof t.pausedDispatchAtMs === 'number' && Number.isFinite(t.pausedDispatchAtMs)
      ? { pausedDispatchAtMs: t.pausedDispatchAtMs } : {}),
    ...(activeLaunchId ? { activeLaunchId } : {}),
    ...(pendingLaunchOverride ? { pendingLaunchOverride } : {}),
    ...(lastCompletedCycle ? { lastCompletedCycle } : {}),
    ...(runs.length > 0 ? { runs } : {}),
    title: typeof t.title === 'string' ? t.title : '',
    description: typeof t.description === 'string' ? t.description : '',
    acceptance: typeof t.acceptance === 'string' ? t.acceptance : '',
    priority: typeof t.priority === 'number' ? t.priority : 2,
    tags: Array.isArray(t.tags) ? t.tags.map(String).filter(Boolean) : [],
    parent,
    depends,
    planned: typeof t.planned === 'string' ? t.planned : null,
    due: typeof t.due === 'number' ? t.due : null,
    source: typeof t.source === 'string' ? t.source : '',
    assigneeBotId:
      typeof t.assigneeBotId === 'string' && t.assigneeBotId.trim() ? t.assigneeBotId.trim() : null,
    sessionIds: linked,
    ...(linked[0] ? { sessionId: linked[0] } : {}),
    ...(sessionRefs && Object.keys(sessionRefs).length ? { sessionRefs } : {}),
    ...(typeof t.launchError === 'string' && t.launchError ? { launchError: t.launchError } : {}),
    version: typeof t.version === 'number' ? t.version : 0,
    archived: Boolean(t.archived),
    created: typeof t.created === 'number' ? t.created : Date.now(),
    author: normalizedAuthor,
    ...(schedule ? { schedule } : {}),
    status: lifecycle(typeof t.status === 'string' ? t.status : 'todo'),
    history
  }
  const owner = taskExecutionSessionId(task)
  if (owner && !linked.includes(owner)) {
    linked.push(owner)
    task.sessionId ??= owner
  }
  return task
}

export interface StoredUndoEntry {
  readonly batchId: string
  readonly seqInBatch: number
  readonly originNodeId: string
  readonly taskUid: string
  readonly entryKind:
    | 'task_created'
    | 'scalar_prev'
    | 'elem_prev'
    | 'tombstone_prev'
    | 'comment_added'
    | 'cycle_fix'
  readonly fieldOrSet: string
  readonly elemKey?: string | null
  readonly prevStateJson?: string | null
  readonly appliedMutationKey?: string | null
}

export interface StoredSetElement {
  readonly taskUid: string
  readonly setName: string
  readonly elemKey: string
  readonly addedHlc: string
  readonly removedHlc: string | null
  readonly payloadJson: string | null
}

export interface StoredTaskRow {
  readonly uid: string
  readonly legacyLocalId: number | null
  readonly deletedHlc: string | null
  readonly restoreHlc: string | null
  readonly task: TaskRecord
}

function initSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_mutations (
      origin_node_id TEXT NOT NULL,
      origin_seq INTEGER NOT NULL,
      hlc TEXT NOT NULL,
      task_uid TEXT NOT NULL,
      op_kind TEXT NOT NULL,
      field_or_set TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (origin_node_id, origin_seq)
    );
    CREATE INDEX IF NOT EXISTS idx_task_mutations_task ON task_mutations(task_uid);
    CREATE INDEX IF NOT EXISTS idx_task_mutations_hlc ON task_mutations(hlc);
    CREATE TABLE IF NOT EXISTS task_field_clocks (
      task_uid TEXT NOT NULL,
      field_name TEXT NOT NULL,
      hlc TEXT NOT NULL,
      PRIMARY KEY (task_uid, field_name)
    );
    CREATE TABLE IF NOT EXISTS task_set_elements (
      task_uid TEXT NOT NULL,
      set_name TEXT NOT NULL,
      elem_key TEXT NOT NULL,
      added_hlc TEXT NOT NULL,
      removed_hlc TEXT,
      payload_json TEXT,
      PRIMARY KEY (task_uid, set_name, elem_key)
    );
    CREATE TABLE IF NOT EXISTS task_sync_peers (
      peer_node_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      version_vector_json TEXT NOT NULL DEFAULT '{}',
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_merge_batches (
      batch_id TEXT PRIMARY KEY,
      peer_node_id TEXT NOT NULL,
      peer_name_snapshot TEXT NOT NULL,
      applied_at_ms INTEGER NOT NULL,
      inserted_count INTEGER NOT NULL,
      updated_count INTEGER NOT NULL,
      cycle_fixes_json TEXT NOT NULL DEFAULT '[]',
      rolled_back_at_ms INTEGER
    );
    CREATE TABLE IF NOT EXISTS task_merge_undo_entries (
      batch_id TEXT NOT NULL,
      seq_in_batch INTEGER NOT NULL,
      origin_node_id TEXT NOT NULL,
      task_uid TEXT NOT NULL,
      entry_kind TEXT NOT NULL,
      field_or_set TEXT NOT NULL,
      elem_key TEXT,
      prev_state_json TEXT,
      applied_mutation_key TEXT,
      PRIMARY KEY (batch_id, seq_in_batch)
    );
    CREATE INDEX IF NOT EXISTS idx_task_undo_origin ON task_merge_undo_entries(origin_node_id);
    CREATE INDEX IF NOT EXISTS idx_task_undo_task ON task_merge_undo_entries(task_uid);
  `)
}

function getOrCreateLocalNodeId(db: DatabaseSync, preferredNodeId?: string): string {
  const row = db.prepare("SELECT value FROM task_meta WHERE key='node_id'").get() as
    | { value: string }
    | undefined
  if (row?.value) return row.value
  const generated = preferredNodeId?.trim() || randomBytes(32).toString('hex')
  db.prepare("INSERT OR REPLACE INTO task_meta(key, value) VALUES('node_id', ?)").run(generated)
  return generated
}

export const SCALAR_KEYS = [
  'title',
  'description',
  'acceptance',
  'priority',
  'parent',
  'planned',
  'due',
  'source',
  'assigneeBotId',
  'status',
  'archived',
  'launchError',
  'sourceRuleId',
  'missedScheduleAtMs',
  'launchSafetyMode',
  'nativeLaunchMode',
  'inlineParent', 'launchSessionId',
  'pauseFence', 'cancelFence', 'manualHold', 'stopRequest', 'stopAck',
  'pendingDelivery',
  'dispatchRequestedAtMs',
  'activeCycleRunId',
  'activeLaunchId',
  'pausedLaunchId',
  'pausedDispatchAtMs',
  'pendingLaunchOverride',
  'lastCompletedCycle',
  'schedule',
  'created',
  'author',
  'version'
] as const

function migrateLegacyTasksIfNeeded(db: DatabaseSync, preferredNodeId?: string) {
  const info = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
  if (info.length === 0) {
    db.exec(`
      CREATE TABLE tasks (
        uid TEXT PRIMARY KEY,
        legacy_local_id INTEGER UNIQUE,
        deleted_hlc TEXT,
        restore_hlc TEXT,
        data TEXT NOT NULL
      )
    `)
    return
  }
  if (info.some((c) => c.name === 'uid')) return

  // Legacy schema: tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)
  const localNodeId = getOrCreateLocalNodeId(db, preferredNodeId)
  const prefix = taskIdPrefix(localNodeId)
  const legacyRows = db.prepare('SELECT id, data FROM tasks ORDER BY id').all() as {
    id: number
    data: string
  }[]
  const idMap = new Map<number, string>()
  for (const row of legacyRows) {
    idMap.set(row.id, `${prefix}-${row.id}`)
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE tasks_v2 (
        uid TEXT PRIMARY KEY,
        legacy_local_id INTEGER UNIQUE,
        deleted_hlc TEXT,
        restore_hlc TEXT,
        data TEXT NOT NULL
      )
    `)
    const writeTask = db.prepare(
      'INSERT INTO tasks_v2(uid, legacy_local_id, deleted_hlc, restore_hlc, data) VALUES(?, ?, NULL, NULL, ?)'
    )
    const writeClock = db.prepare(
      'INSERT OR REPLACE INTO task_field_clocks(task_uid, field_name, hlc) VALUES(?, ?, ?)'
    )
    const writeElem = db.prepare(
      'INSERT OR REPLACE INTO task_set_elements(task_uid, set_name, elem_key, added_hlc, removed_hlc, payload_json) VALUES(?, ?, ?, ?, NULL, ?)'
    )
    const writeMut = db.prepare(
      'INSERT OR REPLACE INTO task_mutations(origin_node_id, origin_seq, hlc, task_uid, op_kind, field_or_set, payload_json) VALUES(?, ?, ?, ?, ?, ?, ?)'
    )
    let originSeq = Number(
      (
        db
          .prepare('SELECT COALESCE(MAX(origin_seq), 0) AS s FROM task_mutations WHERE origin_node_id=?')
          .get(localNodeId) as { s: number }
      ).s
    )

    for (const row of legacyRows) {
      const parsed = JSON.parse(row.data) as Record<string, unknown>
      const uid = idMap.get(row.id)!
      const mappedParent =
        typeof parsed.parent === 'number' ? (idMap.get(parsed.parent) ?? String(parsed.parent)) : parsed.parent
      const mappedDepends = Array.isArray(parsed.depends)
        ? parsed.depends.map((d) => (typeof d === 'number' ? (idMap.get(d) ?? String(d)) : String(d)))
        : []
      const rawAuthor = typeof parsed.author === 'string' ? parsed.author : 'user'
      const scheduleMatch = /^schedule #(\d+)$/.exec(rawAuthor)
      const mappedAuthor = scheduleMatch
        ? `schedule ${idMap.get(Number(scheduleMatch[1])) ?? scheduleMatch[1]}`
        : rawAuthor
      const doc = taskDocument({
        ...(parsed as unknown as TaskRecord),
        id: uid,
        legacyLocalId: row.id,
        originNodeId: localNodeId,
        parent: (mappedParent as string | null) ?? null,
        depends: mappedDepends,
        author: mappedAuthor
      })
      writeTask.run(uid, row.id, JSON.stringify(doc))
      const baseMs = doc.created || Date.now()
      let counter = 0
      for (const field of SCALAR_KEYS) {
        const val = doc[field]
        if (val === undefined) continue
        const hlc = formatHlc(baseMs, counter++, localNodeId)
        writeClock.run(uid, field, hlc)
        writeMut.run(localNodeId, ++originSeq, hlc, uid, 'set_scalar', field, JSON.stringify(val))
      }
      for (const tag of doc.tags) {
        const hlc = formatHlc(baseMs, counter++, localNodeId)
        writeElem.run(uid, 'tags', tag, hlc, null)
        writeMut.run(localNodeId, ++originSeq, hlc, uid, 'elem_add', 'tags', JSON.stringify({ key: tag }))
      }
      for (const dep of doc.depends) {
        const hlc = formatHlc(baseMs, counter++, localNodeId)
        writeElem.run(uid, 'depends', dep, hlc, null)
        writeMut.run(localNodeId, ++originSeq, hlc, uid, 'elem_add', 'depends', JSON.stringify({ key: dep }))
      }
      for (const sid of doc.sessionIds!) {
        const hlc = formatHlc(baseMs, counter++, localNodeId)
        const snap = doc.sessionRefs?.[sid]
        const payload = JSON.stringify({ key: sid, ...(snap ? { snapshot: snap } : {}) })
        writeElem.run(uid, 'sessionIds', sid, hlc, snap ? JSON.stringify(snap) : null)
        writeMut.run(localNodeId, ++originSeq, hlc, uid, 'elem_add', 'sessionIds', payload)
      }
      for (const entry of doc.history) {
        if (entry.action !== 'comment') continue
        const hlc = formatHlc(entry.time || baseMs, counter++, localNodeId)
        writeMut.run(localNodeId, ++originSeq, hlc, uid, 'comment_add', 'history', JSON.stringify(entry))
      }
    }
    db.exec('DROP TABLE tasks')
    db.exec('ALTER TABLE tasks_v2 RENAME TO tasks')
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function createTaskRepository(db: DatabaseSync, preferredNodeId?: string) {
  // Only a newly created ledger inherits trust. Empty projections, deleted tasks
  // and integer-ID migrations are all existing ledgers, even after a restart.
  const existing = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND (name='tasks' OR name GLOB 'task_*') LIMIT 1"
  ).get()
  initSchema(db)
  migrateLegacyTasksIfNeeded(db, preferredNodeId)
  if (!existing) db.exec("INSERT INTO task_meta(key, value) VALUES('sync_default', 'trusted')")

  const writeTask = db.prepare(
    'INSERT OR REPLACE INTO tasks(uid, legacy_local_id, deleted_hlc, restore_hlc, data) VALUES(?, ?, ?, ?, ?)'
  )
  const deleteTaskRow = db.prepare('DELETE FROM tasks WHERE uid=?')

  const getRow = (uid: string): StoredTaskRow | undefined => {
    const r = db
      .prepare('SELECT uid, legacy_local_id, deleted_hlc, restore_hlc, data FROM tasks WHERE uid=?')
      .get(uid) as
      | {
          uid: string
          legacy_local_id: number | null
          deleted_hlc: string | null
          restore_hlc: string | null
          data: string
        }
      | undefined
    if (!r) return undefined
    const task = taskDocument(JSON.parse(r.data) as TaskRecord)
    if (r.deleted_hlc) task.deletedHlc = r.deleted_hlc
    return {
      uid: r.uid,
      legacyLocalId: r.legacy_local_id,
      deletedHlc: r.deleted_hlc,
      restoreHlc: r.restore_hlc,
      task
    }
  }

  const listAll = (includeDeleted: boolean): StoredTaskRow[] => {
    const rows = db
      .prepare('SELECT uid, legacy_local_id, deleted_hlc, restore_hlc, data FROM tasks ORDER BY uid')
      .all() as {
      uid: string
      legacy_local_id: number | null
      deleted_hlc: string | null
      restore_hlc: string | null
      data: string
    }[]
    return rows
      .filter((r) => {
        if (includeDeleted) return true
        if (!r.deleted_hlc) return true
        return Boolean(r.restore_hlc && r.restore_hlc > r.deleted_hlc)
      })
      .map((r) => {
        const task = taskDocument(JSON.parse(r.data) as TaskRecord)
        const isDeleted = r.deleted_hlc && !(r.restore_hlc && r.restore_hlc > r.deleted_hlc)
        if (isDeleted) task.deletedHlc = r.deleted_hlc!
        else delete task.deletedHlc
        return {
          uid: r.uid,
          legacyLocalId: r.legacy_local_id,
          deletedHlc: r.deleted_hlc,
          restoreHlc: r.restore_hlc,
          task
        }
      })
  }

  return {
    sequence: Number(
      (db.prepare('SELECT COALESCE(MAX(origin_seq), 0) AS s FROM task_mutations').get() as { s: number }).s
    ),
    metaGet(key: string): string | undefined {
      const row = db.prepare('SELECT value FROM task_meta WHERE key=?').get(key) as
        | { value: string }
        | undefined
      return row?.value
    },
    metaSet(key: string, value: string) {
      db.prepare('INSERT OR REPLACE INTO task_meta(key, value) VALUES(?, ?)').run(key, value)
    },
    getOrCreateLocalNodeId: () => getOrCreateLocalNodeId(db),
    list(): TaskRecord[] {
      return listAll(false).map((r) => r.task)
    },
    listAllRows(): StoredTaskRow[] {
      return listAll(true)
    },
    getRow,
    save(t: TaskRecord, meta?: { deletedHlc?: string | null; restoreHlc?: string | null }) {
      const doc = taskDocument(t)
      const prev = meta ? undefined : getRow(doc.id)
      const deletedHlc = meta ? (meta.deletedHlc ?? null) : (prev?.deletedHlc ?? doc.deletedHlc ?? null)
      const restoreHlc = meta ? (meta.restoreHlc ?? null) : (prev?.restoreHlc ?? null)
      writeTask.run(doc.id, doc.legacyLocalId ?? null, deletedHlc, restoreHlc, JSON.stringify(doc))
    },
    remove(uid: string | number) {
      deleteTaskRow.run(String(uid))
    },
    purgeTaskPhysically(uid: string) {
      deleteTaskRow.run(uid)
      db.prepare('DELETE FROM task_field_clocks WHERE task_uid=?').run(uid)
      db.prepare('DELETE FROM task_set_elements WHERE task_uid=?').run(uid)
    },
    getFieldClock(uid: string, fieldName: string): string | undefined {
      const r = db
        .prepare('SELECT hlc FROM task_field_clocks WHERE task_uid=? AND field_name=?')
        .get(uid, fieldName) as { hlc: string } | undefined
      return r?.hlc
    },
    setFieldClock(uid: string, fieldName: string, hlc: string) {
      db.prepare(
        'INSERT OR REPLACE INTO task_field_clocks(task_uid, field_name, hlc) VALUES(?, ?, ?)'
      ).run(uid, fieldName, hlc)
    },
    deleteFieldClock(uid: string, fieldName: string) {
      db.prepare('DELETE FROM task_field_clocks WHERE task_uid=? AND field_name=?').run(uid, fieldName)
    },
    getSetElement(uid: string, setName: string, elemKey: string): StoredSetElement | undefined {
      const r = db
        .prepare(
          'SELECT task_uid, set_name, elem_key, added_hlc, removed_hlc, payload_json FROM task_set_elements WHERE task_uid=? AND set_name=? AND elem_key=?'
        )
        .get(uid, setName, elemKey) as
        | {
            task_uid: string
            set_name: string
            elem_key: string
            added_hlc: string
            removed_hlc: string | null
            payload_json: string | null
          }
        | undefined
      if (!r) return undefined
      return {
        taskUid: r.task_uid,
        setName: r.set_name,
        elemKey: r.elem_key,
        addedHlc: r.added_hlc,
        removedHlc: r.removed_hlc,
        payloadJson: r.payload_json
      }
    },
    upsertSetElement(el: StoredSetElement) {
      db.prepare(
        'INSERT OR REPLACE INTO task_set_elements(task_uid, set_name, elem_key, added_hlc, removed_hlc, payload_json) VALUES(?, ?, ?, ?, ?, ?)'
      ).run(el.taskUid, el.setName, el.elemKey, el.addedHlc, el.removedHlc, el.payloadJson)
    },
    deleteSetElement(uid: string, setName: string, elemKey: string) {
      db.prepare('DELETE FROM task_set_elements WHERE task_uid=? AND set_name=? AND elem_key=?').run(
        uid,
        setName,
        elemKey
      )
    },
    listSetElements(uid: string, setName: string): StoredSetElement[] {
      const rows = db
        .prepare(
          'SELECT task_uid, set_name, elem_key, added_hlc, removed_hlc, payload_json FROM task_set_elements WHERE task_uid=? AND set_name=? ORDER BY added_hlc ASC, elem_key ASC'
        )
        .all(uid, setName) as {
        task_uid: string
        set_name: string
        elem_key: string
        added_hlc: string
        removed_hlc: string | null
        payload_json: string | null
      }[]
      return rows.map((r) => ({
        taskUid: r.task_uid,
        setName: r.set_name,
        elemKey: r.elem_key,
        addedHlc: r.added_hlc,
        removedHlc: r.removed_hlc,
        payloadJson: r.payload_json
      }))
    },
    hasMutation(originNodeId: string, originSeq: number): boolean {
      return Boolean(
        db
          .prepare('SELECT 1 FROM task_mutations WHERE origin_node_id=? AND origin_seq=?')
          .get(originNodeId, originSeq)
      )
    },
    insertMutation(m: TaskMutation) {
      db.prepare(
        'INSERT OR IGNORE INTO task_mutations(origin_node_id, origin_seq, hlc, task_uid, op_kind, field_or_set, payload_json) VALUES(?, ?, ?, ?, ?, ?, ?)'
      ).run(m.originNodeId, m.originSeq, m.hlc, m.taskUid, m.opKind, m.fieldOrSet, m.payloadJson)
    },
    deleteMutation(originNodeId: string, originSeq: number) {
      db.prepare('DELETE FROM task_mutations WHERE origin_node_id=? AND origin_seq=?').run(
        originNodeId,
        originSeq
      )
    },
    deleteMutationsForTaskAndOrigin(taskUid: string, originNodeIds?: readonly string[]) {
      if (!originNodeIds) {
        db.prepare('DELETE FROM task_mutations WHERE task_uid=?').run(taskUid)
        return
      }
      for (const origin of originNodeIds) {
        db.prepare('DELETE FROM task_mutations WHERE task_uid=? AND origin_node_id=?').run(
          taskUid,
          origin
        )
      }
    },
    maxSeqForOrigin(originNodeId: string): number {
      const r = db
        .prepare('SELECT COALESCE(MAX(origin_seq), 0) AS s FROM task_mutations WHERE origin_node_id=?')
        .get(originNodeId) as { s: number }
      return Number(r.s)
    },
    computeVersionVector(): VersionVector {
      const rows = db
        .prepare('SELECT origin_node_id, origin_seq FROM task_mutations ORDER BY origin_node_id, origin_seq')
        .all() as { origin_node_id: string; origin_seq: number }[]
      const vec: VersionVector = {}
      for (const r of rows) {
        const cur = vec[r.origin_node_id] ?? 0
        if (r.origin_seq === cur + 1) vec[r.origin_node_id] = r.origin_seq
      }
      return vec
    },
    exportMutationsSince(since: VersionVector, limit = 500): {
      mutations: TaskMutation[]
      hasMore: boolean
    } {
      const all = db
        .prepare(
          'SELECT origin_node_id, origin_seq, hlc, task_uid, op_kind, field_or_set, payload_json FROM task_mutations ORDER BY hlc ASC, origin_node_id ASC, origin_seq ASC'
        )
        .all() as {
        origin_node_id: string
        origin_seq: number
        hlc: string
        task_uid: string
        op_kind: TaskMutation['opKind']
        field_or_set: string
        payload_json: string
      }[]
      const pending = all.filter((r) => r.origin_seq > (since[r.origin_node_id] ?? 0))
      const slice = pending.slice(0, limit).map((r) => ({
        originNodeId: r.origin_node_id,
        originSeq: r.origin_seq,
        hlc: r.hlc,
        taskUid: r.task_uid,
        opKind: r.op_kind,
        fieldOrSet: r.field_or_set,
        payloadJson: r.payload_json
      }))
      return { mutations: slice, hasMore: pending.length > limit }
    },
    hasLocalMutationForTaskAfter(localNodeId: string, taskUid: string, minHlc: string): boolean {
      return Boolean(
        db
          .prepare(
            'SELECT 1 FROM task_mutations WHERE task_uid=? AND origin_node_id=? AND hlc > ? LIMIT 1'
          )
          .get(taskUid, localNodeId, minHlc)
      )
    },
    getSyncPeer(peerNodeId: string): TaskSyncPeerState | undefined {
      const r = db
        .prepare(
          'SELECT peer_node_id, enabled, version_vector_json, updated_at_ms FROM task_sync_peers WHERE peer_node_id=?'
        )
        .get(peerNodeId) as
        | {
            peer_node_id: string
            enabled: number
            version_vector_json: string
            updated_at_ms: number
          }
        | undefined
      if (!r) return undefined
      return {
        peerNodeId: r.peer_node_id,
        enabled: r.enabled === 1,
        versionVector: JSON.parse(r.version_vector_json) as VersionVector,
        updatedAtMs: r.updated_at_ms
      }
    },
    saveSyncPeer(peer: TaskSyncPeerState) {
      db.prepare(
        'INSERT OR REPLACE INTO task_sync_peers(peer_node_id, enabled, version_vector_json, updated_at_ms) VALUES(?, ?, ?, ?)'
      ).run(
        peer.peerNodeId,
        peer.enabled ? 1 : 0,
        JSON.stringify(peer.versionVector),
        peer.updatedAtMs
      )
    },
    listSyncPeers(): TaskSyncPeerState[] {
      const rows = db
        .prepare(
          'SELECT peer_node_id, enabled, version_vector_json, updated_at_ms FROM task_sync_peers ORDER BY peer_node_id'
        )
        .all() as {
        peer_node_id: string
        enabled: number
        version_vector_json: string
        updated_at_ms: number
      }[]
      return rows.map((r) => ({
        peerNodeId: r.peer_node_id,
        enabled: r.enabled === 1,
        versionVector: JSON.parse(r.version_vector_json) as VersionVector,
        updatedAtMs: r.updated_at_ms
      }))
    },
    insertMergeBatch(batch: TaskMergeBatch) {
      db.prepare(
        'INSERT INTO task_merge_batches(batch_id, peer_node_id, peer_name_snapshot, applied_at_ms, inserted_count, updated_count, cycle_fixes_json, rolled_back_at_ms) VALUES(?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        batch.batchId,
        batch.peerNodeId,
        batch.peerNameSnapshot,
        batch.appliedAtMs,
        batch.insertedCount,
        batch.updatedCount,
        JSON.stringify(batch.cycleFixes),
        batch.rolledBackAtMs ?? null
      )
    },
    updateBatchCycleFixes(batchId: string, fixes: readonly TaskMergeCycleFix[]) {
      db.prepare('UPDATE task_merge_batches SET cycle_fixes_json=? WHERE batch_id=?').run(
        JSON.stringify(fixes),
        batchId
      )
    },
    markBatchRolledBack(batchId: string, atMs: number) {
      db.prepare('UPDATE task_merge_batches SET rolled_back_at_ms=? WHERE batch_id=?').run(atMs, batchId)
    },
    listMergeBatches(): TaskMergeBatch[] {
      const rows = db
        .prepare(
          'SELECT batch_id, peer_node_id, peer_name_snapshot, applied_at_ms, inserted_count, updated_count, cycle_fixes_json, rolled_back_at_ms FROM task_merge_batches ORDER BY applied_at_ms DESC, batch_id DESC'
        )
        .all() as {
        batch_id: string
        peer_node_id: string
        peer_name_snapshot: string
        applied_at_ms: number
        inserted_count: number
        updated_count: number
        cycle_fixes_json: string
        rolled_back_at_ms: number | null
      }[]
      return rows.map((r) => ({
        batchId: r.batch_id,
        peerNodeId: r.peer_node_id,
        peerNameSnapshot: r.peer_name_snapshot,
        appliedAtMs: r.applied_at_ms,
        insertedCount: r.inserted_count,
        updatedCount: r.updated_count,
        cycleFixes: JSON.parse(r.cycle_fixes_json) as TaskMergeCycleFix[],
        rolledBackAtMs: r.rolled_back_at_ms
      }))
    },
    insertUndoEntry(entry: StoredUndoEntry) {
      db.prepare(
        'INSERT INTO task_merge_undo_entries(batch_id, seq_in_batch, origin_node_id, task_uid, entry_kind, field_or_set, elem_key, prev_state_json, applied_mutation_key) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        entry.batchId,
        entry.seqInBatch,
        entry.originNodeId,
        entry.taskUid,
        entry.entryKind,
        entry.fieldOrSet,
        entry.elemKey ?? null,
        entry.prevStateJson ?? null,
        entry.appliedMutationKey ?? null
      )
    },
    listUndoEntries(batchIds: readonly string[]): StoredUndoEntry[] {
      if (batchIds.length === 0) return []
      const placeholders = batchIds.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT batch_id, seq_in_batch, origin_node_id, task_uid, entry_kind, field_or_set, elem_key, prev_state_json, applied_mutation_key FROM task_merge_undo_entries WHERE batch_id IN (${placeholders}) ORDER BY batch_id DESC, seq_in_batch DESC`
        )
        .all(...batchIds) as {
        batch_id: string
        seq_in_batch: number
        origin_node_id: string
        task_uid: string
        entry_kind: StoredUndoEntry['entryKind']
        field_or_set: string
        elem_key: string | null
        prev_state_json: string | null
        applied_mutation_key: string | null
      }[]
      return rows.map((r) => ({
        batchId: r.batch_id,
        seqInBatch: r.seq_in_batch,
        originNodeId: r.origin_node_id,
        taskUid: r.task_uid,
        entryKind: r.entry_kind,
        fieldOrSet: r.field_or_set,
        elemKey: r.elem_key,
        prevStateJson: r.prev_state_json,
        appliedMutationKey: r.applied_mutation_key
      }))
    },
    listUndoEntriesByOrigin(originNodeId: string): StoredUndoEntry[] {
      const rows = db
        .prepare(
          'SELECT batch_id, seq_in_batch, origin_node_id, task_uid, entry_kind, field_or_set, elem_key, prev_state_json, applied_mutation_key FROM task_merge_undo_entries WHERE origin_node_id=? ORDER BY batch_id DESC, seq_in_batch DESC'
        )
        .all(originNodeId) as {
        batch_id: string
        seq_in_batch: number
        origin_node_id: string
        task_uid: string
        entry_kind: StoredUndoEntry['entryKind']
        field_or_set: string
        elem_key: string | null
        prev_state_json: string | null
        applied_mutation_key: string | null
      }[]
      return rows.map((r) => ({
        batchId: r.batch_id,
        seqInBatch: r.seq_in_batch,
        originNodeId: r.origin_node_id,
        taskUid: r.task_uid,
        entryKind: r.entry_kind,
        fieldOrSet: r.field_or_set,
        elemKey: r.elem_key,
        prevStateJson: r.prev_state_json,
        appliedMutationKey: r.applied_mutation_key
      }))
    },
    compactTombstonesAndReflog(retentionMs: number, nowMs = Date.now()) {
      const cutoff = nowMs - retentionMs
      let prunedTombstones = 0
      let prunedBatches = 0
      const all = listAll(true)
      for (const r of all) {
        if (!r.deletedHlc) continue
        if (r.restoreHlc && r.restoreHlc > r.deletedHlc) continue
        const msPart = Number(r.deletedHlc.slice(0, 15))
        if (!Number.isFinite(msPart) || msPart > cutoff) continue
        deleteTaskRow.run(r.uid)
        db.prepare('DELETE FROM task_field_clocks WHERE task_uid=?').run(r.uid)
        db.prepare('DELETE FROM task_set_elements WHERE task_uid=?').run(r.uid)
        db.prepare('DELETE FROM task_mutations WHERE task_uid=?').run(r.uid)
        prunedTombstones++
      }
      const oldBatches = db
        .prepare('SELECT batch_id FROM task_merge_batches WHERE applied_at_ms <= ? OR (rolled_back_at_ms IS NOT NULL AND rolled_back_at_ms <= ?)')
        .all(cutoff, cutoff) as { batch_id: string }[]
      for (const b of oldBatches) {
        db.prepare('DELETE FROM task_merge_undo_entries WHERE batch_id=?').run(b.batch_id)
        db.prepare('DELETE FROM task_merge_batches WHERE batch_id=?').run(b.batch_id)
        prunedBatches++
      }
      return { prunedTombstones, prunedBatches }
    }
  }
}
