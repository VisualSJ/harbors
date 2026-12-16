// The tree contains only positions and instance ids. Moving a tab never touches its owner.
export interface TabGroup {
  readonly kind: 'group'
  readonly id: string
  readonly tabs: readonly string[]
  readonly active: string
}

export interface Split {
  readonly kind: 'split'
  readonly id: string
  readonly axis: 'x' | 'y'
  readonly ratio: number
  readonly first: LayoutNode
  readonly second: LayoutNode
}

export type LayoutNode = TabGroup | Split
export type Placement = 'center' | 'left' | 'right' | 'top' | 'bottom'
export interface Layout {
  readonly root: LayoutNode | null
  readonly focused: string | null
  readonly maximized: string | null
}

export const emptyLayout = (): Layout => ({ root: null, focused: null, maximized: null })

function leaves(node: LayoutNode | null): TabGroup[] {
  if (!node) return []
  return node.kind === 'group' ? [node] : [...leaves(node.first), ...leaves(node.second)]
}

export const panelIds = (layout: Layout) => leaves(layout.root).flatMap(g => g.tabs)
export const visibleIds = (layout: Layout) => !layout.focused ? [] : leaves(layout.root)
  .filter(g => !layout.maximized || g.id === layout.maximized).map(g => g.active)
export const focusedGroup = (layout: Layout) => leaves(layout.root).find(g => g.active === layout.focused)?.id

function nextId(root: LayoutNode | null, reserved?: string): string {
  const used = new Set<string>()
  if (reserved) used.add(reserved)
  function visit(node: LayoutNode) {
    used.add(node.id)
    if (node.kind === 'split') {
      visit(node.first)
      visit(node.second)
    }
  }
  if (root) visit(root)
  let i = 1
  while (used.has('node-' + i)) i++
  return 'node-' + i
}

function replace(node: LayoutNode, id: string, value: LayoutNode | null): LayoutNode | null {
  if (node.id === id) return value
  if (node.kind === 'group') return node
  const first = replace(node.first, id, value)
  const second = replace(node.second, id, value)
  if (!first || !second) return first ?? second
  return first === node.first && second === node.second ? node : { ...node, first, second }
}

// Older sessionStorage entries may contain nested splits. Preserve their reading order and focus.
export function singlePane(layout: Layout): Layout {
  if (layout.root?.kind !== 'split') return layout
  const tabs = panelIds(layout)
  const active = layout.focused ?? tabs[0]!
  return { root: { kind: 'group', id: layout.root.id, tabs, active }, focused: active, maximized: null }
}

export function activate(layout: Layout, id: string): Layout {
  if (!layout.root || layout.focused === id) return layout
  const group = leaves(layout.root).find(g => g.tabs.includes(id))
  if (!group) return layout
  return {
    root: replace(layout.root, group.id, { ...group, active: id }),
    focused: id,
    maximized: layout.maximized === group.id ? group.id : null
  }
}

export function remove(layout: Layout, id: string): Layout {
  const groups = leaves(layout.root)
  const source = groups.find(g => g.tabs.includes(id))
  if (!source || !layout.root) return layout
  const tabs = source.tabs.filter(tab => tab !== id)
  const active = source.active === id ? tabs[Math.min(source.tabs.indexOf(id), tabs.length - 1)] : source.active
  const root = replace(layout.root, source.id, active ? { ...source, tabs, active } : null)
  if (!root) return emptyLayout()
  const index = groups.indexOf(source)
  const adjacent = groups[index + 1] ?? groups[index - 1]
  return {
    root,
    focused: layout.focused === id ? active ?? adjacent?.active ?? null : layout.focused,
    maximized: root.kind === 'group' || (!active && layout.maximized === source.id) ? null : layout.maximized
  }
}

