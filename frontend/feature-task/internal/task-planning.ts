import type { TaskRecord } from '@harbor/contracts'

type Row = TaskRecord & { host?: string }

export function localDay(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-')
}

export function taskKey(row: Row, id: string | number = row.id) {
  return (row.host ?? '') + ':' + String(id)
}

// Build this index before filtering. A hidden child or prerequisite still blocks its target.
export function taskRelations(rows: Row[]) {
  const byKey = new Map(rows.map((row) => [taskKey(row), row]))
  const waiting = new Map<string, Set<string>>()
  function add(key: string, id: string) {
    const ids = waiting.get(key) ?? new Set<string>()
    ids.add(id)
    waiting.set(key, ids)
  }
  for (const row of rows) {
    if (row.parent && row.status !== 'cancelled' && row.status !== 'done')
      add(taskKey(row, row.parent), String(row.id))
    for (const id of row.depends) {
      if (byKey.get(taskKey(row, id))?.status !== 'done') add(taskKey(row), String(id))
    }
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
