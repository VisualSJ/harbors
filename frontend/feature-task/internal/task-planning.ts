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

// Build this index before filtering. A hidden child or prerequisite still blocks its target unless archived.
export function taskRelations(rows: Row[]) {
  const byKey = new Map(rows.map((row) => [taskKey(row), row]))
  const waiting = new Map<string, Set<string>>()
  function add(key: string, id: string) {
    const ids = waiting.get(key) ?? new Set<string>()
    ids.add(id)
    waiting.set(key, ids)
  }
  for (const row of rows) {
    if (!row.archived && row.parent && row.status !== 'cancelled' && row.status !== 'done')
      add(taskKey(row, row.parent), String(row.id))
    for (const id of row.depends) {
      const dep = byKey.get(taskKey(row, id))
      if (!dep?.archived && dep?.status !== 'done') add(taskKey(row), String(id))
    }
  }
  return { byKey, waiting }
}

export function collectHostSubtree<T extends Row>(rows: readonly T[], root: T): T[] {
  const host = root.host ?? ''
  const byParent = new Map<string, T[]>()
  for (const item of rows) {
    if ((item.host ?? '') !== host || !item.parent) continue
    const group = byParent.get(item.parent) ?? []
    group.push(item)
    byParent.set(item.parent, group)
  }
  const visited = new Set<string>()
  const postOrder: T[] = []
  function visit(node: T) {
    if (visited.has(node.id)) return
    visited.add(node.id)
    for (const child of byParent.get(node.id) ?? []) {
      visit(child)
    }
    postOrder.push(node)
  }
  visit(root)
  return postOrder
}

export function canPermanentlyDeleteTask<T extends Row>(
  rows: readonly T[],
  target: T
): { readonly allowed: boolean; readonly descendantCount: number } {
  if (!target.archived) return { allowed: false, descendantCount: 0 }
  const subtree = collectHostSubtree(rows, target)
  const descendantCount = Math.max(0, subtree.length - 1)
  if (subtree.some((node) => !node.archived)) {
    return { allowed: false, descendantCount }
  }
  const subtreeIds = new Set(subtree.map((node) => node.id))
  const host = target.host ?? ''
  const hasExternalRef = rows.some(
    (t) =>
      (t.host ?? '') === host &&
      !subtreeIds.has(t.id) &&
      ((t.parent !== null && subtreeIds.has(t.parent)) || t.depends.some((dep) => subtreeIds.has(dep)))
  )
  return { allowed: !hasExternalRef, descendantCount }
}

export function deduplicateCascadeTargets<T extends Row>(allRows: readonly T[], targets: readonly T[]): T[] {
  const byKey = new Map(allRows.map((row) => [taskKey(row), row]))
  const targetKeys = new Set(targets.map((row) => taskKey(row)))
  return targets.filter((row) => {
    const seen = new Set([taskKey(row)])
    let pid = row.parent
    while (pid) {
      const pKey = taskKey(row, pid)
      if (seen.has(pKey)) break
      seen.add(pKey)
      if (targetKeys.has(pKey)) return false
      pid = byKey.get(pKey)?.parent ?? null
    }
    return true
  })
}

export function planBatchPermanentDelete<T extends Row>(
  allRows: readonly T[],
  selectedTargets: readonly T[]
): { readonly orderedRoots: T[]; readonly totalDeletedCount: number; readonly skippedCount: number } {
  const archivedTargets = selectedTargets.filter((t) => t.archived)
  const deduplicated = deduplicateCascadeTargets(allRows, archivedTargets)
  let candidates = deduplicated.filter((r) => collectHostSubtree(allRows, r).every((n) => n.archived))
  let changed = true
  while (changed) {
    changed = false
    const unionByHost = new Map<string, Set<string>>()
    const subtrees = new Map<string, T[]>()
    for (const root of candidates) {
      const host = root.host ?? ''
      const sub = collectHostSubtree(allRows, root)
      subtrees.set(taskKey(root), sub)
      const set = unionByHost.get(host) ?? new Set<string>()
      for (const n of sub) set.add(n.id)
      unionByHost.set(host, set)
    }
    const next: T[] = []
    for (const root of candidates) {
      const host = root.host ?? ''
      const sub = subtrees.get(taskKey(root))!
      const subIds = new Set(sub.map((n) => n.id))
      const unionIds = unionByHost.get(host)!
      const blockedExternally = allRows.some(
        (t) =>
          (t.host ?? '') === host &&
          !unionIds.has(t.id) &&
          ((t.parent !== null && subIds.has(t.parent)) || t.depends.some((d) => subIds.has(d)))
      )
      if (blockedExternally) changed = true
      else next.push(root)
    }
    candidates = next
  }

  // Order dependents before their prerequisites so sequential deletion never hits temporary depends blockers
  const subtreeMap = new Map(candidates.map((r) => [taskKey(r), collectHostSubtree(allRows, r)]))
  const orderedRoots: T[] = []
  const remaining = [...candidates]
  while (remaining.length > 0) {
    const remainingUnionByHost = new Map<string, Map<string, string>>()
    for (const r of remaining) {
      const host = r.host ?? ''
      const rKey = taskKey(r)
      const ownerMap = remainingUnionByHost.get(host) ?? new Map<string, string>()
      for (const node of subtreeMap.get(rKey)!) ownerMap.set(node.id, rKey)
      remainingUnionByHost.set(host, ownerMap)
    }
    const readyIdx = remaining.findIndex((r) => {
      const host = r.host ?? ''
      const rKey = taskKey(r)
      const subIds = new Set(subtreeMap.get(rKey)!.map((n) => n.id))
      return !remaining.some((other) => {
        if (other === r || (other.host ?? '') !== host) return false
        return subtreeMap.get(taskKey(other))!.some((n) => n.depends.some((d) => subIds.has(d)))
      })
    })
    const pick = readyIdx >= 0 ? remaining.splice(readyIdx, 1)[0]! : remaining.shift()!
    orderedRoots.push(pick)
  }

  let totalDeletedCount = 0
  for (const r of orderedRoots) totalDeletedCount += subtreeMap.get(taskKey(r))!.length
  const skippedCount = Math.max(0, deduplicated.length - orderedRoots.length) + (selectedTargets.length - archivedTargets.length)
  return { orderedRoots, totalDeletedCount, skippedCount }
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
