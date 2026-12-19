import { DatabaseSync } from 'node:sqlite'
import { TaskFieldsSchema, type TaskCommand, type TaskRecord } from '@harbor/contracts'
import { add, blockers, log, requireTask, validateGraph } from './domain.js'
import { createTaskRepository, normalizeSessionIds } from './record.js'

function localDay(date = new Date()) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}

export function createTaskService(
  dbPath: string,
  repositoryFactory: typeof createTaskRepository = createTaskRepository
) {
  const db = new DatabaseSync(dbPath)
  const repo = repositoryFactory(db)
  let rows = repo.list()
  let seq = Math.max(repo.sequence, ...rows.map((t) => t.id), 0)

  function commit(mutated: readonly TaskRecord[], removed?: number) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (removed !== undefined) repo.remove(removed)
      for (const item of mutated) repo.save(item)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      rows = repo.list()
      throw error
    }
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

  function syncSessions(task: TaskRecord, ids: readonly string[]) {
    const next = normalizeSessionIds(ids)
    task.sessionIds = next
    if (next[0]) task.sessionId = next[0]
    else delete task.sessionId
  }

  function command(input: TaskCommand): TaskRecord {
    const note = input.note?.trim() ?? ''
    if (input.action === 'create') {
      if (!input.fields?.title?.trim()) throw Error('请填写任务标题')
      const candidate = [...rows]
      const created = add(candidate, ++seq, input.fields, 'user')
      if (input.at !== undefined) {
        if (!Number.isFinite(input.at) || input.at <= 0) throw Error('定时时间无效')
        if (input.minutes !== undefined && (created.parent || created.depends.length)) {
          throw Error('循环规则不能包含父任务或前置依赖')
        }
        created.schedule = {
          at: input.at,
          ...(input.minutes ? { minutes: input.minutes } : {})
        }
        log(created, 'schedule', note, 'user')
      }
      validateGraph(candidate)
      if ((created.sessionIds?.length ?? 0) > 0 && !created.schedule?.minutes && !blockers(candidate, created).length) {
        created.status = 'in_progress'
      }
      rows = candidate
      commit([created])
      return structuredClone(created)
    }

    const current = requireTask(rows, input.id)
    checkVersion(current, input.version)

    if (input.action === 'delete') {
      if (!current.archived) throw Error('请先归档任务，再执行永久删除')
      if (rows.some((t) => t.id !== current.id && (t.parent === current.id || t.depends.includes(current.id)))) {
        throw Error('请先解除指向该任务的子任务或前置依赖引用')
      }
      rows = rows.filter((t) => t.id !== current.id)
      commit([], current.id)
      return structuredClone(current)
    }

    const candidate = rows.map((t) => (t.id === current.id ? structuredClone(t) : t))
    const task = candidate.find((t) => t.id === current.id)!

    switch (input.action) {
      case 'archive': {
        if (task.archived) return structuredClone(task)
        task.archived = true
        log(task, 'archive', note, 'user')
        break
      }
      case 'restore': {
        if (!task.archived) return structuredClone(task)
        task.archived = false
        log(task, 'restore', note, 'user')
        break
      }
      case 'edit': {
        assertUnarchived(task)
        if (input.fields) {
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
            ...input.fields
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
          Object.assign(task, merged)
          syncSessions(task, input.fields.sessionIds !== undefined ? (merged.sessionIds ?? []) : existingSessions)
        }
        if (input.at !== undefined || input.minutes !== undefined) {
          const at = input.at ?? task.schedule?.at
          if (!at || !Number.isFinite(at)) throw Error('定时时间无效')
          const minutes = input.minutes ?? task.schedule?.minutes
          task.schedule = {
            at,
            ...(minutes ? { minutes } : {}),
            ...(task.schedule?.paused ? { paused: true } : {})
          }
        }
        validateGraph(candidate)
        log(task, 'edit', note, 'user')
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
        log(task, input.action, note, 'user')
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
        log(task, input.action, note, 'user')
        break
      }
      case 'link': {
        assertUnarchived(task)
        assertNotRecurringRule(task)
        const sid = input.sessionId?.trim()
        if (!sid) throw Error('请指定要关联的会话')
        const currentIds = normalizeSessionIds(task.sessionIds, task.sessionId)
        if (currentIds.includes(sid)) return structuredClone(task)
        if (currentIds.length >= 32) throw Error('单条任务最多关联 32 条会话')
        syncSessions(task, [...currentIds, sid])
        if (task.status === 'todo' && !task.launchError && !blockers(candidate, task).length) {
          task.status = 'in_progress'
        }
        log(task, 'link', sid, 'user')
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
        log(task, 'unlink', sid, 'user')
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
        log(task, 'complete', note, 'user')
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
        log(task, 'cancel', note, 'user')
        break
      }
      case 'comment': {
        assertUnarchived(task)
        if (!note) throw Error('备注内容不能为空')
        log(task, 'comment', note, 'user')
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
          ...(input.minutes ? { minutes: input.minutes } : {})
        }
        log(task, 'schedule', note, 'user')
        break
      }
      case 'unschedule': {
        assertUnarchived(task)
        if (!task.schedule) return structuredClone(task)
        delete task.schedule
        log(task, 'unschedule', note, 'user')
        break
      }
      case 'pause': {
        assertUnarchived(task)
        if (!task.schedule) throw Error('该任务未设置定时或循环规则')
        task.schedule = { ...task.schedule, paused: true }
        log(task, 'pause', note, 'user')
        break
      }
      case 'resume': {
        assertUnarchived(task)
        if (!task.schedule) throw Error('该任务未设置定时或循环规则')
        const { paused: _paused, ...rest } = task.schedule
        task.schedule = rest
        log(task, 'resume', note, 'user')
        break
      }
    }

    rows = candidate
    commit([task])
    return structuredClone(task)
  }

  function tick(now = Date.now()) {
    const mutated: TaskRecord[] = []
    const candidate = rows.map((t) => structuredClone(t))
    const today = localDay(new Date(now))
    for (const rule of [...candidate]) {
      const sched = rule.schedule
      if (rule.archived || !sched || sched.paused || sched.at > now) continue
      if (sched.minutes) {
        const step = sched.minutes * 60_000
        let nextAt = sched.at
        while (nextAt <= now) nextAt += step
        rule.schedule = { ...sched, at: nextAt }
        log(rule, 'trigger', '', 'system')
        const spawned = add(
          candidate,
          ++seq,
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
          `schedule #${rule.id}`
        )
        mutated.push(rule, spawned)
      } else if (rule.status === 'todo' && !blockers(candidate, rule).length) {
        delete rule.schedule
        if (!rule.assigneeBotId) rule.status = 'in_progress'
        log(rule, 'trigger', '', 'system')
        mutated.push(rule)
      }
    }
    if (mutated.length) {
      rows = candidate
      commit(mutated)
    }
  }

  function canDispatch(t: TaskRecord, today: string) {
    const linked = normalizeSessionIds(t.sessionIds, t.sessionId)
    return !t.archived && t.status === 'todo' && !!t.assigneeBotId && linked.length === 0 &&
      !t.launchError && !t.schedule && (!t.planned || t.planned <= today) && !blockers(rows, t).length
  }

  function readyForBot(now = Date.now()): TaskRecord[] {
    const today = localDay(new Date(now))
    return rows
      .filter((t) => canDispatch(t, today))
      .sort((a, b) => a.priority - b.priority || (a.due ?? Infinity) - (b.due ?? Infinity) || a.id - b.id)
      .map((t) => structuredClone(t))
  }

  function linkSession(id: number, expectedVersion: number, sessionId: string): TaskRecord | undefined {
    const current = rows.find((t) => t.id === id)
    if (!current || current.version !== expectedVersion || !canDispatch(current, localDay())) {
      return undefined
    }
    const candidate = rows.map((t) => (t.id === id ? structuredClone(t) : t))
    const task = candidate.find((t) => t.id === id)!
    task.status = 'in_progress'
    syncSessions(task, [sessionId])
    delete task.schedule
    log(task, 'start', '', 'system')
    rows = candidate
    commit([task])
    return structuredClone(task)
  }

  return {
    list: () => rows.map((t) => structuredClone(t)),
    command,
    tick,
    readyForBot,
    linkSession,
    launchFailed(id: number, sessionId: string, message: string) {
      const task = rows.find((t) => t.id === id)
      if (!task || task.sessionId !== sessionId || task.status !== 'in_progress') return
      task.status = 'todo'
      task.launchError = message
      log(task, 'comment', message)
      commit([task])
    },
    handoff() {},
    close() {
      db.close()
    }
  }
}
