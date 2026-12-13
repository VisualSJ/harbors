import {
  TaskCommandSchema,
  TaskFieldsSchema,
  TaskPlanSchema,
  type TaskFields,
  type TaskRecord,
  type TaskCommand
} from '@harbor/contracts'

export const active = (t: TaskRecord) => t.status === 'running' || t.status === 'waiting'
export const editable = (t: TaskRecord) =>
  !t.archived && !t.schedule && ['todo', 'failed', 'cancelled'].includes(t.status)
export function requireTask(rows: TaskRecord[], id?: number) {
  const task = rows.find((t) => t.id === id)
  if (!task) throw Error('任务不存在')
  return task
}
export function log(t: TaskRecord, action: string, note = '', author = 'system') {
  t.history.push({ time: Date.now(), action, note, author })
  t.version++
}
export function validateGraph(rows: TaskRecord[]) {
  const byId = new Map(rows.map((t) => [t.id, t]))
  const edges = new Map(rows.map((t) => [t.id, new Set(t.depends)]))
  for (const t of rows)
    if (t.parent) {
      const parent = byId.get(t.parent)
      if (!parent) throw Error('父任务不存在')
      edges.get(parent.id)!.add(t.id)
    }
  const ready: number[] = []
  const downstream = new Map<number, number[]>()
  for (const [id, deps] of edges) {
    if (!deps.size) ready.push(id)
    for (const ref of deps) {
      if (!byId.has(ref)) throw Error('依赖任务不存在')
      const list = downstream.get(ref) ?? []
      list.push(id)
      downstream.set(ref, list)
    }
  }
  for (const id of ready)
    for (const next of downstream.get(id) ?? []) {
      const deps = edges.get(next)!
      deps.delete(id)
      if (!deps.size) ready.push(next)
    }
  if (ready.length !== rows.length) throw Error('任务层级或依赖存在循环')
}
export function blockers(rows: TaskRecord[], t: TaskRecord) {
  return rows.filter((x) => (t.depends.includes(x.id) || x.parent === t.id) && x.status !== 'done')
}
export function add(rows: TaskRecord[], id: number, fields: Partial<TaskFields>, author: string) {
  const data = TaskFieldsSchema.parse({
    description: '',
    acceptance: '',
    project: '',
    bot: '',
    tags: [],
    priority: 2,
    parent: null,
    depends: [],
    due: null,
    source: '',
    ...fields
  })
  const task: TaskRecord = {
    ...data,
    id,
    created: Date.now(),
    author,
    archived: false,
    status: 'todo',
    version: 0,
    runs: [],
    history: []
  }
  log(task, 'create', '', author)
  rows.push(task)
  return task
}
export function split(rows: TaskRecord[], parent: TaskRecord, result: string, next: () => number) {
  const plan = TaskPlanSchema.parse(
    JSON.parse(
      result
        .trim()
        .replace(/^\x60\x60\x60(?:json)?\s*/i, '')
        .replace(/\x60\x60\x60$/, '')
    )
  )
  const ids = plan.map(next)
  const children = plan.map((item, i) =>
    add(
      rows,
      ids[i]!,
      {
        title: item.title,
        description: item.description ?? '',
        acceptance: item.acceptance ?? '',
        project: parent.project,
        bot: parent.bot,
        priority: parent.priority,
        parent: parent.id,
        depends: [
          ...new Set([
            ...parent.depends,
            ...(item.after ?? []).map((n) => {
              const id = ids[n - 1]
              if (!id) throw Error('计划中的依赖编号无效')
              return id
            })
          ])
        ]
      },
      parent.bot
    )
  )
  validateGraph(rows)
  return children
}
export function change(rows: TaskRecord[], raw: TaskCommand, next: () => number) {
  const c = TaskCommandSchema.parse(raw)
  const author = c.author || 'user'
  if (c.action === 'accept' && c.author) throw Error('请由用户验收')
  if (c.action === 'create') {
    const t = add(rows, next(), c.fields ?? {}, author)
    if (t.parent && !editable(requireTask(rows, t.parent))) throw Error('父任务不可编辑')
    validateGraph(rows)
    return t
  }
  const t = requireTask(rows, c.id)
  if (c.version !== undefined && c.version !== t.version) throw Error('任务已更新，请刷新后重试')
  if (t.archived && c.action !== 'restore' && c.action !== 'delete') throw Error('请先恢复任务')
  const requireState = (ok: boolean) => {
    if (!ok) throw Error('当前状态不允许此操作')
  }
  switch (c.action) {
    case 'edit': {
      requireState(editable(t))
      const oldParent = t.parent
      Object.assign(t, c.fields)
      if (t.parent && t.parent !== oldParent && !editable(requireTask(rows, t.parent)))
        throw Error('父任务不可编辑')
      validateGraph(rows)
      break
    }
    case 'archive':
      requireState(!active(t) && t.status !== 'queued' && !t.schedule)
      t.archived = true
      break
    case 'restore':
      requireState(t.archived)
      t.archived = false
      break
    case 'delete':
      requireState(t.archived && !rows.some((x) => x.parent === t.id || x.depends.includes(t.id)))
      rows.splice(rows.indexOf(t), 1)
      break
    case 'cancel':
      requireState(!active(t) && !['done', 'cancelled'].includes(t.status))
      t.status = 'cancelled'
      delete t.schedule
      break
    case 'unschedule':
      requireState(!!t.schedule)
      delete t.schedule
      break
    case 'schedule':
      requireState(
        editable(t) && !!c.at && !!t.bot && !t.parent && !rows.some((x) => x.parent === t.id)
      )
      t.schedule = { at: c.at!, minutes: c.minutes }
      t.status = 'todo'
      break
    case 'plan':
      requireState(!rows.some((x) => x.parent === t.id) && editable(t) && !!t.bot && !t.schedule)
      t.status = 'queued'
      break
    case 'workflow':
    case 'start':
      requireState(editable(t) && !!t.bot && !t.schedule)
      t.status = 'queued'
      break
    case 'submit':
      requireState(editable(t) && !!c.note?.trim() && !blockers(rows, t).length && !t.schedule)
      t.status = 'review'
      break
    case 'accept':
      requireState(t.status === 'review' && !blockers(rows, t).length)
      t.status = 'done'
      break
    case 'reject':
      requireState(t.status === 'review' && !!c.note?.trim())
      t.status = 'todo'
      break
    case 'comment':
      requireState(!!c.note?.trim())
      break
  }
  log(t, c.action, c.note, author)
  return t
}
