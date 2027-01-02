import { awaitingStop, heldAbove, progression } from './progression.js'
import { createTaskApprovals } from './approval.js'
import { assertLocalTargets } from './local-target.js'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  managedTaskDecision,
  advanceHlcWithRemote,
  formatTaskSessionAuthor,
  hostKey,
  nextHlc,
  resourceHost,
  TaskFieldsSchema,
  TaskRunRecordSchema,
  taskIdPrefix,
  effectiveTaskOwner,
  taskExecutionSessionId,
  type TaskCommand,
  type TaskMergeBatch,
  type TaskMergeCycleFix,
  type TaskMutation,
  type TaskRecurrence,
  type TaskRecord,
  type TaskRunRecord,
  type TaskSchedule,
  type TaskSessionSnapshot,
  type TaskUnmergePreview,
  type TaskUnmergePreviewItem,
  type TaskUnmergeRequest,
  type TaskUnmergeResult,
  type VersionVector
} from '@harbor/contracts'
import {
  add,
  blockers,
  startBlockers,
  managedTaskScope,
  taskHasSession,
  findAndBreakCycles,
  log,
  requireTask,
  resolveTaskRef,
  validateGraph
} from './domain.js'
import {
  BOT_CATCH_UP_MAX_LAG_MS,
  ON_TIME_WINDOW_MS,
  STALE_CUTOFF_MS,
  computeAfterCompletionAt,
  effectiveMissedPolicy,
  isRecurringSchedule,
  latestDueCalendarOccurrence,
  nextCalendarOccurrenceAfter,
  nextCalendarOccurrenceAtOrAfter,
  normalizeRecurrence,
  resetChecklistChecks,
  zonedDayString
} from './recurrence.js'
import {
  SCALAR_KEYS,
  createTaskRepository,
  normalizeSessionIds,
  type StoredSetElement,
  type StoredUndoEntry
} from './record.js'

export type TaskCommandActor =
  | { readonly kind: 'user'; readonly localOnly?: boolean; readonly pairedWorkbench?: boolean }
  | { readonly kind: 'local_admin' }
  | { readonly kind: 'managed_session'; readonly sessionId: string; readonly botId?: string }

export interface TaskSyncApplyResult {
  readonly batchId?: string
  readonly insertedCount: number
  readonly updatedCount: number
  readonly cycleFixes: readonly TaskMergeCycleFix[]
  readonly clockDriftMs?: number
  readonly applied: boolean
}

export interface TaskServiceOptions {
  readonly nodeId?: string
  readonly now?: () => number
  readonly onSynced?: (result: TaskSyncApplyResult) => void
  readonly onLocalMutation?: () => void
  readonly isLedgerPeer?: (hostId: string) => boolean
  readonly isPeerOnline?: (hostId: string) => boolean
}

const MAX_STORED_RUNS = 200

function localDay(date = new Date()) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}

type ScalarKey = (typeof SCALAR_KEYS)[number]

const NULLABLE_DELETE_SCALARS = new Set<ScalarKey>([
  'launchError',
  'schedule',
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
  'lastCompletedCycle'
])

function qualifyRefForExport(ref: string | null | undefined, originNodeId: string): string | null | undefined {
  if (!ref) return ref
  if (resourceHost(ref)) return ref
  return hostKey(originNodeId, ref)
}

function localizeRefOnImport(ref: string | null | undefined, localNodeId: string): string | null | undefined {
  if (!ref) return ref
  const h = resourceHost(ref)
  if (h && h === localNodeId) return ref.slice(66)
  return ref
}

function mutatePayloadForExport(m: TaskMutation, originNodeId: string): TaskMutation {
  // V1 readers ignore unknown scalar keys, but reject unknown status values on reload.
  // Keep the same mutation identity and status clock when newer peers relay this extension.
  if (m.opKind === 'set_scalar' && m.fieldOrSet === 'status' &&
      (m.payloadJson === '"paused"' || m.payloadJson === '"pending_review"')) {
    return { ...m, fieldOrSet: 'heldStatus' }
  }
  if (
    m.opKind === 'set_scalar' &&
    (m.fieldOrSet === 'assigneeBotId' || m.fieldOrSet === 'launchSessionId')
  ) {
    const val = JSON.parse(m.payloadJson) as string | null
    if (val) {
      return { ...m, payloadJson: JSON.stringify(qualifyRefForExport(val, originNodeId)) }
    }
  }
  if (m.opKind === 'set_scalar' && m.fieldOrSet === 'pendingDelivery') {
    const value = JSON.parse(m.payloadJson)
    if (value) return { ...m, payloadJson: JSON.stringify({
      ...value, sessionId: qualifyRefForExport(value.sessionId, originNodeId)
    }) }
  }
  if ((m.opKind === 'elem_add' || m.opKind === 'elem_remove') && m.fieldOrSet === 'sessionIds') {
    const parsed = JSON.parse(m.payloadJson) as { key: string; snapshot?: TaskSessionSnapshot }
    if (parsed.key && !resourceHost(parsed.key)) {
      return {
        ...m,
        payloadJson: JSON.stringify({
          ...parsed,
          key: hostKey(originNodeId, parsed.key),
          ...(parsed.snapshot
            ? {
                snapshot: {
                  ...parsed.snapshot,
                  hostId: parsed.snapshot.hostId || originNodeId
                }
              }
            : {})
        })
      }
    }
  }
  if (m.opKind === 'elem_add' && m.fieldOrSet === 'runs') {
    const parsed = JSON.parse(m.payloadJson) as { key: string; run?: TaskRunRecord }
    if (parsed.run?.sessionId && !resourceHost(parsed.run.sessionId)) {
      return {
        ...m,
        payloadJson: JSON.stringify({
          ...parsed,
          run: {
            ...parsed.run,
            sessionId: qualifyRefForExport(parsed.run.sessionId, originNodeId)
          }
        })
      }
    }
  }
  return m
}

function sortRunsDesc(runs: readonly TaskRunRecord[]): TaskRunRecord[] {
  return [...runs]
    .sort((a, b) => b.triggeredAtMs - a.triggeredAtMs || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0))
    .slice(0, MAX_STORED_RUNS)
}

function upsertTaskRun(task: TaskRecord, run: TaskRunRecord): TaskRunRecord {
  const existing = task.runs ?? []
  const idx = existing.findIndex((r) => r.runId === run.runId)
  const next = idx >= 0 ? existing.map((r, i) => (i === idx ? run : r)) : [run, ...existing]
  task.runs = sortRunsDesc(next)
  return run
}

function scheduleConfigSignature(schedule?: TaskSchedule): string {
  if (!schedule) return ''
  return JSON.stringify({
    minutes: schedule.minutes ?? null,
    recurrence: schedule.recurrence ?? null
  })
}

