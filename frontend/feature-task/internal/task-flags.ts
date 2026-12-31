import { useLayoutEffect, useState } from 'react'
import type { HostedTask } from '../../state-tasks/index.js'
import { taskKey } from './task-planning.js'

function readFlags(key?: string): string[] {
  if (!key) return []
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? [...new Set(value.filter((k): k is string => typeof k === 'string'))] : []
  } catch {
    return []
  }
}

// Keep unavailable hosts' flags. Only a known terminal task retires its flag.
export function useTaskFlags(storageKey: string | undefined, rows: readonly HostedTask[]) {
  const key = storageKey && storageKey + '.flagged'
  const [state, setState] = useState(() => ({ key, order: readFlags(key) }))
  const order = state.key === key ? state.order : readFlags(key)
  function save(next: string[]) {
    setState({ key, order: next })
    if (!key) return
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      // Restricted storage still permits in-memory flagging.
    }
  }
  useLayoutEffect(() => {
    if (order.length === 0 && state.key === key) return
    const terminal = new Set(rows.filter(t => t.archived || t.status === 'done' || t.status === 'cancelled')
      .map(t => taskKey(t)))
    const next = order.filter(k => !terminal.has(k))
    if (next.length !== order.length) save(next)
    else if (state.key !== key) setState({ key, order })
  }, [key, state, rows])
  return {
    order,
    toggle(id: string) {
      save(order.includes(id) ? order.filter(k => k !== id) : [...order, id])
    },
    move(from: string, to: string) {
      const start = order.indexOf(from)
      const end = order.indexOf(to)
      if (start < 0 || end < 0 || start === end) return
      const next = order.slice()
      next.splice(start, 1)
      next.splice(end, 0, from)
      save(next)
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
