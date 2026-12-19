import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  advanceHlcWithRemote,
  hostKey,
  nextHlc,
  resourceHost,
  TaskFieldsSchema,
  taskIdPrefix,
  type TaskCommand,
  type TaskMergeBatch,
  type TaskMergeCycleFix,
  type TaskMutation,
  type TaskRecord,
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
  findAndBreakCycles,
  log,
  requireTask,
  resolveTaskRef,
  validateGraph
} from './domain.js'
import {
  createTaskRepository,
  normalizeSessionIds,
  type StoredSetElement,
  type StoredUndoEntry
} from './record.js'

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
}

function localDay(date = new Date()) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}

const SCALAR_KEYS = [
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
  'schedule',
  'created',
  'author',
  'version'
] as const

type ScalarKey = (typeof SCALAR_KEYS)[number]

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
  if (m.opKind === 'set_scalar' && m.fieldOrSet === 'assigneeBotId') {
    const val = JSON.parse(m.payloadJson) as string | null
    if (val) {
      return { ...m, payloadJson: JSON.stringify(qualifyRefForExport(val, originNodeId)) }
    }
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
  return m
}

export function createTaskService(
  dbPath: string,
  repositoryFactoryOrOptions?: typeof createTaskRepository | TaskServiceOptions,
  maybeOptions?: TaskServiceOptions
) {
  const repositoryFactory =
    typeof repositoryFactoryOrOptions === 'function' ? repositoryFactoryOrOptions : createTaskRepository
  const options: TaskServiceOptions =
    typeof repositoryFactoryOrOptions === 'object' && repositoryFactoryOrOptions !== null
      ? repositoryFactoryOrOptions
      : (maybeOptions ?? {})

  const now = options.now ?? (() => Date.now())
  const db = new DatabaseSync(dbPath)
  const repo = repositoryFactory(db, options.nodeId)
  let localNodeId = options.nodeId?.trim() || repo.getOrCreateLocalNodeId()
  if (options.nodeId?.trim()) repo.metaSet('node_id', localNodeId)
  let uidCounter = 0
  let uidSeq = 0

  let rows = repo.list()
  let lastHlc: string | undefined = repo.metaGet('last_hlc')
  let originSeq = repo.maxSeqForOrigin(localNodeId)

  function mintUid(): string {
    const prefix = taskIdPrefix(localNodeId)
    uidCounter = (uidCounter + 1) & 0xfffff
    const ts = now().toString(36)
    const seqPart = (++uidSeq).toString(36)
    const ctr = uidCounter.toString(36)
    return `${prefix}-${ts}${seqPart}${ctr}`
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
    }
    const prevLen = prev.history.length
    for (let i = prevLen; i < next.history.length; i++) {
      const entry = next.history[i]!
      if (entry.action === 'comment' || entry.action === 'create' || entry.action === 'complete' ||
          entry.action === 'reopen' || entry.action === 'cancel' || entry.action === 'archive' ||
          entry.action === 'restore' || entry.action === 'trigger' || entry.action === 'link' ||
          entry.action === 'unlink' || entry.action === 'start' || entry.action === 'take' ||
          entry.action === 'backlog' || entry.action === 'schedule' || entry.action === 'unschedule' ||
          entry.action === 'pause' || entry.action === 'resume') {
        const hlc = nextLocalHlc()
        const mut = recordMutation(next.id, 'comment_add', 'history', entry, hlc)
        entry.mutationKey = `${mut.originNodeId}:${mut.originSeq}`
      }
    }
  }

  function commitLocal(
    mutated: readonly { prev?: TaskRecord; next: TaskRecord }[],
    deleted?: TaskRecord
  ) {
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of mutated) {
        recordTaskDiff(item.prev, item.next)
        repo.save(item.next)
      }
      if (deleted) {
        const hlc = nextLocalHlc()
        recordMutation(deleted.id, 'task_delete', '', { deletedHlc: hlc }, hlc)
        const existingRow = repo.getRow(deleted.id)
        const tombstoned = { ...deleted, deletedHlc: hlc }
        repo.save(tombstoned, { deletedHlc: hlc, restoreHlc: existingRow?.restoreHlc ?? null })
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      rows = repo.list()
      lastHlc = repo.metaGet('last_hlc')
      originSeq = repo.maxSeqForOrigin(localNodeId)
      throw error
    }
    rows = repo.list()
    options.onLocalMutation?.()
  }

  function assertUnarchived(task: TaskRecord) {
    if (task.archived) throw Error('已归档任务不可直接修改，请先恢复')
  }

  function assertNotRecurringRule(task: TaskRecord) {
    if (task.schedule?.minutes) throw Error('循环规则本身仅支持编辑、暂停、恢复或归档')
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
    if (snapshotMap) {
      const kept: Record<string, TaskSessionSnapshot> = {}
      for (const sid of next) {
        if (snapshotMap[sid]) kept[sid] = snapshotMap[sid]!
      }
      if (Object.keys(kept).length) task.sessionRefs = kept
      else delete task.sessionRefs
    } else if (task.sessionRefs) {
      const kept: Record<string, TaskSessionSnapshot> = {}
      for (const sid of next) {
        if (task.sessionRefs[sid]) kept[sid] = task.sessionRefs[sid]!
      }
      if (Object.keys(kept).length) task.sessionRefs = kept
      else delete task.sessionRefs
    }
  }

  function resolveFieldRefs(fields: Partial<TaskCommand['fields']> | undefined) {
    if (!fields) return undefined
    const next: Record<string, unknown> = { ...fields }
    if (fields.parent !== undefined && fields.parent !== null) {
      const resolved = resolveTaskRef(rows, fields.parent)
      if (!resolved) throw Error('父任务不存在')
      next.parent = resolved.id
    }
    if (fields.depends !== undefined) {
      next.depends = fields.depends.map((dep) => {
        const resolved = resolveTaskRef(rows, dep)
        if (!resolved) throw Error('依赖任务不存在')
        return resolved.id
      })
    }
    return next as Partial<NonNullable<TaskCommand['fields']>>
  }

  function command(input: TaskCommand): TaskRecord {
    const note = input.note?.trim() ?? ''
    if (input.action === 'create') {
      if (!input.fields?.title?.trim()) throw Error('请填写任务标题')
      const resolvedFields = resolveFieldRefs(input.fields)!
      const candidate = [...rows]
      const created = add(candidate, mintUid(), resolvedFields, 'user', {
        nowMs: now(),
        originNodeId: localNodeId
      })
      if (input.at !== undefined) {
        if (!Number.isFinite(input.at) || input.at <= 0) throw Error('定时时间无效')
        if (input.minutes !== undefined && (created.parent || created.depends.length)) {
          throw Error('循环规则不能包含父任务或前置依赖')
        }
        created.schedule = {
          at: input.at,
          ...(input.minutes ? { anchor: input.at, minutes: input.minutes } : {})
        }
        log(created, 'schedule', note, 'user', undefined, now())
      }
      validateGraph(candidate)
      if (
        (created.sessionIds?.length ?? 0) > 0 &&
        !created.schedule?.minutes &&
        !blockers(candidate, created).length
      ) {
        created.status = 'in_progress'
      }
      commitLocal([{ next: created }])
      return structuredClone(rows.find((r) => r.id === created.id)!)
    }

    const current = requireTask(rows, input.id)
    checkVersion(current, input.version)

    if (input.action === 'delete') {
      if (!current.archived) throw Error('请先归档任务，再执行永久删除')
      if (rows.some((t) => t.id !== current.id && (t.parent === current.id || t.depends.includes(current.id)))) {
        throw Error('请先解除指向该任务的子任务或前置依赖引用')
      }
      commitLocal([], current)
      return structuredClone(current)
    }

    const prevSnap = structuredClone(current)
    const candidate = rows.map((t) => (t.id === current.id ? structuredClone(t) : t))
    const task = candidate.find((t) => t.id === current.id)!

    switch (input.action) {
      case 'archive': {
        if (task.archived) return structuredClone(task)
        task.archived = true
        log(task, 'archive', note, 'user', undefined, now())
        break
      }
      case 'restore': {
        if (!task.archived) return structuredClone(task)
        task.archived = false
        log(task, 'restore', note, 'user', undefined, now())
        break
      }
      case 'edit': {
        assertUnarchived(task)
        if (input.fields) {
          const resolvedFields = resolveFieldRefs(input.fields)!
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
          if ((task.schedule?.minutes || input.minutes) && (merged.parent || merged.depends.length)) {
            throw Error('循环规则不能包含父任务或前置依赖')
          }
          const existingSessions = normalizeSessionIds(task.sessionIds, task.sessionId)
          if (existingSessions.length > 0 && (merged.assigneeBotId ?? null) !== (task.assigneeBotId ?? null)) {
            throw Error('已关联会话，无法直接改派')
          }
          const mergedRefs =
            resolvedFields.sessionRefs !== undefined
              ? { ...(task.sessionRefs ?? {}), ...resolvedFields.sessionRefs }
              : task.sessionRefs
          Object.assign(task, merged)
          syncSessions(
            task,
            resolvedFields.sessionIds !== undefined ? (merged.sessionIds ?? []) : existingSessions,
            mergedRefs
          )
        }
        if (input.at !== undefined || input.minutes !== undefined) {
          const at = input.at ?? task.schedule?.at
          if (!at || !Number.isFinite(at)) throw Error('定时时间无效')
          const minutes = input.minutes ?? task.schedule?.minutes
          const anchor = minutes ? (input.at ?? task.schedule?.anchor ?? at) : undefined
          task.schedule = {
            at,
            ...(minutes ? { anchor, minutes } : {}),
            ...(task.schedule?.paused ? { paused: true } : {})
          }
        }
        validateGraph(candidate)
        log(task, 'edit', note, 'user', undefined, now())
        break
      }
      case 'start':
      case 'take': {
        assertUnarchived(task)
        assertNotRecurringRule(task)
        if (task.status !== 'todo') throw Error('只有待开始事项可以开始推进')
        if (blockers(candidate, task).length) throw Error('请先完成子任务或前置依赖任务')
        task.status = 'in_progress'
        delete task.launchError
        log(task, input.action, note, 'user', undefined, now())
        break
      }
      case 'backlog':
      case 'reopen': {
        assertUnarchived(task)
        assertNotRecurringRule(task)
        if (task.status === 'todo' && !task.launchError) throw Error('任务已处于待开始状态')
        const hadLaunchError = Boolean(task.launchError)
        delete task.launchError
        const currentIds = normalizeSessionIds(task.sessionIds, task.sessionId)
        if (input.action === 'backlog') {
          syncSessions(task, [])
          task.status = 'todo'
        } else if (hadLaunchError) {
          syncSessions(task, currentIds.slice(1))
          task.status = 'todo'
        } else {
          syncSessions(task, currentIds)
          task.status = currentIds.length > 0 && !blockers(candidate, task).length ? 'in_progress' : 'todo'
        }
        log(task, input.action, note, 'user', undefined, now())
        break
      }
      case 'link': {
        assertUnarchived(task)
        assertNotRecurringRule(task)
        const sid = input.sessionId?.trim()
        if (!sid) throw Error('请指定要关联的会话')
        const currentIds = normalizeSessionIds(task.sessionIds, task.sessionId)
        if (currentIds.includes(sid)) {
          if (input.sessionSnapshot) {
            const nextRefs = { ...(task.sessionRefs ?? {}), [sid]: input.sessionSnapshot }
            task.sessionRefs = nextRefs
            commitLocal([{ prev: prevSnap, next: task }])
            return structuredClone(rows.find((r) => r.id === task.id)!)
          }
          return structuredClone(task)
        }
        if (currentIds.length >= 32) throw Error('单条任务最多关联 32 条会话')
        const nextRefs = input.sessionSnapshot
          ? { ...(task.sessionRefs ?? {}), [sid]: input.sessionSnapshot }
          : task.sessionRefs
        syncSessions(task, [...currentIds, sid], nextRefs)
        if (task.status === 'todo' && !task.launchError && !blockers(candidate, task).length) {
          task.status = 'in_progress'
        }
        log(task, 'link', sid, 'user', undefined, now())
        break
      }
      case 'unlink': {
        assertUnarchived(task)
        assertNotRecurringRule(task)
        const sid = input.sessionId?.trim()
        if (!sid) throw Error('请指定要解绑的会话')
        const currentIds = normalizeSessionIds(task.sessionIds, task.sessionId)
        if (!currentIds.includes(sid)) return structuredClone(task)
        const nextIds = currentIds.filter((item) => item !== sid)
        if (task.launchError && (currentIds[0] === sid || nextIds.length === 0)) {
          delete task.launchError
        }
        syncSessions(task, nextIds)
        log(task, 'unlink', sid, 'user', undefined, now())
        break
      }
      case 'complete': {
        assertUnarchived(task)
        assertNotRecurringRule(task)
        if (task.status === 'done') return structuredClone(task)
        if (task.status === 'cancelled') throw Error('已取消任务请先重新打开')
        if (blockers(candidate, task).length) throw Error('请先完成未结束的子任务或前置依赖')
        task.status = 'done'
        delete task.schedule
        log(task, 'complete', note, 'user', undefined, now())
        break
      }
      case 'cancel': {
        assertUnarchived(task)
        assertNotRecurringRule(task)
        if (task.status === 'done' || task.status === 'cancelled') {
          throw Error('已结束任务无需取消')
        }
        task.status = 'cancelled'
        delete task.schedule
        log(task, 'cancel', note, 'user', undefined, now())
        break
      }
      case 'comment': {
        assertUnarchived(task)
        if (!note) throw Error('备注内容不能为空')
        log(task, 'comment', note, 'user', undefined, now())
        break
      }
      case 'schedule': {
        assertUnarchived(task)
        if (!input.at || !Number.isFinite(input.at)) throw Error('请指定有效的计划触发时间')
        if (input.minutes !== undefined && (task.parent || task.depends.length)) {
          throw Error('循环规则不能包含父任务或前置依赖')
        }
        task.schedule = {
          at: input.at,
          ...(input.minutes ? { anchor: input.at, minutes: input.minutes } : {})
        }
        log(task, 'schedule', note, 'user', undefined, now())
        break
      }
      case 'unschedule': {
        assertUnarchived(task)
        if (!task.schedule) return structuredClone(task)
        delete task.schedule
        log(task, 'unschedule', note, 'user', undefined, now())
        break
      }
      case 'pause': {
        assertUnarchived(task)
        if (!task.schedule) throw Error('该任务未设置定时或循环规则')
        task.schedule = { ...task.schedule, paused: true }
        log(task, 'pause', note, 'user', undefined, now())
        break
      }
      case 'resume': {
        assertUnarchived(task)
        if (!task.schedule) throw Error('该任务未设置定时或循环规则')
        const { paused: _paused, ...rest } = task.schedule
        task.schedule = rest
        log(task, 'resume', note, 'user', undefined, now())
        break
      }
    }

    commitLocal([{ prev: prevSnap, next: task }])
    return structuredClone(rows.find((r) => r.id === task.id)!)
  }

  function tick(tickNow = now()) {
    const mutated: { prev?: TaskRecord; next: TaskRecord }[] = []
    const allWithDeleted = repo.listAllRows()
    const existingUids = new Set(allWithDeleted.map((r) => r.uid))
    const candidate = rows.map((t) => structuredClone(t))
    const today = localDay(new Date(tickNow))

    for (const rule of [...candidate]) {
      const sched = rule.schedule
      if (rule.archived || !sched || sched.paused || sched.at > tickNow) continue
      const prevRule = structuredClone(rule)
      if (sched.minutes) {
        const step = sched.minutes * 60_000
        const anchor = sched.anchor ?? sched.at
        const slotIndex = Math.floor((tickNow - anchor) / step)
        const nextAt = anchor + (slotIndex + 1) * step
        const deterministicUid = `rec-${rule.id}-${slotIndex}`
        rule.schedule = { ...sched, anchor, at: nextAt }
        log(rule, 'trigger', '', 'system', undefined, tickNow)
        mutated.push({ prev: prevRule, next: rule })
        if (!existingUids.has(deterministicUid)) {
          existingUids.add(deterministicUid)
          const spawned = add(
            candidate,
            deterministicUid,
            {
              title: rule.title,
              description: rule.description,
              acceptance: rule.acceptance,
              priority: rule.priority,
              tags: rule.tags,
              planned: today,
              source: rule.source,
              assigneeBotId: rule.assigneeBotId ?? null
            },
            `schedule ${rule.id}`,
            { nowMs: tickNow, originNodeId: localNodeId }
          )
          mutated.push({ next: spawned })
        }
      } else if (rule.status === 'todo' && !blockers(candidate, rule).length) {
        delete rule.schedule
        if (!rule.assigneeBotId) rule.status = 'in_progress'
        log(rule, 'trigger', '', 'system', undefined, tickNow)
        mutated.push({ prev: prevRule, next: rule })
      }
    }
    if (mutated.length) {
      commitLocal(mutated)
    }
  }

  function canDispatch(t: TaskRecord, today: string) {
    const linked = normalizeSessionIds(t.sessionIds, t.sessionId)
    return (
      !t.archived &&
      t.status === 'todo' &&
      !!t.assigneeBotId &&
      linked.length === 0 &&
      !t.launchError &&
      !t.schedule &&
      (!t.planned || t.planned <= today) &&
      !blockers(rows, t).length
    )
  }

  function readyForBot(atMs = now()): TaskRecord[] {
    const today = localDay(new Date(atMs))
    return rows
      .filter((t) => canDispatch(t, today))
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
    expectedVersion: number,
    sessionId: string,
    snapshot?: TaskSessionSnapshot
  ): TaskRecord | undefined {
    const current = resolveTaskRef(rows, id)
    if (!current || current.version !== expectedVersion || !canDispatch(current, localDay(new Date(now())))) {
      return undefined
    }
    const prevSnap = structuredClone(current)
    const next = structuredClone(current)
    next.status = 'in_progress'
    const nextRefs = snapshot ? { ...(next.sessionRefs ?? {}), [sessionId]: snapshot } : next.sessionRefs
    syncSessions(next, [sessionId], nextRefs)
    delete next.schedule
    log(next, 'start', '', 'system', undefined, now())
    commitLocal([{ prev: prevSnap, next }])
    return structuredClone(rows.find((r) => r.id === next.id)!)
  }

  function materializeSet(uid: string, setName: 'tags' | 'depends' | 'sessionIds') {
    const els = repo.listSetElements(uid, setName)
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
    return { active, refs }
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
          const field = mut.fieldOrSet as ScalarKey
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
              if (field === 'assigneeBotId' && typeof val === 'string') {
                val = localizeRefOnImport(val, localNodeId)
              }
              if (val === null && (field === 'launchError' || field === 'schedule')) {
                delete task[field]
              } else {
                ;(task as unknown as Record<string, unknown>)[field] = val
              }
              repo.setFieldClock(mut.taskUid, field, mut.hlc)
            }
          }
        } else if (mut.opKind === 'elem_add' || mut.opKind === 'elem_remove') {
          const setName = mut.fieldOrSet as 'tags' | 'depends' | 'sessionIds'
          if (setName === 'tags' || setName === 'depends' || setName === 'sessionIds') {
            const payload = JSON.parse(mut.payloadJson) as { key: string; snapshot?: TaskSessionSnapshot }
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
              const nextAdded = !prevEl || mut.hlc > prevEl.addedHlc ? mut.hlc : prevEl.addedHlc
              const nextSnap = payload.snapshot ? JSON.stringify(payload.snapshot) : (prevEl?.payloadJson ?? null)
              repo.upsertSetElement({
                taskUid: mut.taskUid,
                setName,
                elemKey,
                addedHlc: nextAdded,
                removedHlc: prevEl?.removedHlc ?? null,
                payloadJson: nextSnap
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
            else {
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

      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      lastHlc = repo.metaGet('last_hlc')
      throw error
    }

    rows = repo.list()
    originSeq = repo.maxSeqForOrigin(localNodeId)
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
          if (prev.value === null && (field === 'launchError' || field === 'schedule')) {
            delete task[field]
          } else {
            ;(task as unknown as Record<string, unknown>)[field] = prev.value
          }
          if (prev.hlc) repo.setFieldClock(uid, field, prev.hlc)
          else repo.deleteFieldClock(uid, field)
          restoredSet.add(uid)
        } else if (entry.entryKind === 'elem_prev' && entry.elemKey) {
          const setName = entry.fieldOrSet as 'tags' | 'depends' | 'sessionIds'
          const prevEl = entry.prevStateJson
            ? (JSON.parse(entry.prevStateJson) as StoredSetElement | null)
            : null
          if (prevEl) repo.upsertSetElement(prevEl)
          else repo.deleteSetElement(uid, setName, entry.elemKey)
          const mat = materializeSet(uid, setName)
          if (setName === 'tags') task.tags = mat.active
          else if (setName === 'depends') task.depends = mat.active
          else syncSessions(task, mat.active, mat.refs)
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
    getNodeId: () => localNodeId,
    setNodeId(nextNodeId: string) {
      const clean = nextNodeId.trim()
      if (!clean || clean === localNodeId) return
      localNodeId = clean
      repo.metaSet('node_id', clean)
      originSeq = repo.maxSeqForOrigin(localNodeId)
    },
    list: () => rows.map((t) => structuredClone(t)),
    command,
    tick,
    readyForBot,
    linkSession,
    launchFailed(id: string | number, sessionId: string, message: string) {
      const current = resolveTaskRef(rows, id)
      if (!current || current.sessionId !== sessionId || current.status !== 'in_progress') return
      const prev = structuredClone(current)
      const next = structuredClone(current)
      next.status = 'todo'
      next.launchError = message
      log(next, 'comment', message, 'system', undefined, now())
      commitLocal([{ prev, next }])
    },
    getVersionVector: () => repo.computeVersionVector(),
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
