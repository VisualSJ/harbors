import type { TaskRecord } from '@harbor/contracts'

type Row = TaskRecord & { host?: string }

export function localDay(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-')
}

export function taskKey(row: Row, id = row.id) {
  return (row.host ?? '') + ':' + id
}

// Build this index before filtering. A hidden child or prerequisite still blocks its target.
export function taskRelations(rows: Row[]) {
  const byKey = new Map(rows.map((row) => [taskKey(row), row]))
  const waiting = new Map<string, Set<number>>()
  function add(key: string, id: number) {
    const ids = waiting.get(key) ?? new Set<number>()
    ids.add(id)
    waiting.set(key, ids)
  }
  for (const row of rows) {
    if (row.parent && row.status !== 'cancelled' && row.status !== 'done')
      add(taskKey(row, row.parent), row.id)
    for (const id of row.depends) if (byKey.get(taskKey(row, id))?.status !== 'done') add(taskKey(row), id)
  }
  return { byKey, waiting }
}

// Filtered-out parents leave their matching children visible at the root.
export function taskTree(rows: Row[], collapsed: ReadonlySet<string>) {
  const keys = new Set(rows.map((row) => taskKey(row)))
  const children = new Map<string, Row[]>()
  for (const row of rows) {
    const parent = row.parent ? taskKey(row, row.parent) : ''
    const key = keys.has(parent) ? parent : ''
    const group = children.get(key) ?? []
    group.push(row)
    children.set(key, group)
  }
  const result: { row: Row; depth: number; expandable: boolean }[] = []
  const stack = (children.get('') ?? []).map((row) => ({ row, depth: 0 })).reverse()
  while (stack.length) {
    const item = stack.pop()!
    const key = taskKey(item.row)
    const nested = children.get(key)
    result.push({ ...item, expandable: !!nested })
    if (nested && !collapsed.has(key))
      for (let i = nested.length - 1; i >= 0; i--) stack.push({ row: nested[i]!, depth: item.depth + 1 })
  }
  return result
}

// A completed or cancelled branch is not queued by a workflow start.
export function workflowChildren(rows: Row[], root: Row) {
  const children = new Map<number, Row[]>()
  for (const row of rows) {
    if ((row.host ?? '') !== (root.host ?? '') || !row.parent || row.status === 'done' || row.status === 'cancelled') continue
    const group = children.get(row.parent) ?? []
    group.push(row)
    children.set(row.parent, group)
  }
  const pending = [...(children.get(root.id) ?? [])]
  for (const row of pending) pending.push(...(children.get(row.id) ?? []))
  return pending
}
