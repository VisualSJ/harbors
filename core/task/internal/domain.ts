import {
  blocksTaskProgress,
  buildTaskPromptContext,
  formatTaskPrompt,
  taskExecutionSessionId,
  hostKey,
  TaskFieldsSchema,
  type TaskFields,
  type TaskFieldsInput,
  type TaskMergeCycleFix,
  type TaskPromptContext,
  type TaskRecord
} from '@harbor/contracts'
import { normalizeSessionIds } from './record.js'

export { buildTaskPromptContext, formatTaskPrompt, type TaskPromptContext }

export function taskHasSession(task: TaskRecord, sessionId: string, nodeId: string): boolean {
  const qualified = nodeId ? hostKey(nodeId, sessionId) : undefined
  const matches = (id: string) => id === sessionId || id === qualified
  if (task.launchSessionId && matches(task.launchSessionId)) return true
  return task.sessionIds?.length ? task.sessionIds.some(matches) : !!task.sessionId && matches(task.sessionId)
}

/** Resolve the current delegation from execution evidence, never authorship or bookmarks. */
export function managedTaskScope(rows: readonly TaskRecord[], sessionId: string, nodeId: string): TaskRecord[] {
  if (!sessionId.trim()) return []
  const qualified = nodeId ? hostKey(nodeId, sessionId) : sessionId
  const roots = rows.filter(t => {
    if (t.archived || !['in_progress', 'paused', 'pending_review'].includes(t.status)) return false
    const owner = taskExecutionSessionId(t)
    return owner === sessionId || owner === qualified
  })
  // Conflicting roaming copies must be reconciled before either can authorize writes.
  if (roots.length !== 1 || roots[0]!.pendingDelivery) return []
  const children = new Map<string, TaskRecord[]>()
  for (const t of rows) {
    if (!t.parent) continue
    const group = children.get(t.parent) ?? []
    group.push(t)
    children.set(t.parent, group)
  }
  const seen = new Set<string>()
  for (const t of roots) {
    if (seen.has(t.id)) return [] // A cyclic parent chain must not grant its own review authority.
    seen.add(t.id)
    for (const child of children.get(t.id) ?? []) roots.push(child)
  }
  return rows.filter(t => seen.has(t.id))
}

export function resolveTaskRef(
  rows: readonly TaskRecord[],
  ref?: string | number | null,
  ambiguous: 'throw' | 'unmatched' = 'throw'
): TaskRecord | undefined {
  if (ref === undefined || ref === null) return undefined
  const raw = String(ref).trim()
  if (!raw) return undefined
  const exact = rows.find((t) => t.id === raw)
  if (exact) return exact
  if (/^\d+$/.test(raw)) {
    const num = Number(raw)
    const legacy = rows.find((t) => t.legacyLocalId === num)
    if (legacy) return legacy
  }
  const matches = rows.filter((t) => t.id.startsWith(raw))
  if (matches.length === 1) return matches[0]
  if (matches.length > 1 && ambiguous === 'throw') {
    throw Error(`任务编号前缀不唯一（匹配 ${matches.length} 条），请提供更长前缀`)
  }
  return undefined
}

export function requireTask(rows: TaskRecord[], id?: string | number) {
  const task = resolveTaskRef(rows, id)
  if (!task) throw Error('任务不存在')
  return task
}

export function log(
  t: TaskRecord,
  action: string,
  note = '',
  author = 'system',
  mutationKey?: string,
  time = Date.now()
) {
  t.history.push({ time, action, note, author, ...(mutationKey ? { mutationKey } : {}) })
  t.version++
}

export function validateGraph(rows: TaskRecord[]) {
  const byId = new Map(rows.map((t) => [t.id, t]))
  const edges = new Map(rows.map((t) => [t.id, new Set(t.depends)]))
  for (const t of rows) {
    if (t.parent) {
      const parent = byId.get(t.parent)
      if (!parent) throw Error('父任务不存在')
      edges.get(parent.id)!.add(t.id)
    }
  }
  const ready: string[] = []
  const downstream = new Map<string, string[]>()
  for (const [id, deps] of edges) {
    if (!deps.size) ready.push(id)
    for (const ref of deps) {
      if (!byId.has(ref)) throw Error('依赖任务不存在')
      const list = downstream.get(ref) ?? []
      list.push(id)
      downstream.set(ref, list)
    }
  }
  for (const id of ready) {
    for (const next of downstream.get(id) ?? []) {
      const deps = edges.get(next)!
      deps.delete(id)
      if (!deps.size) ready.push(next)
    }
  }
  if (ready.length !== rows.length) throw Error('任务层级或依赖存在循环')
}

export interface GraphEdge {
  readonly kind: 'depends' | 'parent'
  readonly taskUid: string
  readonly targetUid: string
  readonly addedHlc: string
}

/**
 * Deterministic DFS cycle breaker for concurrent offline parent/depends edits.
 * Wait-for edges:
 * - depends: taskUid waits for targetUid (targetUid ∈ taskUid.depends)
 * - parent:  targetUid (parent) waits for taskUid (child, where taskUid.parent === targetUid)
 * Always breaks the cycle edge with the smallest addedHlc (tie-break by kind:taskUid:targetUid asc)
 * so every ledger replica converges to the exact same DAG without central coordination.
 */