export function createTaskService(dbPath: string, options: TaskServiceOptions = {}) {
  const now = options.now ?? (() => Date.now())
  let isLedgerPeerFn = options.isLedgerPeer
  let isPeerOnlineFn = options.isPeerOnline
  const db = new DatabaseSync(dbPath)
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  const repo = createTaskRepository(db, options.nodeId)
  let localNodeId = options.nodeId?.trim() || repo.getOrCreateLocalNodeId()
  if (options.nodeId?.trim()) repo.metaSet('node_id', localNodeId)
  // A restart can revisit the same millisecond. Keep the base-36 wire format
  // but start each service in an independent sequence, including after clock rollback.
  let uidSeq = BigInt('0x' + randomUUID().replaceAll('-', ''))

  let rows = repo.list()
  const progress = progression(repo, () => rows, () => localNodeId)
  let lastHlc: string | undefined = repo.metaGet('last_hlc')
  let originSeq = repo.maxSeqForOrigin(localNodeId)

  function nextIdSequence(): string {
    return (++uidSeq).toString(36).padStart(25, '0')
  }

  function mintUid(): string {
    return `${taskIdPrefix(localNodeId)}-${now().toString(36)}${nextIdSequence()}`
  }

  function mintLaunchId(prefix: 'launch' | 'manual' | 'retry', atMs: number): string {
    return `${prefix}-${atMs.toString(36)}-${nextIdSequence()}`
  }

  function nextLocalHlc(): string {
    const hlc = nextHlc(lastHlc, now(), localNodeId)
    lastHlc = hlc
    repo.metaSet('last_hlc', hlc)
    return hlc
  }

  function recordMutation(
    taskUid: string,
    opKind: TaskMutation['opKind'],
    fieldOrSet: string,
    payload: unknown,
    hlc = nextLocalHlc()
  ): TaskMutation {
    originSeq = Math.max(originSeq, repo.maxSeqForOrigin(localNodeId)) + 1
    const mut: TaskMutation = {
      originNodeId: localNodeId,
      originSeq,
      hlc,
      taskUid,
      opKind,
      fieldOrSet,
      payloadJson: JSON.stringify(payload)
    }
    repo.insertMutation(mut)
    if (opKind === 'set_scalar') repo.setFieldClock(taskUid, fieldOrSet, hlc)
    return mut
  }

  function recordSetDelta(taskUid: string, setName: 'tags' | 'depends' | 'sessionIds', prev: readonly string[], next: readonly string[], snapshots?: Record<string, TaskSessionSnapshot>) {
    const prevSet = new Set(prev)
    const nextSet = new Set(next)
    for (const item of next) {
      if (!prevSet.has(item)) {
        const hlc = nextLocalHlc()
        const snap = setName === 'sessionIds' ? snapshots?.[item] : undefined
        repo.upsertSetElement({
          taskUid,
          setName,
          elemKey: item,
          addedHlc: hlc,
          removedHlc: null,
          payloadJson: snap ? JSON.stringify(snap) : null
        })
        recordMutation(
          taskUid,
          'elem_add',
          setName,
          { key: item, ...(snap ? { snapshot: snap } : {}) },
          hlc
        )
      }
    }
    for (const item of prev) {
      if (!nextSet.has(item)) {
        const hlc = nextLocalHlc()
        const existing = repo.getSetElement(taskUid, setName, item)
        repo.upsertSetElement({
          taskUid,
          setName,
          elemKey: item,
          addedHlc: existing?.addedHlc ?? '',
          removedHlc: hlc,
          payloadJson: existing?.payloadJson ?? null
        })
        recordMutation(taskUid, 'elem_remove', setName, { key: item }, hlc)
      }
    }
  }

  function recordRunsDelta(
    taskUid: string,
    prevRuns: readonly TaskRunRecord[],
    nextRuns: readonly TaskRunRecord[]
  ) {
    const prevById = new Map(prevRuns.map((r) => [r.runId, r]))
    const nextById = new Map(nextRuns.map((r) => [r.runId, r]))
    for (const run of nextRuns) {
      const prevRun = prevById.get(run.runId)
      if (!prevRun || JSON.stringify(prevRun) !== JSON.stringify(run)) {
        const hlc = nextLocalHlc()
        repo.upsertSetElement({
          taskUid,
          setName: 'runs',
          elemKey: run.runId,
          addedHlc: hlc,
          removedHlc: null,
          payloadJson: JSON.stringify(run)
        })
        recordMutation(taskUid, 'elem_add', 'runs', { key: run.runId, run }, hlc)
      }
    }
    for (const prevRun of prevRuns) {
      if (!nextById.has(prevRun.runId)) {
        const hlc = nextLocalHlc()
        const existing = repo.getSetElement(taskUid, 'runs', prevRun.runId)
        repo.upsertSetElement({
          taskUid,
          setName: 'runs',
          elemKey: prevRun.runId,
          addedHlc: existing?.addedHlc ?? '',
          removedHlc: hlc,
          payloadJson: existing?.payloadJson ?? null
        })
        recordMutation(taskUid, 'elem_remove', 'runs', { key: prevRun.runId }, hlc)
      }
    }
  }

  function recordTaskDiff(prev: TaskRecord | undefined, next: TaskRecord, opts?: { commentOnly?: boolean }) {
    if (!prev) {
      for (const key of SCALAR_KEYS) {
        const val = next[key]
        if (val === undefined) continue
        const hlc = nextLocalHlc()
        recordMutation(next.id, 'set_scalar', key, val, hlc)
      }
      recordSetDelta(next.id, 'tags', [], next.tags)
      recordSetDelta(next.id, 'depends', [], next.depends)
      recordSetDelta(next.id, 'sessionIds', [], next.sessionIds ?? [], next.sessionRefs)
      recordRunsDelta(next.id, [], next.runs ?? [])
      return
    }
    if (!opts?.commentOnly) {
      for (const key of SCALAR_KEYS) {
        const a = JSON.stringify(prev[key] ?? null)
        const b = JSON.stringify(next[key] ?? null)
        if (a !== b) {
          const hlc = nextLocalHlc()
          recordMutation(next.id, 'set_scalar', key, next[key] ?? null, hlc)
        }
      }
      recordSetDelta(next.id, 'tags', prev.tags, next.tags)
      recordSetDelta(next.id, 'depends', prev.depends, next.depends)
      recordSetDelta(next.id, 'sessionIds', prev.sessionIds ?? [], next.sessionIds ?? [], next.sessionRefs)
      recordRunsDelta(next.id, prev.runs ?? [], next.runs ?? [])
    }
    const prevLen = prev.history.length
    for (let i = prevLen; i < next.history.length; i++) {
      const entry = next.history[i]!
      if (entry.action === 'comment' || entry.action === 'create' || entry.action === 'complete' ||
          (entry.action === 'edit' && entry.note.trim().length > 0) ||
          entry.action === 'reopen' || entry.action === 'cancel' || entry.action === 'archive' ||
          entry.action === 'restore' || entry.action === 'trigger' || entry.action === 'link' ||
          entry.action === 'unlink' || entry.action === 'start' || entry.action === 'take' ||
          entry.action === 'pauseTask' || entry.action === 'resumeTask' ||
          entry.action === 'submitReview' || entry.action === 'returnReview' ||
          entry.action === 'backlog' || entry.action === 'schedule' || entry.action === 'unschedule' ||
          entry.action === 'pause' || entry.action === 'resume' || entry.action === 'run_now' ||
          entry.action === 'confirm_missed_run') {
        const hlc = nextLocalHlc()
        const mut = recordMutation(next.id, 'comment_add', 'history', entry, hlc)
        entry.mutationKey = `${mut.originNodeId}:${mut.originSeq}`
      }
    }
  }

  function collectSubtreePostOrder(list: readonly TaskRecord[], rootId: string): TaskRecord[] {
    const childrenByParent = new Map<string, TaskRecord[]>()
    for (const item of list) {
      if (!item.parent) continue
      const group = childrenByParent.get(item.parent) ?? []
      group.push(item)
      childrenByParent.set(item.parent, group)
    }
    const visited = new Set<string>()
    const postOrder: TaskRecord[] = []
    function visit(nodeId: string) {
      if (visited.has(nodeId)) return
      visited.add(nodeId)
      for (const child of childrenByParent.get(nodeId) ?? []) {
        visit(child.id)
      }
      const node = list.find((item) => item.id === nodeId)
      if (node) postOrder.push(node)
    }
    visit(rootId)
    return postOrder
  }

  function writeLedger(write: () => void) {
    db.exec('BEGIN IMMEDIATE')
    try {
      write()
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      rows = repo.list()
      lastHlc = repo.metaGet('last_hlc')
      originSeq = repo.maxSeqForOrigin(localNodeId)
      throw error
    }
    rows = repo.list()
  }

  function commitLocal(
    mutated: readonly { prev?: TaskRecord; next: TaskRecord }[],
    deleted?: TaskRecord | readonly TaskRecord[],
    beforeCommit?: () => void,
    cmd?: TaskCommand,
    initiator?: string
  ) {
    let stops: string[] = []
    const deletedList: readonly TaskRecord[] = !deleted
      ? []
      : Array.isArray(deleted)
        ? deleted
        : [deleted as TaskRecord]
    writeLedger(() => {
      for (const item of mutated) {
        recordTaskDiff(item.prev, item.next)
        repo.save(item.next)
      }
      for (const item of deletedList) {
        const hlc = nextLocalHlc()
        recordMutation(item.id, 'task_delete', '', { deletedHlc: hlc }, hlc)
        const existingRow = repo.getRow(item.id)
        const tombstoned = { ...item, deletedHlc: hlc }
        repo.save(tombstoned, { deletedHlc: hlc, restoreHlc: existingRow?.restoreHlc ?? null })
      }
      beforeCommit?.()
      stops = progress.record(rows, repo.list(), cmd, initiator)
    })
    progress.notify(stops)
    options.onLocalMutation?.()
  }

  function assertUnarchived(task: TaskRecord) {
    if (task.archived) throw Error('已归档任务不可直接修改，请先恢复')
  }

  function assertRecurringGraphConstraints(list: readonly TaskRecord[], task: TaskRecord) {
    if (isRecurringSchedule(task.schedule)) {
      if (task.parent || task.depends.length > 0) {
        throw Error('循环任务不能包含父任务或前置依赖')
      }
      if (
        list.some(
          (other) =>
            other.id !== task.id &&
            !other.archived &&
            (other.parent === task.id || other.depends.includes(task.id))
        )
      ) {
        throw Error('已有子任务或下游依赖指向该任务，无法设为循环任务')
      }
      return
    }
    if (task.parent) {
      const parentTask = list.find((other) => other.id === task.parent)
      if (parentTask && isRecurringSchedule(parentTask.schedule)) {
        throw Error('不能将循环任务设为父任务或前置依赖')
      }
    }
    for (const depId of task.depends) {
      const depTask = list.find((other) => other.id === depId)
      if (depTask && isRecurringSchedule(depTask.schedule)) {
        throw Error('不能将循环任务设为父任务或前置依赖')
      }
    }
  }

  function rulePlannedDay(atMs: number, schedule?: TaskSchedule): string {
    if (schedule?.recurrence?.timeZone) {
      return zonedDayString(atMs, schedule.recurrence.timeZone)
    }
    return localDay(new Date(atMs))
  }

  function advanceRecurringToFuture(sched: TaskSchedule, hasBot: boolean, nowMs: number): TaskSchedule {
    if (!isRecurringSchedule(sched) || sched.at > nowMs) return sched
    const rec = sched.recurrence
    if (rec?.mode === 'after_completion') {
      const norm = normalizeRecurrence(rec, undefined, hasBot, nowMs)
      return { ...sched, recurrence: norm, at: computeAfterCompletionAt(nowMs, norm) }
    }
    const effectiveRec: TaskRecurrence =
      rec ?? {
        mode: 'calendar',
        frequency: 'custom_minutes',
        minutes: sched.minutes!
      }
    const anchor = sched.anchor ?? sched.at
    const nextAt = nextCalendarOccurrenceAfter(nowMs, effectiveRec, anchor)
    return { ...sched, anchor, at: nextAt }
  }

  function buildSchedule(
    input: { at?: number; minutes?: number; recurrence?: TaskRecurrence },
    hasBot: boolean,
    nowMs: number,
    existing?: TaskSchedule
  ): TaskSchedule {
    if (input.recurrence) {
      const anchor = input.at ?? existing?.anchor ?? nowMs
      const norm = normalizeRecurrence(input.recurrence, input.minutes, hasBot, anchor)
      const at =
        input.at ??
        (norm.mode === 'after_completion'
          ? computeAfterCompletionAt(nowMs, norm)
          : nextCalendarOccurrenceAtOrAfter(nowMs, norm, anchor))
      return {
        at,
        anchor,
        ...(norm.frequency === 'custom_minutes' && norm.minutes ? { minutes: norm.minutes } : {}),
        recurrence: norm,
        ...(existing?.paused ? { paused: true } : {})
      }
    }
    if (input.minutes !== undefined) {
      const at = input.at ?? existing?.at
      if (!at || !Number.isFinite(at) || at <= 0) throw Error('定时时间无效')
      const anchor = input.at ?? existing?.anchor ?? at
      return {
        at,
        anchor,
        minutes: input.minutes,
        ...(existing?.paused ? { paused: true } : {})
      }
    }
    const at = input.at ?? existing?.at
    if (!at || !Number.isFinite(at) || at <= 0) throw Error('定时时间无效')
    return {
      at,
      ...(existing?.minutes ? { anchor: existing.anchor ?? at, minutes: existing.minutes } : {}),
      ...(existing?.recurrence ? { anchor: existing.anchor ?? at, recurrence: existing.recurrence } : {}),
      ...(existing?.paused ? { paused: true } : {})
    }
  }

  function syncLaunchModesFromSchedule(task: TaskRecord) {
    const rec = task.schedule?.recurrence
    if (!rec) return
    if (rec.nativeLaunchMode) {
      task.nativeLaunchMode = rec.nativeLaunchMode
      delete task.launchSafetyMode
    } else if (rec.launchSafetyMode) {
      task.launchSafetyMode = rec.launchSafetyMode
      delete task.nativeLaunchMode
    }
  }

  function syncScheduleLaunchModesFromTask(task: TaskRecord) {
    if (!task.schedule?.recurrence) return
    const nextRec = { ...task.schedule.recurrence }
    if (task.nativeLaunchMode) {
      nextRec.nativeLaunchMode = task.nativeLaunchMode
      delete nextRec.launchSafetyMode
    } else if (task.launchSafetyMode) {
      nextRec.launchSafetyMode = task.launchSafetyMode
      delete nextRec.nativeLaunchMode
    } else {
      delete nextRec.launchSafetyMode
      delete nextRec.nativeLaunchMode
    }
    task.schedule = { ...task.schedule, recurrence: nextRec }
  }

  function checkVersion(task: TaskRecord, version?: number) {
    if (version !== undefined && version !== task.version) {
      throw Error('任务已更新，请刷新后核对最新版本')
    }
  }

  function syncSessions(task: TaskRecord, ids: readonly string[], snapshotMap?: Record<string, TaskSessionSnapshot>) {
    const next = normalizeSessionIds(ids)
    task.sessionIds = next
    if (next[0]) task.sessionId = next[0]
    else delete task.sessionId
    const retainIds = new Set<string>(next)
    for (const run of task.runs ?? []) {
      if (run.sessionId) retainIds.add(run.sessionId)
    }
    const sourceMap = snapshotMap ? { ...(task.sessionRefs ?? {}), ...snapshotMap } : task.sessionRefs
    if (sourceMap) {
      const kept: Record<string, TaskSessionSnapshot> = {}
      for (const sid of retainIds) {
        if (sourceMap[sid]) kept[sid] = sourceMap[sid]!
      }
      if (Object.keys(kept).length) task.sessionRefs = kept
      else delete task.sessionRefs
    }
  }

  function resolveFieldRefs(
    fields: Partial<TaskCommand['fields']> | undefined,
    allowedRows: readonly TaskRecord[] = rows,
    restrictedScope = false
  ) {
    if (!fields) return undefined
    const next: Record<string, unknown> = { ...fields }
    if (fields.parent !== undefined && fields.parent !== null) {
      const resolved = resolveTaskRef(rows, fields.parent)
      if (!resolved || !allowedRows.includes(resolved)) {
        throw Error(
          restrictedScope ? '引用的父任务不存在或不属于当前会话负责范围' : '父任务不存在'
        )
      }
      next.parent = resolved.id
    }
    if (fields.depends !== undefined) {
      next.depends = fields.depends.map((dep) => {
        const resolved = resolveTaskRef(rows, dep)
        if (!resolved || !allowedRows.includes(resolved)) {
          throw Error(
            restrictedScope ? '引用的依赖任务不存在或不属于当前会话负责范围' : '依赖任务不存在'
          )
        }
        return resolved.id
      })
    }
    return next as Partial<NonNullable<TaskCommand['fields']>>
  }

  function stopPending(t: TaskRecord) {
    return awaitingStop(t) || rows.some(child => child.stopRequest?.root === t.id && awaitingStop(child))
  }

  function project(tasks: TaskRecord[]) {
    const pending = new Set(rows.filter(awaitingStop).map(t => t.stopRequest!.root))
    return progress.project(tasks).map(t => {
      if (awaitingStop(t) || pending.has(t.id)) t.stopPending = true
      return t
    })
  }

  function requestStop(prev: TaskRecord, next: TaskRecord, root: string) {
    if (awaitingStop(prev) || prev.manualHold) return
    if (prev.inlineParent && !prev.pendingDelivery) {
      const owner = effectiveTaskOwner(rows, prev)
      if (!owner || (!stopTracking && !isPeerOnlineFn)) return
      // No session stop: the same Bot is also running the parent and other children.
      next.stopRequest = { id: randomUUID(), root, host: resourceHost(owner) || localNodeId }
      return
    }
    const remote = repo.metaGet('remote-launch:' + prev.id)
    const reserved = remote ? JSON.parse(remote)[2] as string : undefined
    const session = reserved ?? prev.pendingDelivery?.sessionId ?? taskExecutionSessionId(prev)
    const bot = prev.activeLaunchId || prev.dispatchRequestedAtMs !== undefined ? prev.assigneeBotId : undefined
    if (!session && !bot) return
    const host = resourceHost(session ?? bot) || localNodeId
    const delegate = reserved || (session && session === repo.metaGet('remote-issued:' + prev.id))
    if (host === localNodeId && !isPeerOnlineFn && !stopTracking) return
    next.stopRequest = { id: randomUUID(), root, host, ...(session ? { session } : {}),
      ...(delegate ? { delegate: localNodeId } : {}) }
  }

  let stopTracking = false
  function occupiedByOther(task: TaskRecord, sid: string) {
    const key = localizeRefOnImport(sid, localNodeId)
    return rows.some(other => other.id !== task.id && !other.archived &&
      (localizeRefOnImport(other.pendingDelivery?.sessionId, localNodeId) === key ||
       (['in_progress', 'paused', 'pending_review'].includes(other.status) && localizeRefOnImport(taskExecutionSessionId(other), localNodeId) === key)))
  }

  // #212 wrote a user start without dispatching. Check the original journal
  // because old history entries can acquire a default author on read.
  function legacyStart(t: TaskRecord, session: string) {
    const start = t.history.findLast(h => h.action !== 'comment' && h.action !== 'edit')
    if (start?.action !== 'start' || start.author !== 'user' || !start.mutationKey) return
    const status = repo.getFieldClock(t.id, 'status')
    const assigned = repo.getFieldClock(t.id, 'assigneeBotId')
    const links = repo.listSetElements(t.id, 'sessionIds')
    if (!status?.endsWith(':' + localNodeId) || !assigned?.endsWith(':' + localNodeId) || assigned >= status ||
        links.length !== 1 || links[0]?.elemKey !== session || links[0].addedHlc >= status ||
        !links[0].addedHlc.endsWith(':' + localNodeId) || links[0].removedHlc ||
        ['pendingDelivery', 'launchSessionId', 'activeLaunchId', 'manualHold', 'stopRequest', 'pauseFence',
          'cancelFence', 'schedule', 'dispatchRequestedAtMs'].some(key => repo.getFieldClock(t.id, key))) return
    return db.prepare(`SELECT 1 FROM task_mutations h JOIN task_mutations s
      ON s.task_uid=h.task_uid AND s.origin_node_id=h.origin_node_id AND s.hlc<h.hlc
      WHERE s.task_uid=? AND s.origin_node_id=? AND s.hlc=? AND s.op_kind='set_scalar'
      AND s.field_or_set='status' AND s.payload_json='"in_progress"'
      AND h.origin_node_id || ':' || h.origin_seq=? AND h.op_kind='comment_add' AND h.field_or_set='history'
      AND json_valid(h.payload_json) AND json_extract(h.payload_json,'$.action')='start'
      AND json_extract(h.payload_json,'$.author')='user'`).get(t.id, localNodeId, status, start.mutationKey)
  }

  function upgradeLegacyStarts(available: (session: string, bot: string) => boolean) {
    const key = 'legacy-start-212'
    if (repo.metaGet(key)) return
    // Bypass progression.record so inline descendants cannot trigger a wake.
    writeLedger(() => {
      for (const t of rows) {
        const session = t.sessionIds?.[0]
        const bot = t.assigneeBotId
        if (t.archived || t.status !== 'in_progress' || !session || !bot || resourceHost(session) ||
            resourceHost(bot) || t.sessionIds?.length !== 1 || (t.sessionRefs?.[session]?.kind ?? 'bot') !== 'bot' ||
            t.schedule || t.inlineParent || t.activeCycleRunId || t.activeLaunchId || t.launchSessionId ||
            t.dispatchRequestedAtMs !== undefined || t.missedScheduleAtMs !== undefined || t.launchError ||
            t.pendingDelivery || t.stopRequest || t.manualHold || t.pauseFence || t.cancelFence ||
            !legacyStart(t, session) || stopPending(t) || progress.uncertainFor(t.id) || heldAbove(rows, t) ||
            startBlockers(rows, t).length || occupiedByOther(t, session) ||
            rows.some(other => other !== t && !other.archived && other.status === 'in_progress' &&
              taskHasSession(other, session, localNodeId)) || !available(session, bot)) continue
        const next = { ...t, launchSessionId: session, version: t.version + 1 }
        recordTaskDiff(t, next)
        repo.save(next)
      }
      repo.metaSet(key, '1')
    })
  }

  function command(input: TaskCommand, rawActor?: TaskCommandActor): TaskRecord {
    return applyCommand(input, rawActor)
  }

  function applyCommand(input: TaskCommand, rawActor?: TaskCommandActor,
    approval?: { session: string; finish: (task: TaskRecord) => void }): TaskRecord {
    const actor: TaskCommandActor = rawActor ?? { kind: 'user' }
    function commit(changes: { prev?: TaskRecord; next: TaskRecord }[], deleted: TaskRecord[] = []) {
      if (actor.kind === 'user' && (actor.localOnly || (actor.pairedWorkbench &&
          !['cancel', 'pauseTask'].includes(input.action)))) {
        assertLocalTargets(localNodeId, rows, [
          ...changes.flatMap(({ prev, next }) => prev ? [prev, next] : [next]), ...deleted
        ], actor.localOnly ? undefined : isPeerOnlineFn)
      }
      commitLocal(changes, deleted, approval ? () => approval.finish(changes[0]!.next) : undefined,
        { ...input, id: changes[0]?.next.id }, actor.kind === 'managed_session' ? actor.sessionId : undefined)
    }
    const historyAuthor = approval ? formatTaskSessionAuthor(approval.session) :
      actor.kind === 'managed_session' ? formatTaskSessionAuthor(actor.sessionId) : 'user'
    if (actor.kind === 'managed_session' && managedTaskDecision(input) !== 'allow') {
      if (input.action === 'create') throw Error('受管会话仅允许创建无定时、无权限覆盖的待办草稿任务')
      if (input.action === 'edit') throw Error('该字段需要用户确认或不允许修改')
      throw Error('受管会话无权执行该操作')
    }
    // Older clients can clear persisted overrides, but cannot set new ones.
    if (
      input.fields?.launchSafetyMode != null || input.fields?.nativeLaunchMode != null ||
      input.recurrence?.launchSafetyMode != null || input.recurrence?.nativeLaunchMode != null ||
      input.runNowSafetyMode !== undefined || input.runNowNativeLaunchMode !== undefined
    ) throw Error('任务已统一继承 Bot 权限，请在 Bot 默认设置中调整')
    if (input.verifyExecution && (actor.kind !== 'user' || approval || input.action !== 'comment' ||
        input.attention || input.finalReview)) throw Error('仅用户可核实执行')
    if (input.inlineParent !== undefined && (input.action !== 'start' || input.delivery || input.newSession ||
        input.fields || input.sessionId)) throw Error('直接推进与独立会话参数不能混用')
    if ((input.delivery || input.newSession) && input.action !== 'start') throw Error('只有启动操作可以指定执行会话')
    if ((input.finalReview || input.attention) && (input.action !== 'comment' || approval ||
        (input.finalReview && input.attention))) throw Error('无效的任务事件')
    const note = input.note?.trim() ?? ''
    if (actor.kind === 'managed_session' && input.action !== 'comment' &&
        rows.some(t => t.manualHold && localizeRefOnImport(taskExecutionSessionId(t), localNodeId) === actor.sessionId)) {
      throw Error('人工中断后等待用户指示')
    }
    const allowedRows = actor.kind === 'managed_session'
      ? managedTaskScope(rows, actor.sessionId, localNodeId)
      : rows
    if (input.action === 'create') {
      if (!input.fields?.title?.trim()) throw Error('请填写任务标题')
      const resolvedFields = resolveFieldRefs(
        input.fields,
        allowedRows,
        actor.kind === 'managed_session'
      )!
      const candidate = [...rows]
      const nowMs = now()
      const created = add(candidate, mintUid(), resolvedFields, historyAuthor, {
        nowMs,
        originNodeId: localNodeId
      })
      if (input.at !== undefined || input.recurrence !== undefined || input.minutes !== undefined) {
        const isRec = input.recurrence !== undefined || input.minutes !== undefined
        created.schedule = buildSchedule(input, Boolean(created.assigneeBotId), nowMs)
        if (isRec) {
          created.due = null
        }
        log(created, 'schedule', note, historyAuthor, undefined, nowMs)
      }
      assertRecurringGraphConstraints(candidate, created)
      validateGraph(candidate)
      commit([{ next: created }])
      return structuredClone(rows.find((r) => r.id === created.id)!)
    }

    const current = requireTask(rows, input.id)
    if (!allowedRows.includes(current)) throw Error('任务不存在或不属于当前会话负责范围')
    if (input.finalReview && (actor.kind !== 'user' || current.parent || current.archived ||
        current.pendingDelivery || current.status !== 'pending_review' || input.version !== current.version ||
        !taskExecutionSessionId(current))) throw Error('仅用户可授权当前主任务交付的最终验收')
    if (actor.kind === 'managed_session' && heldAbove(rows, current) && input.action !== 'comment') {
      throw Error('上级任务已暂停或停止推进')
    }
    if (actor.kind === 'managed_session' && (input.action === 'complete' || input.action === 'returnReview')) {
      if (!(input.action === 'complete' && progress.authorized(current, actor.sessionId)) &&
          (!current.parent || !allowedRows.some(t => t.id === current.parent) || current.status !== 'pending_review')) {
        throw Error('只能验收负责范围内的待验收子任务')
      }
    }
    checkVersion(current, input.version)

    const ownerHost = resourceHost(current.inlineParent ? effectiveTaskOwner(rows, current) : taskExecutionSessionId(current))
    if ((input.newSession || input.delivery) && heldAbove(rows, current)) throw Error('上级任务已暂停或停止推进')
    if ((input.verifyExecution || input.newSession || input.delivery) && ownerHost && ownerHost !== localNodeId) {
      throw Error('请在原负责会话所在主机核实并移交，不能由副本接管')
    }
    if (input.action === 'backlog' && current.status === 'cancelled') throw Error('请显式重新打开已取消的任务')
    if (input.verifyExecution && (input.version !== current.version || stopPending(current) ||
        (!current.manualHold && !progress.uncertainFor(current.id)))) throw Error('执行状态已变化，请重新核对')
    if ((stopPending(current) || current.manualHold || progress.uncertainFor(current.id)) &&
        !['cancel', 'pauseTask', 'comment'].includes(input.action)) throw Error('请先核实停止或执行回执')
    if (current.activeLaunchId && repo.metaGet('remote-launch:' + current.id) &&
        !['link', 'comment', 'edit', 'pauseTask', 'cancel'].includes(input.action)) throw Error('请先核实跨机启动结果')
    if (current.pendingDelivery && !input.delivery && !['comment', 'cancel', 'pauseTask'].includes(input.action)) {
      throw Error('请先核对上次任务投递结果')
    }
    if (input.action === 'delete') {
      if (!current.archived) throw Error('请先归档任务，再执行永久删除')
      const subtree = collectSubtreePostOrder(rows, current.id)
      if (subtree.some((t) => !t.archived)) {
        throw Error('请先归档全部子任务，再执行永久删除')
      }
      const subtreeIds = new Set(subtree.map((t) => t.id))
      if (
        rows.some(
          (t) =>
            !subtreeIds.has(t.id) &&
            ((t.parent !== null && subtreeIds.has(t.parent)) || t.depends.some((dep) => subtreeIds.has(dep)))
        )
      ) {
        throw Error('请先解除指向该任务的子任务或前置依赖引用')
      }
      if (!input.confirmDelete) throw Error('永久删除必须由用户确认')
      commit([], subtree)
      return structuredClone(current)
    }

    const prevSnap = structuredClone(current)
    const candidate = rows.map((t) => (t.id === current.id ? structuredClone(t) : t))
    const task = candidate.find((t) => t.id === current.id)!
    // Lift old recurrence-only settings before a command can remove or replace the schedule.
    if (!task.launchSafetyMode && !task.nativeLaunchMode) syncLaunchModesFromSchedule(task)
    const extraMutated: { prev?: TaskRecord; next: TaskRecord }[] = []

    if (input.delivery) {
      assertUnarchived(task)
      const { phase, id, handoffFrom } = input.delivery
      const sid = input.sessionId
      if (input.newSession || !sid || input.version === undefined ||
          !normalizeSessionIds(task.sessionIds, task.sessionId).includes(sid) ||
          task.schedule || task.launchError || task.activeLaunchId || task.dispatchRequestedAtMs !== undefined ||
          (task.status !== 'todo' && task.status !== 'in_progress')) throw Error('当前任务无法投递到该会话')
      if (phase === 'reserve') {
        if (task.pendingDelivery) throw Error('请先核对上次任务投递结果')
        const kind = task.sessionRefs?.[sid]?.kind
        if (kind && kind !== 'bot') throw Error('只能向 Bot 会话发送任务')
        if (startBlockers(candidate, task).length) throw Error('请先完成前置依赖任务')
        const owner = taskExecutionSessionId(task)
        if ((owner && owner !== sid ? owner : undefined) !== handoffFrom) throw Error('请确认原负责会话后再移交')
        if (occupiedByOther(task, sid)) throw Error('该会话正在负责其他任务')
        task.pendingDelivery = { id, sessionId: sid }
        task.version++
      } else {
        if (task.pendingDelivery?.id !== id || task.pendingDelivery.sessionId !== sid) throw Error('投递已变更，请重新核对')
        delete task.pendingDelivery
        if (phase === 'confirm') {
          if (occupiedByOther(task, sid)) throw Error('该会话正在负责其他任务')
          delete task.inlineParent
          task.launchSessionId = sid
          const run = task.runs?.find(r => r.runId === task.activeCycleRunId)
          if (run) upsertTaskRun(task, { ...run, sessionId: sid })
          task.status = 'in_progress'
          delete task.lastCompletedCycle
          log(task, 'start', sid, historyAuthor, undefined, now())
        } else task.version++
      }
      commit([{ prev: prevSnap, next: task }])
      return structuredClone(rows.find(r => r.id === task.id)!)
    }
    if (input.verifyExecution) delete task.manualHold
    if (input.action === 'resumeTask') delete task.pauseFence
    if (input.action === 'reopen') delete task.cancelFence
    const held = task.status === 'paused' || task.status === 'pending_review'
    if (held && (input.action === 'runNow' || input.action === 'reopen' || input.action === 'backlog' ||
        input.recurrence || input.minutes !== undefined)) {
      throw Error('请先恢复任务或退回进行中')
    }
    if (task.status === 'paused' && input.action === 'complete') throw Error('请先恢复任务再完成')

    if (input.action === 'runNow') {
      assertUnarchived(task)
      if (startBlockers(candidate, task).length) throw Error('请先完成前置依赖任务')
      if (!task.schedule) throw Error('只有定时或循环任务支持立即运行一次')
      const nowMs = now()
      if (task.status === 'in_progress' || task.activeCycleRunId || task.missedScheduleAtMs !== undefined) {
        throw Error('请先处理当前期次，再立即运行')
      }
      const today = rulePlannedDay(nowMs, task.schedule)
      const manualRunId = mintLaunchId('manual', nowMs)
      task.acceptance = resetChecklistChecks(task.acceptance)
      task.planned = today
      delete task.missedScheduleAtMs
      delete task.launchError
      delete task.lastCompletedCycle
      delete task.dispatchRequestedAtMs
      delete task.pendingLaunchOverride
      if (!isRecurringSchedule(task.schedule)) {
        delete task.schedule
      }
      task.activeCycleRunId = manualRunId
      if (task.assigneeBotId) {
        task.status = 'in_progress'
        task.activeLaunchId = manualRunId
        upsertTaskRun(task, {
          runId: manualRunId,
          triggeredAtMs: nowMs,
          status: 'running'
        })
      } else {
        task.status = 'todo'
        delete task.activeLaunchId
        upsertTaskRun(task, {
          runId: manualRunId,
          triggeredAtMs: nowMs,
          status: 'todo'
        })
      }
      log(task, 'run_now', note, historyAuthor, undefined, nowMs)
      commit([{ prev: prevSnap, next: task }])
      return structuredClone(rows.find((r) => r.id === task.id)!)
    }

    switch (input.action) {
      case 'archive': {
        const nowMs = now()
        const subtree = collectSubtreePostOrder(rows, task.id)
        const unarchivedDescendants = subtree.filter((node) => node.id !== task.id && !node.archived)
        if (task.archived && unarchivedDescendants.length === 0) return structuredClone(task)
        if (!task.archived) {
          task.archived = true
          delete task.lastCompletedCycle
          log(task, 'archive', note, historyAuthor, undefined, nowMs)
        }
        for (const desc of unarchivedDescendants) {
          const prevDesc = structuredClone(desc)
          const nextDesc = structuredClone(desc)
          nextDesc.archived = true
          delete nextDesc.lastCompletedCycle
          log(nextDesc, 'archive', note, historyAuthor, undefined, nowMs)
          extraMutated.push({ prev: prevDesc, next: nextDesc })
        }
        break
      }
      case 'restore': {
        const nowMs = now()
        const subtree = collectSubtreePostOrder(rows, task.id)
        const archivedDescendants = subtree.filter((node) => node.id !== task.id && node.archived)
        if (!task.archived && archivedDescendants.length === 0) return structuredClone(task)
        // Check all relationships before mutating any node in the restored tree.
        for (const node of subtree) assertRecurringGraphConstraints(candidate, node)
        if (task.archived) {
          task.archived = false
          if (task.schedule && !task.schedule.paused && isRecurringSchedule(task.schedule) && task.schedule.at <= nowMs) {
            task.schedule = advanceRecurringToFuture(task.schedule, Boolean(task.assigneeBotId), nowMs)
          }
          log(task, 'restore', note, historyAuthor, undefined, nowMs)
        }
        for (const desc of archivedDescendants) {
          const prevDesc = structuredClone(desc)
          const nextDesc = structuredClone(desc)
          nextDesc.archived = false
          if (
            nextDesc.schedule &&
            !nextDesc.schedule.paused &&
            isRecurringSchedule(nextDesc.schedule) &&
            nextDesc.schedule.at <= nowMs
          ) {
            nextDesc.schedule = advanceRecurringToFuture(nextDesc.schedule, Boolean(nextDesc.assigneeBotId), nowMs)
          }
          log(nextDesc, 'restore', note, historyAuthor, undefined, nowMs)
          extraMutated.push({ prev: prevDesc, next: nextDesc })
        }
        break
      }
      case 'edit': {
        assertUnarchived(task)
        const nowMs = now()
        if (input.fields) {
          const resolvedFields = resolveFieldRefs(input.fields, allowedRows, actor.kind === 'managed_session')!
          const merged = TaskFieldsSchema.parse({
            title: task.title,
            description: task.description,
            acceptance: task.acceptance,
            priority: task.priority,
            tags: task.tags,
            parent: task.parent,
            depends: task.depends,
            planned: task.planned,
            due: task.due,
            source: task.source,
            assigneeBotId: task.assigneeBotId ?? null,
            ...resolvedFields
          })
          if (merged.parent === task.id || merged.depends.includes(task.id)) {
            throw Error('任务层级或依赖存在循环')
          }
          if (task.inlineParent && (merged.parent !== task.parent || merged.assigneeBotId !== task.assigneeBotId)) {
            throw Error('请先退回待办再调整直接推进关系')
          }
          const existingSessions = normalizeSessionIds(task.sessionIds, task.sessionId)
          if (held && (merged.assigneeBotId ?? null) !== (task.assigneeBotId ?? null)) {
            throw Error('请先恢复任务或退回进行中再改派')
          }
          const canReassignWaitingRecurring =
            isRecurringSchedule(task.schedule) && task.status === 'todo' && !task.activeCycleRunId
          if (
            (taskExecutionSessionId(task) || task.activeLaunchId || task.launchError) &&
            !canReassignWaitingRecurring &&
            (merged.assigneeBotId ?? null) !== (task.assigneeBotId ?? null)
          ) {
            throw Error('已关联会话，无法直接改派')
          }
          if (resolvedFields.sessionIds && task.launchSessionId && !merged.sessionIds?.includes(task.launchSessionId)) {
            throw Error('不能通过编辑移除负责会话')
          }
          const owner = taskExecutionSessionId(task)
          const kind = owner && resolvedFields.sessionRefs?.[owner]?.kind
          if (kind && kind !== 'bot') throw Error('负责会话必须是 Bot 会话')
          const mergedRefs =
            resolvedFields.sessionRefs !== undefined
              ? { ...(task.sessionRefs ?? {}), ...resolvedFields.sessionRefs }
              : task.sessionRefs
          const clearLegacy = (merged.assigneeBotId ?? null) !== (task.assigneeBotId ?? null) ||
            resolvedFields.launchSafetyMode === null || resolvedFields.nativeLaunchMode === null
          const { launchSafetyMode, nativeLaunchMode, ...restMerged } = merged
          Object.assign(task, restMerged)
          if (clearLegacy) {
            if ((task.launchSafetyMode || task.nativeLaunchMode || task.pendingLaunchOverride) &&
                (prevSnap.activeLaunchId || canDispatch(prevSnap))) {
              throw Error('任务正在派发，请等待派发结束或退回待办后再改用 Bot 默认权限')
            }
            delete task.launchSafetyMode
            delete task.nativeLaunchMode
            delete task.pendingLaunchOverride
            syncScheduleLaunchModesFromTask(task)
          }
          syncSessions(
            task,
            resolvedFields.sessionIds !== undefined ? (merged.sessionIds ?? []) : existingSessions,
            mergedRefs
          )
        }
        if (input.at !== undefined || input.minutes !== undefined || input.recurrence !== undefined) {
          const candidateSched = buildSchedule(input, Boolean(task.assigneeBotId), nowMs, task.schedule)
          const sameConfig =
            input.at === undefined &&
            prevSnap.schedule !== undefined &&
            scheduleConfigSignature(prevSnap.schedule) === scheduleConfigSignature(candidateSched)
          task.schedule = sameConfig
            ? {
                ...candidateSched,
                at: prevSnap.schedule!.at,
                ...(prevSnap.schedule!.anchor !== undefined ? { anchor: prevSnap.schedule!.anchor } : {})
              }
            : candidateSched
          if (isRecurringSchedule(task.schedule)) {
            task.due = null
            syncScheduleLaunchModesFromTask(task)
          }
        }
        if (isRecurringSchedule(task.schedule)) {
          task.due = null
        }
        assertRecurringGraphConstraints(candidate, task)
        validateGraph(candidate)
        delete task.lastCompletedCycle
        const renameNote =
          task.title !== prevSnap.title ? `标题：${prevSnap.title} → ${task.title}` : ''
        const editNote = renameNote && note ? `${renameNote}\n${note}` : renameNote || note
        log(task, 'edit', editNote, historyAuthor, undefined, nowMs)
        break
      }
      case 'start':
      case 'take': {
        assertUnarchived(task)
        const linked = normalizeSessionIds(task.sessionIds, task.sessionId)
        if (input.inlineParent) {
          if (task.status !== 'todo' || !task.parent || task.schedule || task.launchSessionId || task.launchError ||
              task.missedScheduleAtMs !== undefined || heldAbove(rows, task)) throw Error('仅无独立执行的普通子任务可由上级直接推进')
          if (startBlockers(candidate, task).length) throw Error('请先完成前置依赖任务')
          task.inlineParent = true
          task.status = 'in_progress'
          const owner = localizeRefOnImport(effectiveTaskOwner(candidate, task), localNodeId)
          if (!owner || resourceHost(owner) || (actor.kind === 'managed_session' && task.assigneeBotId &&
              localizeRefOnImport(task.assigneeBotId, localNodeId) !== actor.botId) || !managedTaskScope(candidate, owner, localNodeId).includes(task) ||
              (actor.kind === 'managed_session' && owner !== actor.sessionId)) {
            throw Error('需要同一 Bot 的有效上级负责会话，请核实负责人或独立启动')
          }
          log(task, 'start', note, historyAuthor, undefined, now())
          break
        }
        if (input.action === 'start' && !input.newSession && !task.schedule && task.assigneeBotId && linked.length) {
          throw Error('已有会话关联，请在任务详情选择空闲会话发送或新开执行；上级负责会话可用 --inline-parent 直接推进子任务')
        }
        delete task.inlineParent
        if (input.newSession && linked.length >= 32) {
          throw Error('请先移除一个参考书签再新开会话')
        }
        if (input.newSession && input.fields?.assigneeBotId && input.fields.assigneeBotId !== task.assigneeBotId) {
          task.assigneeBotId = input.fields.assigneeBotId
          delete task.launchSafetyMode
          delete task.nativeLaunchMode
          delete task.pendingLaunchOverride
        }
        if (input.newSession && (input.version === undefined || !task.assigneeBotId || task.schedule ||
            task.activeLaunchId || task.launchError || task.dispatchRequestedAtMs !== undefined)) {
          throw Error('当前任务无法新开执行会话')
        }
        if (task.status !== 'todo' && !(input.newSession && task.status === 'in_progress')) throw Error('只有待开始事项可以开始推进')
        if (startBlockers(candidate, task).length) throw Error('请先完成前置依赖任务')
        const nowMs = now()
        const isRec = isRecurringSchedule(task.schedule)
        if (task.schedule && !isRec) {
          delete task.schedule
        }
        if (task.launchError) delete task.launchSessionId
        task.status = 'in_progress'
        delete task.launchError
        delete task.missedScheduleAtMs
        delete task.dispatchRequestedAtMs
        delete task.lastCompletedCycle
        if (isRec) {
          const runId = task.activeCycleRunId ?? mintLaunchId('manual', nowMs)
          task.activeCycleRunId = runId
          if (task.assigneeBotId) {
            task.activeLaunchId = runId
          }
          upsertTaskRun(task, {
            runId,
            triggeredAtMs: nowMs,
            status: 'running'
          })
        } else if (input.newSession) {
          delete task.launchSessionId
          task.activeLaunchId = mintLaunchId('retry', nowMs)
        } else if (task.assigneeBotId && linked.length === 0 && !task.launchSessionId) {
          task.activeLaunchId = mintLaunchId('launch', nowMs)
        }
        log(task, input.action, note, historyAuthor, undefined, nowMs)
        break
      }
      case 'pauseTask':
      case 'submitReview': {
        assertUnarchived(task)
        if (task.status !== 'in_progress' || isRecurringSchedule(task.schedule)) {
          throw Error('只有进行中的非循环任务可以暂停或提交验收')
        }
        if (input.action === 'pauseTask') {
          delete task.pendingDelivery
          task.status = 'paused'
          task.pauseFence = true
          requestStop(prevSnap, task, task.id)
          for (const child of collectSubtreePostOrder(rows, task.id)) {
            if (child.id === task.id || child.archived || child.manualHold || heldAbove(rows, child) ||
                !['in_progress', 'pending_review'].includes(child.status)) continue
            const next = structuredClone(child)
            requestStop(child, next, task.id)
            if (next.stopRequest?.id !== child.stopRequest?.id) extraMutated.push({ prev: child, next })
          }
          // Suspend outstanding intent even on older peers that only see in_progress.
          if (task.activeLaunchId) task.pausedLaunchId = task.activeLaunchId
          if (task.dispatchRequestedAtMs !== undefined) task.pausedDispatchAtMs = task.dispatchRequestedAtMs
        } else {
          if (blockers(candidate, task).length) throw Error('请先完成未结束的子任务或前置依赖')
          task.status = 'pending_review'
          delete task.pendingLaunchOverride
        }
        delete task.activeLaunchId
        delete task.dispatchRequestedAtMs
        log(task, input.action, note, historyAuthor, undefined, now())
        break
      }
      case 'resumeTask':
      case 'returnReview': {
        assertUnarchived(task)
        if (input.action === 'resumeTask' ? task.status !== 'paused' : task.status !== 'pending_review') {
          throw Error('任务状态不匹配，无法恢复或退回')
        }
        if (startBlockers(candidate, task).length) throw Error('请先完成前置依赖任务')
        if (task.status === 'paused' && task.assigneeBotId) {
          if (task.pausedLaunchId && !task.launchSessionId) task.activeLaunchId = task.pausedLaunchId
          if (task.pausedDispatchAtMs !== undefined && !task.launchSessionId) task.dispatchRequestedAtMs = task.pausedDispatchAtMs
        }
        delete task.pausedLaunchId
        delete task.pausedDispatchAtMs
        task.status = 'in_progress'
        log(task, input.action, note, historyAuthor, undefined, now())
        break
      }
      case 'backlog':
      case 'reopen': {
        assertUnarchived(task)
        const isRec = isRecurringSchedule(task.schedule)
        const nowMs = now()
        // Special case: Undo just-completed recurring cycle via `reopen`
        if (input.action === 'reopen' && isRec && task.lastCompletedCycle && !task.launchError) {
          const snap = task.lastCompletedCycle
          const existingRun = (task.runs ?? []).find((r) => r.runId === snap.runId)
          if (existingRun) {
            const { finishedAtMs: _f, ...restRun } = existingRun
            upsertTaskRun(task, {
              ...restRun,
              status: snap.prevStatus === 'in_progress' ? 'running' : 'todo'
            })
          }
          task.status = snap.prevStatus
          task.activeCycleRunId = snap.runId
          if (snap.prevMissedAt !== undefined) task.missedScheduleAtMs = snap.prevMissedAt
          if (snap.prevLaunchId && !existingRun?.sessionId) task.activeLaunchId = snap.prevLaunchId
          if (snap.prevOverride) task.pendingLaunchOverride = snap.prevOverride
          if (snap.prevDispatchAt !== undefined) task.dispatchRequestedAtMs = snap.prevDispatchAt
          task.acceptance = snap.prevAcceptance
          task.planned = snap.prevPlanned
          if (task.schedule) {
            task.schedule = { ...task.schedule, at: snap.prevScheduleAt }
          }
          delete task.lastCompletedCycle
          log(task, 'reopen', note, historyAuthor, undefined, nowMs)
          break
        }

        if (task.status === 'todo' && !task.launchError) throw Error('任务已处于待开始状态')
        const hadLaunchError = Boolean(task.launchError)
        delete task.launchError
        delete task.lastCompletedCycle
        const currentIds = normalizeSessionIds(task.sessionIds, task.sessionId)
        if (input.action === 'backlog') {
          delete task.inlineParent
          if (isRec) {
            if (task.activeCycleRunId) {
              const curRun = (task.runs ?? []).find((r) => r.runId === task.activeCycleRunId)
              if (curRun && (curRun.status === 'running' || curRun.status === 'todo')) {
                upsertTaskRun(task, { ...curRun, status: 'cancelled', finishedAtMs: nowMs })
              }
            }
            delete task.activeCycleRunId
            delete task.activeLaunchId
            delete task.pendingLaunchOverride
            delete task.dispatchRequestedAtMs
            delete task.launchSessionId
          } else {
            // Preserve both the resume target and unrelated bookmarks.
            if (hadLaunchError) delete task.launchSessionId
            delete task.activeLaunchId
            delete task.activeCycleRunId
            delete task.pendingLaunchOverride
            delete task.dispatchRequestedAtMs
          }
          task.status = 'todo'
        } else if (hadLaunchError) {
          const failedSid = task.launchSessionId
          delete task.launchSessionId
          const remainingIds = failedSid ? currentIds.filter((s) => s !== failedSid) : currentIds
          syncSessions(task, remainingIds)
          if (!startBlockers(candidate, task).length) {
            task.status = 'in_progress'
            if (task.assigneeBotId) {
              const retryId = task.activeCycleRunId ?? mintLaunchId(isRec ? 'manual' : 'retry', nowMs)
              task.activeLaunchId = retryId
              task.dispatchRequestedAtMs = nowMs
              if (isRec) {
                task.activeCycleRunId = retryId
                const curRun = (task.runs ?? []).find((r) => r.runId === retryId)
                if (curRun) {
                  const { error: _e, finishedAtMs: _f, ...restRun } = curRun
                  upsertTaskRun(task, { ...restRun, status: 'running' })
                } else {
                  upsertTaskRun(task, {
                    runId: retryId,
                    triggeredAtMs: nowMs,
                    status: 'running'
                  })
                }
              }
            } else {
              delete task.dispatchRequestedAtMs
            }
          } else {
            task.status = 'todo'
            delete task.dispatchRequestedAtMs
          }
        } else {
          delete task.dispatchRequestedAtMs
          syncSessions(task, currentIds)
          task.status = 'in_progress'
          if (!(task.inlineParent ? effectiveTaskOwner(candidate, task) : taskExecutionSessionId(task)) ||
              startBlockers(candidate, task).length) {
            task.status = 'todo'
            delete task.inlineParent
          }
        }
        log(task, input.action, note, historyAuthor, undefined, nowMs)
        break
      }
      case 'link': {
        assertUnarchived(task)
        const sid = input.sessionId?.trim()
        if (!sid) throw Error('请指定要关联的会话')
        const currentIds = normalizeSessionIds(task.sessionIds, task.sessionId)
        if (currentIds.includes(sid)) {
          if (sid === taskExecutionSessionId(task) && input.sessionSnapshot?.kind && input.sessionSnapshot.kind !== 'bot') {
            throw Error('负责会话必须是 Bot 会话')
          }
          if (input.sessionSnapshot) {
            const nextRefs = { ...(task.sessionRefs ?? {}), [sid]: input.sessionSnapshot }
            task.sessionRefs = nextRefs
            commit([{ prev: prevSnap, next: task }])
            return structuredClone(rows.find((r) => r.id === task.id)!)
          }
          return structuredClone(task)
        }
        if (currentIds.length >= 32) throw Error('单条任务最多关联 32 条会话')
        const nextRefs = input.sessionSnapshot
          ? { ...(task.sessionRefs ?? {}), [sid]: input.sessionSnapshot }
          : task.sessionRefs
        syncSessions(task, [...currentIds, sid], nextRefs)
        log(task, 'link', sid, historyAuthor, undefined, now())
        break
      }
      case 'unlink': {
        assertUnarchived(task)
        const sid = input.sessionId?.trim()
        if (!sid) throw Error('请指定要解绑的会话')
        const currentIds = normalizeSessionIds(task.sessionIds, task.sessionId)
        if (!currentIds.includes(sid)) return structuredClone(task)
        if (sid === taskExecutionSessionId(task)) throw Error('请先移交负责会话')
        if (sid === task.launchSessionId && task.launchError) throw Error('请先核对上次派发结果')
        const nextIds = currentIds.filter((item) => item !== sid)
        if (sid === task.launchSessionId) delete task.launchSessionId
        syncSessions(task, nextIds)
        log(task, 'unlink', sid, historyAuthor, undefined, now())
        break
      }
      case 'complete': {
        assertUnarchived(task)
        const doneAt = now()
        if (isRecurringSchedule(task.schedule) && !input.endRecurrence) {
          if (blockers(candidate, task).length) throw Error('请先完成未结束的子任务或前置依赖')
          const openRun =
            (task.activeCycleRunId
              ? (task.runs ?? []).find((r) => r.runId === task.activeCycleRunId)
              : undefined) ?? (task.runs ?? []).find((r) => r.status === 'running' || r.status === 'todo')
          const runId = openRun?.runId ?? mintLaunchId('manual', doneAt)
          task.lastCompletedCycle = {
            runId,
            prevStatus: prevSnap.status,
            prevAcceptance: prevSnap.acceptance,
            prevScheduleAt: prevSnap.schedule!.at,
            ...(prevSnap.missedScheduleAtMs !== undefined ? { prevMissedAt: prevSnap.missedScheduleAtMs } : {}),
            ...(prevSnap.activeLaunchId ? { prevLaunchId: prevSnap.activeLaunchId } : {}),
            ...(prevSnap.pendingLaunchOverride ? { prevOverride: prevSnap.pendingLaunchOverride } : {}),
            ...(prevSnap.dispatchRequestedAtMs !== undefined ? { prevDispatchAt: prevSnap.dispatchRequestedAtMs } : {}),
            prevPlanned: prevSnap.planned ?? null,
            ...(prevSnap.launchSessionId ? { prevSessionId: prevSnap.launchSessionId } : {}),
            completedAtMs: doneAt
          }
          upsertTaskRun(task, {
            ...(openRun ?? { runId, triggeredAtMs: doneAt }),
            runId,
            status: 'done',
            finishedAtMs: doneAt
          })
          task.status = 'todo'
          task.acceptance = resetChecklistChecks(task.acceptance)
          task.planned = null
          delete task.activeCycleRunId
          delete task.activeLaunchId
          delete task.missedScheduleAtMs
          delete task.launchError
          delete task.dispatchRequestedAtMs
          delete task.pendingLaunchOverride
          if (task.schedule?.recurrence?.mode === 'after_completion') {
            task.schedule = {
              ...task.schedule,
              at: computeAfterCompletionAt(doneAt, task.schedule.recurrence)
            }
          }
          log(task, 'complete', note, historyAuthor, undefined, doneAt)
          break
        }
        if (task.status === 'done') return structuredClone(task)
        if (task.status === 'cancelled') throw Error('已取消任务请先重新打开')
        if (blockers(candidate, task).length) throw Error('请先完成未结束的子任务或前置依赖')
        if (task.activeCycleRunId) {
          const curRun = (task.runs ?? []).find((r) => r.runId === task.activeCycleRunId)
          if (curRun && (curRun.status === 'running' || curRun.status === 'todo')) {
            upsertTaskRun(task, { ...curRun, status: 'done', finishedAtMs: doneAt })
          }
        }
        task.status = 'done'
        delete task.schedule
        delete task.missedScheduleAtMs
        delete task.dispatchRequestedAtMs
        delete task.activeCycleRunId
        delete task.activeLaunchId
        delete task.pendingLaunchOverride
        delete task.lastCompletedCycle
        log(task, 'complete', note, historyAuthor, undefined, doneAt)
        break
      }
      case 'cancel': {
        assertUnarchived(task)
        if (task.status === 'done' || task.status === 'cancelled') {
          throw Error('已结束任务无需取消')
        }
        const cancelledAt = now()
        function cancel(next: TaskRecord) {
          const run = next.runs?.find(r => r.runId === next.activeCycleRunId)
          if (run && (run.status === 'running' || run.status === 'todo')) {
            upsertTaskRun(next, { ...run, status: 'cancelled', finishedAtMs: cancelledAt })
          }
          if (next.status !== 'paused' && !next.manualHold) requestStop(next, next, task.id)
          next.cancelFence = true
          delete next.pauseFence
          next.status = 'cancelled'
          delete next.activeCycleRunId
          delete next.pendingDelivery
          delete next.activeLaunchId
          delete next.pausedLaunchId
          delete next.pausedDispatchAtMs
          delete next.dispatchRequestedAtMs
          delete next.schedule
          delete next.missedScheduleAtMs
          delete next.pendingLaunchOverride
          delete next.lastCompletedCycle
          log(next, 'cancel', note, historyAuthor, undefined, cancelledAt)
        }
        for (const child of collectSubtreePostOrder(rows, task.id)) {
          if (child.id === task.id || child.archived || ['done', 'cancelled'].includes(child.status)) continue
          const next = structuredClone(child)
          cancel(next)
          extraMutated.push({ prev: child, next })
        }
        cancel(task)
        break
      }
      case 'confirmMissedRun': {
        assertUnarchived(task)
        if (task.status !== 'todo' || task.missedScheduleAtMs === undefined) {
          throw Error('该任务无需确认补跑')
        }
        const nowMs = now()
        const scheduledAt = task.missedScheduleAtMs
        delete task.missedScheduleAtMs
        delete task.launchError
        delete task.lastCompletedCycle
        if (!startBlockers(candidate, task).length) {
          task.status = 'in_progress'
          const runId = task.activeCycleRunId ?? `missed-${scheduledAt}`
          task.activeCycleRunId = runId
          if (task.assigneeBotId) {
            task.activeLaunchId = runId
          }
          const existingRun = (task.runs ?? []).find((r) => r.runId === runId)
          upsertTaskRun(task, {
            ...(existingRun ?? { runId, scheduledAtMs: scheduledAt, triggeredAtMs: nowMs }),
            runId,
            status: 'running'
          })
        }
        log(task, 'confirm_missed_run', note, historyAuthor, undefined, nowMs)
        break
      }
      case 'comment': {
        assertUnarchived(task)
        if (!note) throw Error('备注内容不能为空')
        log(task, 'comment', note, historyAuthor, undefined, now())
        if (input.attention) task.history.at(-1)!.attention = input.attention
        break
      }
      case 'schedule': {
        assertUnarchived(task)
        if (input.at === undefined && input.recurrence === undefined) {
          throw Error('请指定有效的计划触发时间')
        }
        const nowMs = now()
        // schedule replaces the rule. edit can still move only its next occurrence.
        const nextSched = input.at !== undefined && !input.recurrence && input.minutes === undefined
          ? { at: input.at, ...(task.schedule?.paused ? { paused: true } : {}) }
          : buildSchedule(input, Boolean(task.assigneeBotId), nowMs, task.schedule)
        task.schedule = nextSched
        if (isRecurringSchedule(task.schedule)) {
          task.due = null
          if (task.assigneeBotId && (task.launchSafetyMode || task.nativeLaunchMode)) {
            syncScheduleLaunchModesFromTask(task)
          }
        }
        assertRecurringGraphConstraints(candidate, task)
        validateGraph(candidate)
        delete task.lastCompletedCycle
        log(task, 'schedule', note, historyAuthor, undefined, nowMs)
        break
      }
      case 'unschedule': {
        assertUnarchived(task)
        if (!task.schedule) return structuredClone(task)
        delete task.schedule
        delete task.missedScheduleAtMs
        delete task.lastCompletedCycle
        if (task.status === 'todo') {
          delete task.activeCycleRunId
          delete task.activeLaunchId
        }
        log(task, 'unschedule', note, historyAuthor, undefined, now())
        break
      }
      case 'pause': {
        assertUnarchived(task)
        if (!task.schedule) throw Error('该任务未设置定时或循环规则')
        task.schedule = { ...task.schedule, paused: true }
        log(task, 'pause', note, historyAuthor, undefined, now())
        break
      }
      case 'resume': {
        assertUnarchived(task)
        if (!task.schedule) throw Error('该任务未设置定时或循环规则')
        const nowMs = now()
        const { paused: _paused, ...rest } = task.schedule
        task.schedule =
          isRecurringSchedule(rest) && rest.at <= nowMs
            ? advanceRecurringToFuture(rest, Boolean(task.assigneeBotId), nowMs)
            : rest
        log(task, 'resume', note, historyAuthor, undefined, nowMs)
        break
      }
    }

    const claimed = new Set<string>()
    for (const active of [task, ...extraMutated.map(change => change.next)]) {
      if (active.archived || !['in_progress', 'paused', 'pending_review'].includes(active.status)) continue
      // Creating a child draft must not grant permission to launch another Bot.
      if (actor.kind === 'managed_session' && active.assigneeBotId &&
          (active.activeLaunchId || active.dispatchRequestedAtMs !== undefined) &&
          ['start', 'resumeTask', 'reopen', 'restore'].includes(input.action) &&
          localizeRefOnImport(active.assigneeBotId, localNodeId) !== actor.botId) {
        throw Error('不能通过任务代为启动其他 Bot')
      }
      const owner = localizeRefOnImport(taskExecutionSessionId(active), localNodeId)
      if (!owner) continue
      if (claimed.has(owner) || occupiedByOther(active, owner)) throw Error('该会话正在负责其他任务')
      claimed.add(owner)
    }
    commit([{ prev: prevSnap, next: task }, ...extraMutated])
    return project([rows.find(r => r.id === task.id)!])[0]!
  }

  function tick(tickNow = now()) {
    const mutated: { prev?: TaskRecord; next: TaskRecord }[] = []
    const candidate = rows.map((t) => structuredClone(t))

    for (const task of candidate) {
      const sched = task.schedule
      if (task.archived || task.manualHold || awaitingStop(task) || task.status === 'paused' || task.status === 'pending_review' || !sched || sched.paused || sched.at > tickNow || heldAbove(rows, task)) continue

      const hasBot = Boolean(task.assigneeBotId)
      if (hasBot) {
        const targetHost = resourceHost(task.assigneeBotId!)
        if (targetHost && targetHost !== localNodeId) {
          // Ledger peer owns its own Bot's scheduling locally — never advance, trigger, or mutate it here.
          if (isLedgerPeerFn?.(targetHost)) continue
          // Pure compute node offline — wait until online before evaluating schedule.
          if (isPeerOnlineFn && !isPeerOnlineFn(targetHost)) continue
        }
      }

      const prevTask = structuredClone(task)
      const existingRunIds = new Set((task.runs ?? []).map((r) => r.runId))

      if (isRecurringSchedule(sched)) {
        const hasOpenCycle =
          task.status === 'in_progress' ||
          Boolean(task.activeCycleRunId) ||
          task.missedScheduleAtMs !== undefined
        const rec = sched.recurrence

        if (rec?.mode === 'after_completion') {
          if (hasOpenCycle) continue
          const lagMs = tickNow - sched.at
          const policy = effectiveMissedPolicy(rec, hasBot)
          const runId = `after-${sched.at}`
          const nextAt = computeAfterCompletionAt(tickNow, rec)
          if (existingRunIds.has(runId)) {
            task.schedule = { ...sched, at: nextAt }
            task.version++
            mutated.push({ prev: prevTask, next: task })
            continue
          }
          if (
            (policy === 'skip' && lagMs > ON_TIME_WINDOW_MS) ||
            (lagMs > STALE_CUTOFF_MS && !(!hasBot && policy === 'catch_up_once'))
          ) {
            task.schedule = { ...sched, at: nextAt }
            upsertTaskRun(task, {
              runId,
              scheduledAtMs: sched.at,
              triggeredAtMs: tickNow,
              finishedAtMs: tickNow,
              status: 'skipped'
            })
            log(task, 'trigger', 'missed_skipped', 'system', undefined, tickNow)
            mutated.push({ prev: prevTask, next: task })
            continue
          }
          const needsConfirm =
            lagMs <= STALE_CUTOFF_MS &&
            hasBot &&
            ((policy === 'remind_only' && lagMs > ON_TIME_WINDOW_MS) ||
              (policy === 'catch_up_once' && lagMs > BOT_CATCH_UP_MAX_LAG_MS))
          const scheduledAt = sched.at
          task.schedule = { ...sched, at: nextAt }
          task.acceptance = resetChecklistChecks(task.acceptance)
          task.planned = rulePlannedDay(tickNow, sched)
          delete task.launchError
          delete task.lastCompletedCycle
          delete task.pendingLaunchOverride
          delete task.missedScheduleAtMs
          delete task.dispatchRequestedAtMs
          task.activeCycleRunId = runId
          if (needsConfirm) {
            task.status = 'todo'
            task.missedScheduleAtMs = scheduledAt
            delete task.activeLaunchId
            upsertTaskRun(task, {
              runId,
              scheduledAtMs: scheduledAt,
              triggeredAtMs: tickNow,
              status: 'todo'
            })
          } else if (hasBot) {
            task.status = 'in_progress'
            task.activeLaunchId = runId
            upsertTaskRun(task, {
              runId,
              scheduledAtMs: scheduledAt,
              triggeredAtMs: tickNow,
              status: 'running'
            })
          } else {
            task.status = 'todo'
            delete task.activeLaunchId
            upsertTaskRun(task, {
              runId,
              scheduledAtMs: scheduledAt,
              triggeredAtMs: tickNow,
              status: 'todo'
            })
          }
          log(task, 'trigger', '', 'system', undefined, tickNow)
          mutated.push({ prev: prevTask, next: task })
          continue
        }

        const effectiveRec: TaskRecurrence =
          rec ?? {
            mode: 'calendar',
            frequency: 'custom_minutes',
            minutes: sched.minutes!
          }
        const anchor = sched.anchor ?? sched.at
        const { occMs, slotKey, nextAtMs } = latestDueCalendarOccurrence(
          sched.at,
          tickNow,
          effectiveRec,
          anchor
        )
        // A relative slot number repeats when the interval anchor changes.
        const interval = effectiveRec.frequency === 'custom_minutes'
        const runId = interval ? `interval-${occMs}` : `slot-${slotKey}`

        // Hard guardrail 1: Forbid overlap — never start a 2nd cycle while active.
        if (hasOpenCycle) {
          if (nextAtMs > sched.at) {
            task.schedule = { ...sched, anchor, at: nextAtMs }
            task.version++
            mutated.push({ prev: prevTask, next: task })
          }
          continue
        }

        // Hard guardrail 2: Coalesce missed runs to at most 1 latest occurrence + 7-day stale cutoff.
        task.schedule = { ...sched, anchor, at: nextAtMs }
        if (existingRunIds.has(runId) || (interval && task.runs?.some(r =>
          r.runId.startsWith('slot-') && r.scheduledAtMs === occMs
        ))) {
          task.version++
          mutated.push({ prev: prevTask, next: task })
          continue
        }

        const lagMs = tickNow - occMs
        const policy = effectiveMissedPolicy(rec, hasBot)
        let shouldActivate = true
        let missedScheduleAtMs: number | undefined
        if (lagMs > STALE_CUTOFF_MS) {
          shouldActivate = !hasBot && policy === 'catch_up_once'
        } else if (policy === 'skip' && lagMs > ON_TIME_WINDOW_MS) {
          shouldActivate = false
        } else if (policy === 'remind_only' && hasBot && lagMs > ON_TIME_WINDOW_MS) {
          missedScheduleAtMs = occMs
        } else if (policy === 'catch_up_once' && hasBot && lagMs > BOT_CATCH_UP_MAX_LAG_MS) {
          missedScheduleAtMs = occMs
        }

        if (!shouldActivate) {
          upsertTaskRun(task, {
            runId,
            scheduledAtMs: occMs,
            triggeredAtMs: tickNow,
            finishedAtMs: tickNow,
            status: 'skipped'
          })
          log(task, 'trigger', 'missed_skipped', 'system', undefined, tickNow)
          mutated.push({ prev: prevTask, next: task })
          continue
        }

        task.acceptance = resetChecklistChecks(task.acceptance)
        task.planned = rulePlannedDay(tickNow, sched)
        delete task.launchError
        delete task.lastCompletedCycle
        delete task.pendingLaunchOverride
        delete task.missedScheduleAtMs
        delete task.dispatchRequestedAtMs
        task.activeCycleRunId = runId

        if (missedScheduleAtMs !== undefined) {
          task.status = 'todo'
          task.missedScheduleAtMs = missedScheduleAtMs
          delete task.activeLaunchId
          upsertTaskRun(task, {
            runId,
            scheduledAtMs: occMs,
            triggeredAtMs: tickNow,
            status: 'todo'
          })
        } else if (hasBot) {
          task.status = 'in_progress'
          task.activeLaunchId = runId
          upsertTaskRun(task, {
            runId,
            scheduledAtMs: occMs,
            triggeredAtMs: tickNow,
            status: 'running'
          })
        } else {
          task.status = 'todo'
          delete task.activeLaunchId
          upsertTaskRun(task, {
            runId,
            scheduledAtMs: occMs,
            triggeredAtMs: tickNow,
            status: 'todo'
          })
        }
        log(task, 'trigger', '', 'system', undefined, tickNow)
        mutated.push({ prev: prevTask, next: task })
      } else if (task.status === 'todo' && !startBlockers(candidate, task).length) {
        const scheduledAt = sched.at
        const lagMs = tickNow - scheduledAt
        const runId = `oneshot-${scheduledAt}`
        delete task.schedule
        delete task.launchError
        delete task.lastCompletedCycle
        delete task.pendingLaunchOverride
        delete task.dispatchRequestedAtMs
        task.activeCycleRunId = runId
        if (hasBot && lagMs > ON_TIME_WINDOW_MS) {
          task.status = 'todo'
          task.missedScheduleAtMs = scheduledAt
          delete task.activeLaunchId
          upsertTaskRun(task, {
            runId,
            scheduledAtMs: scheduledAt,
            triggeredAtMs: tickNow,
            status: 'todo'
          })
        } else if (hasBot) {
          task.status = 'in_progress'
          task.activeLaunchId = runId
          upsertTaskRun(task, {
            runId,
            scheduledAtMs: scheduledAt,
            triggeredAtMs: tickNow,
            status: 'running'
          })
        } else {
          task.status = 'in_progress'
          if (!task.planned) task.planned = rulePlannedDay(tickNow)
          delete task.activeLaunchId
          upsertTaskRun(task, {
            runId,
            scheduledAtMs: scheduledAt,
            triggeredAtMs: tickNow,
            status: 'running'
          })
        }
        log(task, 'trigger', '', 'system', undefined, tickNow)
        mutated.push({ prev: prevTask, next: task })
      }
    }
    if (mutated.length) {
      commitLocal(mutated)
    }
  }

  function canDispatch(t: TaskRecord) {
    return (
      !t.archived &&
      t.status === 'in_progress' &&
      !!t.assigneeBotId &&
      !t.inlineParent && !t.manualHold && !awaitingStop(t) && !t.launchError && !t.pendingDelivery && !heldAbove(rows, t) &&
      t.missedScheduleAtMs === undefined &&
      !startBlockers(rows, t).length &&
      (t.activeLaunchId !== undefined ||
        (!t.schedule && t.dispatchRequestedAtMs !== undefined))
    )
  }

  function readyForBot(): TaskRecord[] {
    return rows
      .filter((t) => canDispatch(t))
      .sort(
        (a, b) =>
          a.priority - b.priority ||
          (a.due ?? Infinity) - (b.due ?? Infinity) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      )
      .map((t) => structuredClone(t))
  }

  function linkSession(
    id: string | number,
    _expectedVersion: number,
    sessionId: string,
    snapshot?: TaskSessionSnapshot,
    expectedBotId?: string,
    expectedLaunchId?: string
  ): TaskRecord | undefined {
    const current = resolveTaskRef(rows, id)
    if (!current || !canDispatch(current) || occupiedByOther(current, sessionId)) {
      return undefined
    }
    if (expectedLaunchId && current.activeLaunchId !== expectedLaunchId) return undefined
    if (expectedBotId !== undefined && current.assigneeBotId !== expectedBotId) {
      return undefined
    }
    const prevSnap = structuredClone(current)
    const next = structuredClone(current)
    next.status = 'in_progress'
    const existingIds = normalizeSessionIds(current.sessionIds, current.sessionId)
    let keptIds = existingIds
    if (isRecurringSchedule(current.schedule) || current.activeCycleRunId) {
      const priorAutoSids = new Set<string>()
      for (const r of current.runs ?? []) {
        if (r.sessionId && r.runId !== current.activeCycleRunId) {
          priorAutoSids.add(r.sessionId)
        }
      }
      if (current.launchSessionId && current.launchSessionId !== sessionId && isRecurringSchedule(current.schedule)) {
        priorAutoSids.add(current.launchSessionId)
      }
      keptIds = existingIds.filter((sid) => !priorAutoSids.has(sid))
    }
    if (next.activeCycleRunId) {
      const curRun = (next.runs ?? []).find((r) => r.runId === next.activeCycleRunId)
      if (curRun) {
        upsertTaskRun(next, { ...curRun, sessionId, status: 'running' })
      } else {
        upsertTaskRun(next, {
          runId: next.activeCycleRunId,
          triggeredAtMs: now(),
          status: 'running',
          sessionId
        })
      }
    }
    const nextRefs = snapshot ? { ...(next.sessionRefs ?? {}), [sessionId]: snapshot } : next.sessionRefs
    syncSessions(next, [sessionId, ...keptIds], nextRefs)
    next.launchSessionId = sessionId
    delete next.activeLaunchId
    delete next.pendingLaunchOverride
    delete next.dispatchRequestedAtMs
    delete next.launchError
    if (next.schedule && !isRecurringSchedule(next.schedule)) {
      delete next.schedule
    }
    log(next, 'start', '', 'system', undefined, now())
    commitLocal([{ prev: prevSnap, next }], undefined, () => {
      if (resourceHost(sessionId) && repo.metaGet('remote-launch:' + next.id)) {
        repo.metaSet('remote-issued:' + next.id, sessionId)
      }
    })
    return structuredClone(rows.find((r) => r.id === next.id)!)
  }

  function completeCalendarRun(
    id: string | number,
    runId: string,
    sessionId: string
  ): TaskRecord | undefined {
    const current = resolveTaskRef(rows, id)
    if (
      !current ||
      current.archived ||
      current.status !== 'in_progress' || current.manualHold || awaitingStop(current) || heldAbove(rows, current) ||
      !isRecurringSchedule(current.schedule) ||
      current.schedule?.recurrence?.mode === 'after_completion' ||
      current.activeCycleRunId !== runId ||
      current.activeLaunchId !== undefined ||
      current.launchError ||
      current.launchSessionId !== sessionId
    ) {
      return undefined
    }
    const prevSnap = structuredClone(current)
    const next = structuredClone(current)
    const doneAt = now()
    const curRun = (next.runs ?? []).find((r) => r.runId === runId)
    upsertTaskRun(next, {
      ...(curRun ?? { runId, triggeredAtMs: doneAt }),
      runId,
      sessionId,
      status: 'done',
      finishedAtMs: doneAt
    })
    next.status = 'todo'
    next.planned = null
    delete next.activeCycleRunId
    delete next.activeLaunchId
    delete next.pendingLaunchOverride
    delete next.dispatchRequestedAtMs
    const snapshot = next.sessionRefs?.[sessionId]
    if (resourceHost(sessionId) && snapshot) {
      next.sessionRefs = { ...next.sessionRefs, [sessionId]: { ...snapshot, lastState: 'idle' } }
    }
    log(next, 'complete', '自动化周期运行已完成', 'system', undefined, doneAt)
    commitLocal([{ prev: prevSnap, next }])
    return structuredClone(rows.find((r) => r.id === next.id)!)
  }

  function materializeSet(uid: string, setName: 'tags' | 'depends' | 'sessionIds' | 'runs') {
    const els = repo.listSetElements(uid, setName)
    if (setName === 'runs') {
      const runs: TaskRunRecord[] = []
      for (const el of els) {
        if (el.addedHlc > (el.removedHlc ?? '') && el.payloadJson) {
          try {
            const raw = JSON.parse(el.payloadJson) as TaskRunRecord
            const localized: TaskRunRecord = raw.sessionId
              ? { ...raw, sessionId: localizeRefOnImport(raw.sessionId, localNodeId) ?? raw.sessionId }
              : raw
            const parsed = TaskRunRecordSchema.safeParse(localized)
            if (parsed.success) runs.push(parsed.data)
          } catch {
            // ignore malformed run payload
          }
        }
      }
      return { active: [] as string[], refs: {} as Record<string, TaskSessionSnapshot>, runs: sortRunsDesc(runs) }
    }
    const active: string[] = []
    const refs: Record<string, TaskSessionSnapshot> = {}
    for (const el of els) {
      if (el.addedHlc > (el.removedHlc ?? '')) {
        const key = setName === 'sessionIds' ? (localizeRefOnImport(el.elemKey, localNodeId) ?? el.elemKey) : el.elemKey
        if (!active.includes(key)) active.push(key)
        if (setName === 'sessionIds' && el.payloadJson) {
          try {
            refs[key] = JSON.parse(el.payloadJson) as TaskSessionSnapshot
          } catch {
            // ignore malformed snapshot
          }
        }
      }
    }
    if (setName === 'tags' || setName === 'depends') active.sort()
    return { active, refs, runs: [] as TaskRunRecord[] }
  }

  function applySyncBatch(
    peerNodeId: string,
    peerNameSnapshot: string,
    mutations: readonly TaskMutation[]
  ): TaskSyncApplyResult {
    const currentNow = now()
    let maxDriftMs = 0
    const eligible: TaskMutation[] = []
    for (const mut of mutations) {
      if (repo.hasMutation(mut.originNodeId, mut.originSeq)) continue
      const adv = advanceHlcWithRemote(lastHlc, mut.hlc, currentNow, localNodeId)
      if (!adv.ok) {
        if (adv.driftMs > maxDriftMs) maxDriftMs = adv.driftMs
        continue
      }
      lastHlc = adv.hlc
      eligible.push(mut)
    }

    if (eligible.length === 0) {
      return {
        insertedCount: 0,
        updatedCount: 0,
        cycleFixes: [],
        ...(maxDriftMs > 0 ? { clockDriftMs: maxDriftMs } : {}),
        applied: false
      }
    }

    const batchId = `batch_${currentNow}_${randomUUID().slice(0, 8)}`
    let seqInBatch = 0
    const createdInBatch = new Set<string>()
    const touchedExisting = new Set<string>()
    let cycleFixes: TaskMergeCycleFix[] = []

    let stops: string[]
    db.exec('BEGIN IMMEDIATE')
    try {
      repo.metaSet('last_hlc', lastHlc!)

      const ensureTaskShell = (uid: string, originNodeId: string) => {
        let row = repo.getRow(uid)
        if (!row) {
          createdInBatch.add(uid)
          const empty: TaskRecord = {
            id: uid,
            originNodeId,
            title: '',
            description: '',
            acceptance: '',
            priority: 2,
            tags: [],
            parent: null,
            depends: [],
            planned: null,
            due: null,
            source: '',
            assigneeBotId: null,
            sessionIds: [],
            version: 1,
            status: 'todo',
            archived: false,
            created: currentNow,
            author: 'user',
            history: []
          }
          repo.save(empty, { deletedHlc: null, restoreHlc: null })
          repo.insertUndoEntry({
            batchId,
            seqInBatch: ++seqInBatch,
            originNodeId,
            taskUid: uid,
            entryKind: 'task_created',
            fieldOrSet: '',
            prevStateJson: null,
            appliedMutationKey: null
          })
          row = repo.getRow(uid)!
        } else if (!createdInBatch.has(uid)) {
          touchedExisting.add(uid)
        }
        return row
      }

      for (const mut of eligible) {
        const mutKey = `${mut.originNodeId}:${mut.originSeq}`
        const stored = ensureTaskShell(mut.taskUid, mut.originNodeId)
        const task = structuredClone(stored.task)
        let deletedHlc = stored.deletedHlc
        let restoreHlc = stored.restoreHlc

        if (mut.opKind === 'set_scalar') {
          const field = (mut.fieldOrSet === 'heldStatus' ? 'status' : mut.fieldOrSet) as ScalarKey
          if (SCALAR_KEYS.includes(field)) {
            const prevHlc = repo.getFieldClock(mut.taskUid, field)
            if (!prevHlc || mut.hlc > prevHlc) {
              const prevValue = task[field] ?? null
              repo.insertUndoEntry({
                batchId,
                seqInBatch: ++seqInBatch,
                originNodeId: mut.originNodeId,
                taskUid: mut.taskUid,
                entryKind: 'scalar_prev',
                fieldOrSet: field,
                prevStateJson: JSON.stringify({ value: prevValue, hlc: prevHlc ?? null }),
                appliedMutationKey: mutKey
              })
              let val = JSON.parse(mut.payloadJson)
              if ((field === 'assigneeBotId' || field === 'launchSessionId') && typeof val === 'string') {
                val = localizeRefOnImport(val, localNodeId)
              }
              if (field === 'version' && typeof val === 'number') val = Math.max(task.version, val)
              if (field === 'pendingDelivery' && val?.sessionId) {
                val.sessionId = localizeRefOnImport(val.sessionId, localNodeId)
              }
              if (val === null && NULLABLE_DELETE_SCALARS.has(field)) {
                delete task[field]
              } else {
                ;(task as unknown as Record<string, unknown>)[field] = val
              }
              repo.setFieldClock(mut.taskUid, field, mut.hlc)
            }
          }
        } else if (mut.opKind === 'elem_add' || mut.opKind === 'elem_remove') {
          const setName = mut.fieldOrSet as 'tags' | 'depends' | 'sessionIds' | 'runs'
          if (setName === 'tags' || setName === 'depends' || setName === 'sessionIds' || setName === 'runs') {
            const payload = JSON.parse(mut.payloadJson) as {
              key: string
              snapshot?: TaskSessionSnapshot
              run?: TaskRunRecord
            }
            const elemKey = payload.key
            const prevEl = repo.getSetElement(mut.taskUid, setName, elemKey)
            repo.insertUndoEntry({
              batchId,
              seqInBatch: ++seqInBatch,
              originNodeId: mut.originNodeId,
              taskUid: mut.taskUid,
              entryKind: 'elem_prev',
              fieldOrSet: setName,
              elemKey,
              prevStateJson: JSON.stringify(prevEl ?? null),
              appliedMutationKey: mutKey
            })
            if (mut.opKind === 'elem_add') {
              const wins = !prevEl || mut.hlc > prevEl.addedHlc
              const nextAdded = wins ? mut.hlc : prevEl.addedHlc
              let nextPayload: string | null = prevEl?.payloadJson ?? null
              if (setName === 'runs') {
                if (wins && payload.run) {
                  const localizedRun: TaskRunRecord = payload.run.sessionId
                    ? {
                        ...payload.run,
                        sessionId: localizeRefOnImport(payload.run.sessionId, localNodeId) ?? payload.run.sessionId
                      }
                    : payload.run
                  nextPayload = JSON.stringify(localizedRun)
                }
              } else if (payload.snapshot) {
                nextPayload = JSON.stringify(payload.snapshot)
              }
              repo.upsertSetElement({
                taskUid: mut.taskUid,
                setName,
                elemKey,
                addedHlc: nextAdded,
                removedHlc: prevEl?.removedHlc ?? null,
                payloadJson: nextPayload
              })
            } else {
              const nextRemoved =
                !prevEl?.removedHlc || mut.hlc > prevEl.removedHlc ? mut.hlc : prevEl.removedHlc
              repo.upsertSetElement({
                taskUid: mut.taskUid,
                setName,
                elemKey,
                addedHlc: prevEl?.addedHlc ?? '',
                removedHlc: nextRemoved,
                payloadJson: prevEl?.payloadJson ?? null
              })
            }
            const materialized = materializeSet(mut.taskUid, setName)
            if (setName === 'tags') task.tags = materialized.active
            else if (setName === 'depends') task.depends = materialized.active
            else if (setName === 'runs') {
              if (materialized.runs.length > 0) task.runs = materialized.runs
              else delete task.runs
            } else {
              syncSessions(task, materialized.active, materialized.refs)
            }
          }
        } else if (mut.opKind === 'task_delete') {
          const prevState = { deletedHlc, restoreHlc }
          if (!deletedHlc || mut.hlc > deletedHlc) {
            deletedHlc = mut.hlc
            task.deletedHlc = deletedHlc
            repo.insertUndoEntry({
              batchId,
              seqInBatch: ++seqInBatch,
              originNodeId: mut.originNodeId,
              taskUid: mut.taskUid,
              entryKind: 'tombstone_prev',
              fieldOrSet: 'delete',
              prevStateJson: JSON.stringify(prevState),
              appliedMutationKey: mutKey
            })
          }
        } else if (mut.opKind === 'task_restore') {
          const prevState = { deletedHlc, restoreHlc }
          if (!restoreHlc || mut.hlc > restoreHlc) {
            restoreHlc = mut.hlc
            if (deletedHlc && restoreHlc > deletedHlc) delete task.deletedHlc
            repo.insertUndoEntry({
              batchId,
              seqInBatch: ++seqInBatch,
              originNodeId: mut.originNodeId,
              taskUid: mut.taskUid,
              entryKind: 'tombstone_prev',
              fieldOrSet: 'restore',
              prevStateJson: JSON.stringify(prevState),
              appliedMutationKey: mutKey
            })
          }
        } else if (mut.opKind === 'comment_add') {
          const entry = JSON.parse(mut.payloadJson) as TaskRecord['history'][number]
          if (!task.history.some((h) => h.mutationKey === mutKey)) {
            task.history.push({ ...entry, mutationKey: mutKey })
            repo.insertUndoEntry({
              batchId,
              seqInBatch: ++seqInBatch,
              originNodeId: mut.originNodeId,
              taskUid: mut.taskUid,
              entryKind: 'comment_added',
              fieldOrSet: 'history',
              prevStateJson: JSON.stringify({ key: mutKey }),
              appliedMutationKey: mutKey
            })
          }
        }

        repo.insertMutation(mut)
        repo.save(task, { deletedHlc, restoreHlc })
      }

      // A status clock alone cannot order concurrent results against an offline stop.
      // Only explicit resume/reopen writes the matching release register.
      for (const uid of new Set(eligible.map(m => m.taskUid))) {
        const row = repo.getRow(uid)
        if (!row || row.deletedHlc) continue
        const t = row.task
        if (t.cancelFence || t.pauseFence) {
          t.status = t.cancelFence ? 'cancelled' : 'paused'
          delete t.activeLaunchId
          delete t.dispatchRequestedAtMs
          delete t.pendingDelivery
          if (t.cancelFence) delete t.schedule
          repo.save(t)
        }
      }

      // Deterministic offline DAG cycle breaking on all non-deleted tasks
      const activeTasks = repo.list()
      const snapshotBeforeBreak = new Map(activeTasks.map((t) => [t.id, structuredClone(t)]))
      cycleFixes = findAndBreakCycles(
        activeTasks,
        (kind, taskUid, targetUid) => {
          if (kind === 'depends') {
            return repo.getSetElement(taskUid, 'depends', targetUid)?.addedHlc ?? ''
          }
          return repo.getFieldClock(taskUid, 'parent') ?? ''
        },
        currentNow
      )
      for (const fix of cycleFixes) {
        const updated = activeTasks.find((t) => t.id === fix.taskUid)!
        const prev = snapshotBeforeBreak.get(fix.taskUid)!
        if (fix.kind === 'depends') {
          const prevEl = repo.getSetElement(fix.taskUid, 'depends', fix.targetUid)
          repo.insertUndoEntry({
            batchId,
            seqInBatch: ++seqInBatch,
            originNodeId: peerNodeId,
            taskUid: fix.taskUid,
            entryKind: 'cycle_fix',
            fieldOrSet: 'depends',
            elemKey: fix.targetUid,
            prevStateJson: JSON.stringify({ prevTask: prev, prevElem: prevEl ?? null }),
            appliedMutationKey: null
          })
          if (prevEl) {
            repo.upsertSetElement({ ...prevEl, removedHlc: prevEl.addedHlc })
          }
        } else {
          const prevClock = repo.getFieldClock(fix.taskUid, 'parent') ?? null
          repo.insertUndoEntry({
            batchId,
            seqInBatch: ++seqInBatch,
            originNodeId: peerNodeId,
            taskUid: fix.taskUid,
            entryKind: 'cycle_fix',
            fieldOrSet: 'parent',
            elemKey: fix.targetUid,
            prevStateJson: JSON.stringify({ prevTask: prev, prevClock }),
            appliedMutationKey: null
          })
        }
        repo.save(updated)
      }

      const batch: TaskMergeBatch = {
        batchId,
        peerNodeId,
        peerNameSnapshot: peerNameSnapshot || peerNodeId.slice(0, 8),
        appliedAtMs: currentNow,
        insertedCount: createdInBatch.size,
        updatedCount: touchedExisting.size,
        cycleFixes,
        rolledBackAtMs: null
      }
      repo.insertMergeBatch(batch)

      // Update peer version vector
      const localVec = repo.computeVersionVector()
      const existingPeer = repo.getSyncPeer(peerNodeId)
      repo.saveSyncPeer({
        peerNodeId,
        enabled: existingPeer?.enabled ?? true,
        versionVector: localVec,
        updatedAtMs: currentNow
      })

      stops = progress.record(rows, repo.list())
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      lastHlc = repo.metaGet('last_hlc')
      throw error
    }

    rows = repo.list()
    originSeq = repo.maxSeqForOrigin(localNodeId)
    progress.notify(stops)
    const result: TaskSyncApplyResult = {
      batchId,
      insertedCount: createdInBatch.size,
      updatedCount: touchedExisting.size,
      cycleFixes,
      ...(maxDriftMs > 0 ? { clockDriftMs: maxDriftMs } : {}),
      applied: true
    }
    options.onSynced?.(result)
    return result
  }

  function exportSyncDelta(sinceVector: VersionVector, limit = 500) {
    const localVector = repo.computeVersionVector()
    const { mutations, hasMore } = repo.exportMutationsSince(sinceVector, limit)
    const exported = mutations.map((m) => mutatePayloadForExport(m, localNodeId))
    return { versionVector: localVector, mutations: exported, hasMore }
  }

  function resolveTargetBatches(req: TaskUnmergeRequest): {
    batches: TaskMergeBatch[]
    entries: StoredUndoEntry[]
  } {
    const allBatches = repo.listMergeBatches().filter((b) => !b.rolledBackAtMs)
    if (req.batchId) {
      const target = allBatches.find((b) => b.batchId === req.batchId)
      if (!target) return { batches: [], entries: [] }
      return { batches: [target], entries: repo.listUndoEntries([target.batchId]) }
    }
    const targetNode = req.fromNodeId!
    const directBatchIds = new Set(allBatches.filter((b) => b.peerNodeId === targetNode).map((b) => b.batchId))
    const byOrigin = repo.listUndoEntriesByOrigin(targetNode)
    const activeBatchIds = new Set(allBatches.map((b) => b.batchId))
    for (const e of byOrigin) {
      if (activeBatchIds.has(e.batchId)) directBatchIds.add(e.batchId)
    }
    const matchedIds = [...directBatchIds]
    const batches = allBatches.filter((b) => directBatchIds.has(b.batchId))
    const entries = repo.listUndoEntries(matchedIds).filter(
      (e) =>
        batches.some((b) => b.batchId === e.batchId && b.peerNodeId === targetNode) ||
        e.originNodeId === targetNode
    )
    return { batches, entries }
  }

  function previewUnmerge(req: TaskUnmergeRequest): TaskUnmergePreview {
    const { batches, entries } = resolveTargetBatches(req)
    const earliestByTask = new Map<string, number>()
    const createdTasks = new Set<string>()
    const originByTask = new Map<string, string>()
    const batchTime = new Map(batches.map((b) => [b.batchId, b.appliedAtMs]))

    for (const e of entries) {
      if (!originByTask.has(e.taskUid)) originByTask.set(e.taskUid, e.originNodeId)
      if (e.entryKind === 'task_created') createdTasks.add(e.taskUid)
      const t = batchTime.get(e.batchId) ?? Infinity
      if (t < (earliestByTask.get(e.taskUid) ?? Infinity)) earliestByTask.set(e.taskUid, t)
    }

    const purelyIntroduced: TaskUnmergePreviewItem[] = []
    const dirtyLocally: TaskUnmergePreviewItem[] = []
    const updatedExisting: TaskUnmergePreviewItem[] = []
    const activeLocalSessions = new Set<string>()

    const taskIds = [...new Set(entries.map((e) => e.taskUid))].sort()
    for (const uid of taskIds) {
      const stored = repo.getRow(uid)
      if (!stored) continue
      const t = stored.task
      const mergedAt = earliestByTask.get(uid) ?? 0
      const minHlc = `${String(mergedAt).padStart(15, '0')}:000000:`
      const isDirty = repo.hasLocalMutationForTaskAfter(localNodeId, uid, minHlc)
      const sids = normalizeSessionIds(t.sessionIds, t.sessionId)
      for (const sid of sids) {
        if (!resourceHost(sid)) activeLocalSessions.add(sid)
      }
      const item: TaskUnmergePreviewItem = {
        taskUid: uid,
        title: t.title || uid,
        originNodeId: originByTask.get(uid) ?? t.originNodeId ?? '',
        category: createdTasks.has(uid)
          ? isDirty
            ? 'dirty_locally'
            : 'purely_introduced'
          : 'updated_existing',
        sessionIds: sids
      }
      if (item.category === 'purely_introduced') purelyIntroduced.push(item)
      else if (item.category === 'dirty_locally') dirtyLocally.push(item)
      else updatedExisting.push(item)
    }

    return {
      batchIds: batches.map((b) => b.batchId),
      peerNodeIds: [...new Set([...batches.map((b) => b.peerNodeId), ...(req.fromNodeId ? [req.fromNodeId] : [])])],
      purelyIntroduced,
      dirtyLocally,
      updatedExisting,
      activeLocalSessions: [...activeLocalSessions]
    }
  }

  function unmerge(req: TaskUnmergeRequest): TaskUnmergeResult {
    const keepDirty = req.keepDirty !== false
    const preview = previewUnmerge(req)
    const { batches, entries } = resolveTargetBatches(req)
    const dirtySet = new Set(preview.dirtyLocally.map((i) => i.taskUid))
    const createdSet = new Set([
      ...preview.purelyIntroduced.map((i) => i.taskUid),
      ...preview.dirtyLocally.map((i) => i.taskUid)
    ])
    const purgedSet = new Set<string>()
    const restoredSet = new Set<string>()
    const keptDirtySet = new Set<string>()
    const stoppedSessions: string[] = []
    const nowMs = now()

    db.exec('BEGIN IMMEDIATE')
    try {
      // Strictly local Before-Image reverse replay & physical Purge.
      // NEVER creates or broadcasts any task_delete tombstone mutation!
      for (const entry of entries) {
        const uid = entry.taskUid
        if (keepDirty && dirtySet.has(uid)) {
          keptDirtySet.add(uid)
          continue
        }
        if (entry.appliedMutationKey) {
          const [orig, seqStr] = entry.appliedMutationKey.split(':')
          if (orig && seqStr) repo.deleteMutation(orig, Number(seqStr))
        }
        if (entry.entryKind === 'task_created') {
          repo.purgeTaskPhysically(uid)
          repo.deleteMutationsForTaskAndOrigin(uid, keepDirty ? [entry.originNodeId] : undefined)
          restoredSet.delete(uid)
          purgedSet.add(uid)
          continue
        }
        if (createdSet.has(uid)) {
          continue
        }
        const stored = repo.getRow(uid)
        if (!stored) continue
        const task = structuredClone(stored.task)
        let deletedHlc = stored.deletedHlc
        let restoreHlc = stored.restoreHlc

        if (entry.entryKind === 'scalar_prev' && entry.prevStateJson) {
          const prev = JSON.parse(entry.prevStateJson) as { value: unknown; hlc: string | null }
          const field = entry.fieldOrSet as ScalarKey
          if (prev.value === null && NULLABLE_DELETE_SCALARS.has(field)) {
            delete task[field]
          } else {
            ;(task as unknown as Record<string, unknown>)[field] = prev.value
          }
          if (prev.hlc) repo.setFieldClock(uid, field, prev.hlc)
          else repo.deleteFieldClock(uid, field)
          restoredSet.add(uid)
        } else if (entry.entryKind === 'elem_prev' && entry.elemKey) {
          const setName = entry.fieldOrSet as 'tags' | 'depends' | 'sessionIds' | 'runs'
          const prevEl = entry.prevStateJson
            ? (JSON.parse(entry.prevStateJson) as StoredSetElement | null)
            : null
          if (prevEl) repo.upsertSetElement(prevEl)
          else repo.deleteSetElement(uid, setName, entry.elemKey)
          const mat = materializeSet(uid, setName)
          if (setName === 'tags') task.tags = mat.active
          else if (setName === 'depends') task.depends = mat.active
          else if (setName === 'runs') {
            if (mat.runs.length > 0) task.runs = mat.runs
            else delete task.runs
          } else syncSessions(task, mat.active, mat.refs)
          restoredSet.add(uid)
        } else if (entry.entryKind === 'tombstone_prev' && entry.prevStateJson) {
          const prev = JSON.parse(entry.prevStateJson) as {
            deletedHlc: string | null
            restoreHlc: string | null
          }
          deletedHlc = prev.deletedHlc
          restoreHlc = prev.restoreHlc
          if (deletedHlc && !(restoreHlc && restoreHlc > deletedHlc)) task.deletedHlc = deletedHlc
          else delete task.deletedHlc
          restoredSet.add(uid)
        } else if (entry.entryKind === 'comment_added' && entry.prevStateJson) {
          const prev = JSON.parse(entry.prevStateJson) as { key: string }
          task.history = task.history.filter((h) => h.mutationKey !== prev.key)
          restoredSet.add(uid)
        } else if (entry.entryKind === 'cycle_fix' && entry.prevStateJson) {
          const prev = JSON.parse(entry.prevStateJson) as {
            prevTask: TaskRecord
            prevElem?: StoredSetElement | null
            prevClock?: string | null
          }
          if (entry.fieldOrSet === 'depends' && entry.elemKey) {
            if (prev.prevElem) repo.upsertSetElement(prev.prevElem)
          } else if (entry.fieldOrSet === 'parent') {
            if (prev.prevClock) repo.setFieldClock(uid, 'parent', prev.prevClock)
            else repo.deleteFieldClock(uid, 'parent')
          }
          task.parent = prev.prevTask.parent
          task.depends = prev.prevTask.depends
          task.history = task.history.filter((h) => h.action !== 'cycle_fix')
          restoredSet.add(uid)
        }
        repo.save(task, { deletedHlc, restoreHlc })
      }

      for (const b of batches) {
        repo.markBatchRolledBack(b.batchId, nowMs)
      }
      for (const pid of preview.peerNodeIds) {
        repo.saveSyncPeer({
          peerNodeId: pid,
          enabled: false,
          versionVector: {},
          updatedAtMs: nowMs
        })
      }

      progress.forget([...purgedSet, ...restoredSet])
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }

    rows = repo.list()
    return {
      purgedTasks: purgedSet.size,
      restoredTasks: restoredSet.size,
      keptDirtyTasks: keptDirtySet.size,
      disabledPeers: preview.peerNodeIds,
      stoppedSessions
    }
  }

  return {
    approvals: createTaskApprovals(db, now, () => localNodeId, (session, input) => {
      const target = input.action === 'create' ? undefined :
        requireTask(rows, input.id)
      if (target) {
        if (!managedTaskScope(rows, session, localNodeId).includes(target)) throw Error('任务不属于当前会话负责范围')
        assertUnarchived(target)
        checkVersion(target, input.version)
      }
      if (input.recurrence || input.at !== undefined || input.minutes !== undefined) {
        const bot = input.fields?.assigneeBotId === undefined ? target?.assigneeBotId : input.fields.assigneeBotId
        buildSchedule(input, Boolean(bot), now(), target?.schedule)
      }
      return target
    }, (item, finish) => {
      applyCommand({ ...item.command, id: item.taskId, version: item.version },
        { kind: 'user', localOnly: true }, { session: item.sessionId, finish })
    }),
    setPeerChecks(checks: {
      readonly isLedgerPeer?: (hostId: string) => boolean
      readonly isPeerOnline?: (hostId: string) => boolean
    }) {
      isLedgerPeerFn = checks.isLedgerPeer
      isPeerOnlineFn = checks.isPeerOnline
    },
    getNodeId: () => localNodeId,
    setNodeId(nextNodeId: string) {
      const clean = nextNodeId.trim()
      if (!clean || clean === localNodeId) return
      localNodeId = clean
      repo.metaSet('node_id', clean)
      originSeq = repo.maxSeqForOrigin(localNodeId)
    },
    list: () => project(rows),
    pendingStops: () => rows.filter(awaitingStop).map(t => structuredClone(t)),
    trackStops(enabled: boolean) { stopTracking = enabled },
    acknowledgeStop(id: string, token: string) {
      const prev = rows.find(t => t.id === id)
      if (!prev || prev.stopRequest?.id !== token || !awaitingStop(prev)) return
      const request = prev.stopRequest
      if ((request.delegate ?? request.host) !== localNodeId) return
      const next = structuredClone(prev)
      next.stopAck = token
      next.version++
      if (request.delegate && request.session && repo.metaGet('remote-launch:' + id)) {
        // The stop reply proved the reservation existed. Keep that conversation as evidence.
        next.launchSessionId = request.session
        syncSessions(next, [...(next.sessionIds ?? []), request.session])
        delete next.activeLaunchId
        delete next.dispatchRequestedAtMs
        delete next.pausedLaunchId
        delete next.pausedDispatchAtMs
      }
      commitLocal([{ prev, next }], undefined, () => {
        if (request.delegate && request.session) {
          repo.metaSet('remote-issued:' + id, request.session)
          db.prepare('DELETE FROM task_meta WHERE key = ?').run('remote-launch:' + id)
        }
      })
    },
    upgradeLegacyStarts,
    interruptSession(session: string) {
      const changes = rows.filter(t => !t.archived && !t.manualHold && t.status === 'in_progress' &&
        localizeRefOnImport(taskExecutionSessionId(t), localNodeId) === session).map(prev => {
        const next = structuredClone(prev)
        next.manualHold = true
        log(next, 'comment', '用户中断了执行，等待人工核实', 'user', undefined, now())
        return { prev, next }
      })
      if (changes.length) commitLocal(changes)
    },
    command,
    progress,
    heldAbove: (task: TaskRecord) => heldAbove(rows, task),
    tick,
    readyForBot,
    // Local dispatch journal. Never replicate a source node's transport state.
    issuedLaunch(t: TaskRecord) {
      const clock = repo.getFieldClock(t.id, t.activeLaunchId ? 'activeLaunchId' : 'dispatchRequestedAtMs')
      return clock ? clock.endsWith(':' + localNodeId) : t.originNodeId === localNodeId
    },
    remoteLaunchPending(id: string, launchId: string, botId: string, sessionId: string) {
      return repo.metaGet('remote-launch:' + id) === JSON.stringify([launchId, botId, sessionId])
    },
    reserveRemoteLaunch(id: string, launchId: string, botId: string, sessionId: string) {
      repo.metaSet('remote-launch:' + id, JSON.stringify([launchId, botId, sessionId]))
    },
    clearRemoteLaunch(id: string) {
      db.prepare('DELETE FROM task_meta WHERE key = ?').run('remote-launch:' + id)
    },
    linkSession,
    completeCalendarRun,
    launchFailed(id: string | number, sessionId: string, message: string, expectedLaunchId?: string) {
      const current = resolveTaskRef(rows, id)
      if (expectedLaunchId && current?.activeLaunchId !== expectedLaunchId) return
      if (!current || current.archived || current.status !== 'in_progress') return
      // A late kickoff failure must never revoke a transfer or a newer launch.
      if (current.pendingDelivery || current.manualHold || awaitingStop(current) || heldAbove(rows, current)) return
      if (!expectedLaunchId) {
        if (current.activeLaunchId) {
          if (current.activeLaunchId.startsWith('retry-') || current.sessionIds?.includes(sessionId)) return
        } else {
          if (current.launchSessionId !== sessionId) return
          const transition = current.history.findLast(h => ['start', 'resumeTask', 'returnReview', 'reopen', 'restore'].includes(h.action))
          if (transition && (transition.action !== 'start' || transition.author !== 'system')) return
        }
      }
      const prev = structuredClone(current)
      const next = structuredClone(current)
      const nowMs = now()
      next.status = 'todo'
      next.launchError = message
      next.launchSessionId = sessionId
      delete next.activeLaunchId
      // A failed dispatch did not consume a legacy one-shot setting. linkSession clears it on success.
      delete next.dispatchRequestedAtMs
      if (next.activeCycleRunId) {
        const curRun = (next.runs ?? []).find((r) => r.runId === next.activeCycleRunId)
        if (curRun) {
          upsertTaskRun(next, {
            ...curRun,
            status: 'failed',
            finishedAtMs: nowMs,
            error: message,
            ...(sessionId ? { sessionId } : {})
          })
        }
        delete next.activeCycleRunId
      }
      log(next, 'comment', message, 'system', undefined, nowMs)
      commitLocal([{ prev, next }])
    },
    getVersionVector: () => repo.computeVersionVector(),
    syncTrustedByDefault: repo.metaGet('sync_default') === 'trusted',
    exportSyncDelta,
    applySyncBatch,
    setSyncPeerEnabled(peerNodeId: string, enabled: boolean) {
      const prev = repo.getSyncPeer(peerNodeId)
      repo.saveSyncPeer({
        peerNodeId,
        enabled,
        versionVector: enabled ? (prev?.versionVector ?? {}) : {},
        updatedAtMs: now()
      })
    },
    listSyncPeers: () => repo.listSyncPeers(),
    listMergeBatches: () => repo.listMergeBatches(),
    previewUnmerge,
    unmerge,
    compactTombstonesAndReflog: (retentionDays = 90) =>
      repo.compactTombstonesAndReflog(retentionDays * 86_400_000, now()),
    handoff() {},
    close() {
      db.close()
    }
  }
}
