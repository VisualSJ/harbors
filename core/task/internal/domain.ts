import { TaskFieldsSchema, type TaskRecord, type TaskFields } from '@harbor/contracts'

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
  return rows.filter((x) => (t.depends.includes(x.id) || (x.parent === t.id && x.status !== 'cancelled')) && x.status !== 'done')
}
export function add(rows: TaskRecord[], id: number, fields: Partial<TaskFields>, author: string) {
  const data = TaskFieldsSchema.parse({
    description: '',
    acceptance: '',
    bot: '',
    tags: [],
    priority: 2,
    parent: null,
    depends: [],
    planned: null,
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
