import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { workbenchGrantKey } from '../../state-connection/index.js'
import type { HostedTask } from '../../state-tasks/index.js'
import { taskKey } from './task-planning.js'

function readFlags(key?: string): string[] | undefined {
  if (!key) return []
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? [...new Set(value.filter((k): k is string => typeof k === 'string'))] : []
  } catch {
    return undefined
  }
}

// Reuse an authenticated binding only for the exact same boot in this tab.
// A task ID alone cannot identify the owner of an older boot's flags.
const bindingKey = 'harbor.taskFlagBinding'
function previousNode(storageKey?: string): string | undefined {
  if (!storageKey) return
  try {
    const saved = JSON.parse(sessionStorage.getItem(bindingKey) ?? 'null')
    if (saved?.boot === storageKey && typeof saved.node === 'string') return saved.node
  } catch { /* Storage may be disabled. */ }
}

// Keep unavailable hosts' flags. Only a known terminal task retires its flag.
export function useTaskFlags(storageKey: string | undefined, rows: readonly HostedTask[], nodeId?: string) {
  // Layout selection follows a daemon boot, flags follow the paired node.
  const legacy = storageKey && storageKey + '.flagged'
  const confirmed = nodeId && nodeId !== 'local' ? nodeId : undefined
  const [binding, setBinding] = useState(() => ({ boot: storageKey, node: previousNode(storageKey) }))
  const node = confirmed || (binding.boot === storageKey ? binding.node : previousNode(storageKey))
  // The local workbench identifies the Harbor home before node.status arrives.
  // Use only its public scope, never the grant value or the loopback URL.
  const pending = useMemo(() => {
    const scope = storageKey && workbenchGrantKey()
    return scope ? 'harbor.taskFlagPending.' + scope : undefined
  }, [storageKey])
  const key = node ? 'harbor.taskFlags.' + node : pending || legacy
  useLayoutEffect(() => {
    if (!storageKey || !confirmed || (binding.boot === storageKey && binding.node === confirmed)) return
    const next = { boot: storageKey, node: confirmed }
    setBinding(next)
    try { sessionStorage.setItem(bindingKey, JSON.stringify(next)) } catch { /* Keep the in-memory binding. */ }
  }, [storageKey, confirmed, binding])
  const fallback = useRef<{ key?: string; order: string[] } | null>(null)
  const [state, setState] = useState(() => ({ key, order: readFlags(key) ?? [] }))
  const order = state.key === key ? state.order : readFlags(key) ?? []
  useLayoutEffect(() => {
    if (!key) return
    function sync(e: Event) {
      const changed = e instanceof StorageEvent ? e.key : (e as CustomEvent<string>).detail
      if (changed !== key && changed !== null) return
      const latest = readFlags(key)
      if (latest) {
        fallback.current = null
        setState({ key, order: latest })
      }
    }
    window.addEventListener('storage', sync)
    window.addEventListener('harbor-task-flags', sync)
    return () => {
      window.removeEventListener('storage', sync)
      window.removeEventListener('harbor-task-flags', sync)
    }
  }, [key])
  function update(edit: (current: string[]) => string[], migrated?: string) {
    function write() {
      const memory = fallback.current
      const current = memory && memory.key === key ? memory.order : key ? readFlags(key) ?? order : order
      const next = edit(current)
      if (next === current) return
      setState({ key, order: next })
      if (!key) return
      try {
        localStorage.setItem(key, JSON.stringify(next))
        fallback.current = null
        if (migrated) localStorage.removeItem(migrated)
        window.dispatchEvent(new CustomEvent('harbor-task-flags', { detail: key }))
      } catch {
        fallback.current = { key, order: next }
      }
    }
    // Stage edits synchronously before node discovery can start the migration.
    if (node && key && navigator.locks?.request) void navigator.locks.request(key, write).catch(write)
    else write()
  }
  useLayoutEffect(() => {
    if (!key) return
    for (const source of [legacy, pending]) {
      if (!source || source === key || !readFlags(source)?.length) continue
      update(current => {
        const prior = readFlags(source)
        return prior?.length ? [...new Set([...current, ...prior])] : current
      }, source)
    }
  }, [key, legacy, pending])
  useLayoutEffect(() => {
    if (state.key !== key) setState(latest => latest.key === key ? latest : { key, order })
    if (!order.length) return
    const terminal = new Set(rows.filter(t => t.archived || t.status === 'done' || t.status === 'cancelled')
      .map(t => taskKey(t)))
    if (order.some(id => terminal.has(id))) update(current =>
      current.some(id => terminal.has(id)) ? current.filter(id => !terminal.has(id)) : current)
  }, [key, state, rows])
  return {
    order,
    toggle(id: string) {
      const remove = order.includes(id)
      update(current => remove ? current.filter(k => k !== id) : current.includes(id) ? current : [...current, id])
    },
    move(from: string, to: string) {
      update(current => {
        const start = current.indexOf(from)
        const end = current.indexOf(to)
        if (start < 0 || end < 0 || start === end) return current
        const next = current.slice()
        next.splice(start, 1)
        next.splice(end, 0, from)
        return next
      })
    }
  }
}

// Promote only the highest flagged ancestor. Descendants retain their own flags.
export function flaggedRoots(open: readonly HostedTask[], order: readonly string[]) {
  const roots = new Map<string, HostedTask>()
  if (!order.length) return roots
  const byKey = new Map(open.map(t => [taskKey(t), t]))
  const flagged = new Set(order)
  for (const key of order) {
    const row = byKey.get(key)
    if (!row) continue
    let current = row
    const seen = new Set([key])
    while (current.parent) {
      const parentKey = taskKey(current, current.parent)
      const parent = byKey.get(parentKey)
      if (!parent || seen.has(parentKey) || flagged.has(parentKey)) break
      seen.add(parentKey)
      current = parent
    }
    if (!current.parent || !byKey.has(taskKey(current, current.parent))) roots.set(key, row)
  }
  return roots
}