// Index means final tab position (after removing the dragged tab).
export function place(
  layout: Layout, id: string, groupId = focusedGroup(layout), side: Placement = 'center', index?: number
): Layout {
  if (!id) return layout
  if (!layout.root) {
    const root: TabGroup = { kind: 'group', id: nextId(null), active: id, tabs: [id] }
    return { root, focused: id, maximized: null }
  }
  const target = layout.root.kind === 'group' && !groupId ? layout.root : leaves(layout.root).find(g => g.id === groupId)
  if (!target) return layout
  const sameGroup = target.tabs.includes(id)
  if (sameGroup && (target.tabs.length === 1 || (side === 'center' && index === undefined))) {
    return activate(layout, id)
  }
  const base = remove(layout, id).root
  const dest = leaves(base).find(g => g.id === target.id)
  if (!base || !dest) return layout
  if (side === 'center') {
    const tabs = [...dest.tabs]
    tabs.splice(Math.max(0, index ?? tabs.length), 0, id)
    return {
      root: replace(base, dest.id, { ...dest, tabs, active: id }),
      focused: id,
      maximized: base.kind === 'split' && layout.maximized === dest.id ? dest.id : null
    }
  }
  const group: TabGroup = { kind: 'group', id: nextId(base), tabs: [id], active: id }
  const before = side === 'left' || side === 'top'
  const split: Split = {
    kind: 'split',
    id: nextId(base, group.id),
    axis: side === 'left' || side === 'right' ? 'x' : 'y',
    ratio: 0.5,
    first: before ? group : dest,
    second: before ? dest : group
  }
  return { root: replace(base, dest.id, split), focused: id, maximized: null }
}

export function maximize(layout: Layout, groupId: string | null): Layout {
  if (groupId === null) return { ...layout, maximized: null }
  if (layout.root?.kind !== 'split') return layout
  const group = leaves(layout.root).find(g => g.id === groupId)
  return group ? { ...layout, maximized: groupId, focused: group.active } : layout
}

function safeRatio(value: number) {
  return Number.isFinite(value) ? Math.min(0.9, Math.max(0.1, value)) : 0.5
}

export function resize(layout: Layout, splitId: string, ratio: number): Layout {
  function update(node: LayoutNode): LayoutNode {
    if (node.kind === 'group') return node
    if (node.id === splitId) {
      const next = safeRatio(ratio)
      return node.ratio === next ? node : { ...node, ratio: next }
    }
    const first = update(node.first)
    const second = update(node.second)
    return first === node.first && second === node.second ? node : { ...node, first, second }
  }
  const root = layout.root && update(layout.root)
  return root === layout.root ? layout : { ...layout, root }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Copy only validated structure and live references. Maximization is transient.
export function restoreLayout(raw: unknown, validIds: ReadonlySet<string>): Layout {
  if (!record(raw)) return emptyLayout()
  const seen = new Set<string>()
  const placed = new Set<string>()
  function read(node: unknown, depth: number): LayoutNode | null {
    if (!record(node) || depth > 64 || seen.size >= 2048) return null
    const { id, kind } = node
    if (typeof id !== 'string' || !id || id.length > 128 || seen.has(id)) return null
    seen.add(id)
    if (kind === 'group' && Array.isArray(node.tabs)) {
      const tabs: string[] = []
      for (const tab of node.tabs) {
        if (typeof tab !== 'string' || !validIds.has(tab) || placed.has(tab)) continue
        tabs.push(tab)
        placed.add(tab)
      }
      const active = typeof node.active === 'string' && tabs.includes(node.active) ? node.active : tabs[0]
      return active ? { kind, id, tabs, active } : null
    }
    if (kind !== 'split' || (node.axis !== 'x' && node.axis !== 'y')) return null
    const first = read(node.first, depth + 1)
    const second = read(node.second, depth + 1)
    if (!first || !second) return first ?? second
    const ratio = typeof node.ratio === 'number' ? safeRatio(node.ratio) : 0.5
    return { kind, id, first, second, axis: node.axis, ratio }
  }
  const root = read(raw.root, 0)
  const groups = leaves(root)
  const focused = raw.focused === null ? null : groups.find(g => g.active === raw.focused)?.active ?? groups[0]?.active ?? null
  return { root, focused, maximized: null }
}