export function findAndBreakCycles(
  rows: readonly TaskRecord[],
  getEdgeHlc: (kind: 'depends' | 'parent', taskUid: string, targetUid: string) => string,
  nowMs = Date.now()
): TaskMergeCycleFix[] {
  const byId = new Map(rows.map((t) => [t.id, t]))
  const fixes: TaskMergeCycleFix[] = []

  const buildAdj = () => {
    const adj = new Map<string, { to: string; edge: GraphEdge }[]>()
    const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1))
    for (const t of sorted) adj.set(t.id, [])
    for (const t of sorted) {
      const deps = [...t.depends].sort()
      for (const dep of deps) {
        if (!byId.has(dep)) continue
        adj.get(t.id)!.push({
          to: dep,
          edge: {
            kind: 'depends',
            taskUid: t.id,
            targetUid: dep,
            addedHlc: getEdgeHlc('depends', t.id, dep)
          }
        })
      }
      if (t.parent && byId.has(t.parent)) {
        adj.get(t.parent)!.push({
          to: t.id,
          edge: {
            kind: 'parent',
            taskUid: t.id,
            targetUid: t.parent,
            addedHlc: getEdgeHlc('parent', t.id, t.parent)
          }
        })
      }
    }
    for (const list of adj.values()) {
      list.sort((a, b) =>
        a.to !== b.to ? (a.to < b.to ? -1 : 1) : a.edge.kind.localeCompare(b.edge.kind)
      )
    }
    return { sorted, adj }
  }

  const findOneCycle = (): GraphEdge[] | null => {
    const { sorted, adj } = buildAdj()
    const color = new Map<string, 0 | 1 | 2>()
    const stackNodes: string[] = []
    const stackEdges: GraphEdge[] = []

    const dfs = (u: string): GraphEdge[] | null => {
      color.set(u, 1)
      stackNodes.push(u)
      for (const { to, edge } of adj.get(u)!) {
        const c = color.get(to) ?? 0
        if (c === 1) {
          const idx = stackNodes.indexOf(to)
          return [...stackEdges.slice(idx), edge]
        }
        if (c === 0) {
          stackEdges.push(edge)
          const found = dfs(to)
          if (found) return found
          stackEdges.pop()
        }
      }
      stackNodes.pop()
      color.set(u, 2)
      return null
    }

    for (const t of sorted) {
      if ((color.get(t.id) ?? 0) === 0) {
        const found = dfs(t.id)
        if (found) return found
      }
    }
    return null
  }

  for (let guard = 0; guard < 256; guard++) {
    const cycle = findOneCycle()
    if (!cycle) break
    const victim = [...cycle].sort((a, b) => {
      if (a.addedHlc !== b.addedHlc) return a.addedHlc < b.addedHlc ? -1 : 1
      const ka = `${a.kind}:${a.taskUid}:${a.targetUid}`
      const kb = `${b.kind}:${b.taskUid}:${b.targetUid}`
      return ka < kb ? -1 : 1
    })[0]!
    const owner = byId.get(victim.taskUid)!
    const target = byId.get(victim.targetUid)!
    if (victim.kind === 'depends') {
      owner.depends = owner.depends.filter((d) => d !== victim.targetUid)
    } else {
      owner.parent = null
    }
    const targetTitle = target.title
    const fix: TaskMergeCycleFix = {
      taskUid: victim.taskUid,
      kind: victim.kind,
      targetUid: victim.targetUid,
      targetTitle,
      addedHlc: victim.addedHlc
    }
    fixes.push(fix)
    log(
      owner,
      'cycle_fix',
      `检测到跨机离线循环依赖，已自动解除与《${targetTitle}》的冲突依赖边`,
      'system',
      `cycle_fix:${victim.kind}:${victim.taskUid}:${victim.targetUid}:${victim.addedHlc}`,
      nowMs
    )
  }

  return fixes
}

export function startBlockers(rows: TaskRecord[], t: TaskRecord) {
  return rows.filter((x) => t.depends.includes(x.id) && blocksTaskProgress(x))
}

export function blockers(rows: TaskRecord[], t: TaskRecord) {
  return rows.filter(
    (x) =>
      blocksTaskProgress(x) &&
      (t.depends.includes(x.id) || (x.parent === t.id && x.status !== 'cancelled'))
  )
}

export function add(
  rows: TaskRecord[],
  id: string | number,
  fields: Partial<TaskFieldsInput>,
  author: string,
  options?: { readonly nowMs?: number; readonly legacyLocalId?: number; readonly originNodeId?: string }
) {
  const uid = String(id)
  const data: TaskFields = TaskFieldsSchema.parse({
    description: '',
    acceptance: '',
    tags: [],
    priority: 2,
    parent: null,
    depends: [],
    planned: null,
    due: null,
    source: '',
    assigneeBotId: null,
    ...fields
  })
  const { launchSafetyMode, nativeLaunchMode, ...restData } = data
  if (launchSafetyMode || nativeLaunchMode) throw Error('任务已统一继承 Bot 权限，请在 Bot 默认设置中调整')
  const linked = normalizeSessionIds(data.sessionIds)
  const nowMs = options?.nowMs ?? Date.now()
  const task: TaskRecord = {
    ...restData,
    sessionIds: linked,
    ...(linked[0] ? { sessionId: linked[0] } : {}),
    ...(data.sessionRefs && Object.keys(data.sessionRefs).length ? { sessionRefs: data.sessionRefs } : {}),
    id: uid,
    ...(options?.legacyLocalId !== undefined ? { legacyLocalId: options.legacyLocalId } : {}),
    ...(options?.originNodeId ? { originNodeId: options.originNodeId } : {}),
    created: nowMs,
    author,
    archived: false,
    status: 'todo',
    version: 0,
    history: []
  }
  log(task, 'create', '', author, undefined, nowMs)
  rows.push(task)
  return task
}
