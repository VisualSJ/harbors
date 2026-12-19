import { useEffect, useRef, useState } from 'react'
import {
  RPC_METHOD,
  type Result,
  type TaskCommand,
  type TaskRecord
} from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

export type HostedTask = TaskRecord & { host?: string }
type Feed = { id: string; name: string; offline?: boolean }

export function hostedTask(host: string, t: TaskRecord): HostedTask {
  return host ? { ...t, host } : t
}

export const tasks = {
  list: (selected?: number, host = '') =>
    client.callHost<TaskRecord[]>(host, RPC_METHOD.TASK_LIST, { compact: true, selected }),
  change: (command: TaskCommand, host = ''): Promise<Result<TaskRecord>> =>
    client.callHost<TaskRecord>(host, RPC_METHOD.TASK_CHANGE, command)
}

export function useTaskList(
  active: boolean,
  selected?: number,
  selectedHost = '',
  hosts: readonly Feed[] = []
) {
  const [results, setResults] = useState<Record<string, { rows: HostedTask[]; error?: string; synced?: number }>>({})
  const seq = useRef(new Map<string, number>())
  const full = hosts.filter(h => !h.offline).map(h => h.id)
  const allowed = ['', ...hosts.map(h => h.id)]
  const key = JSON.stringify([full, allowed])
  async function refresh(host = selectedHost) {
    if (host && !full.includes(host)) return
    const n = (seq.current.get(host) ?? 0) + 1
    seq.current.set(host, n)
    const res = await tasks.list(host === selectedHost ? selected : undefined, host)
    if (seq.current.get(host) !== n) return
    try {
      if (!res.ok) throw Error(res.error.message)
      const rows = res.value.map((t) => hostedTask(host, t))
      setResults((old) => ({ ...old, [host]: { rows, synced: Date.now() } }))
    } catch (e) {
      setResults((old) => ({
        ...old,
        [host]: { rows: old[host]?.rows ?? [], synced: old[host]?.synced, error: e instanceof Error ? e.message : '读取失败' }
      }))
    }
  }
  useEffect(() => {
    const ids = ['', ...full]
    setResults((old) => Object.fromEntries(Object.entries(old).filter(([id]) => allowed.includes(id))))
    if (!active) return
    const pending = new Set<string>()
    const dirty = new Set<string>()
    const update = (targets: string[]) =>
      targets.forEach((id) => {
        if (pending.has(id)) { dirty.add(id); return }
        pending.add(id)
        void refresh(id).finally(() => {
          pending.delete(id)
          if (dirty.delete(id)) update([id])
        })
      })
    update(ids)
    const timer = setInterval(() => update(['']), 4000)
    const fallback = setInterval(() => update(full), 30000)
    const unsubscribe = client.onServerEvent((event) => {
      if (event.kind !== 'node') return
      const { host, topic } = event.payload
      if (!topic || topic === 'tasks') update(host ? [host] : full)
    })
    return () => {
      dirty.clear()
      unsubscribe()
      clearInterval(fallback)
      clearInterval(timer)
      for (const id of ids) seq.current.set(id, (seq.current.get(id) ?? 0) + 1)
    }
  }, [active, selected, selectedHost, key])
  const rows = [...(results['']?.rows ?? []), ...hosts.flatMap((h) => results[h.id]?.rows ?? [])]
  const loadError = [
    results['']?.error,
    ...hosts.map(h => {
      const last = results[h.id]
      if (h.offline && !last?.synced) return
      const reason = h.offline ? '已离线' : last?.error
      if (reason) return h.name + ' · ' + reason + (last?.synced ? ' · 上次同步 ' + new Date(last.synced).toLocaleTimeString() : '')
    })
  ]
    .filter(Boolean)
    .join(' · ')
  function applyTask(host: string, record?: TaskRecord) {
    if (!record || typeof record.id !== 'number' || typeof record.title !== 'string') return
    const nextRow = hostedTask(host, record)
    setResults((old) => {
      const current = old[host]
      const prevRows = current?.rows ?? []
      const idx = prevRows.findIndex((r) => r.id === record.id)
      const nextRows =
        idx >= 0
          ? prevRows.map((r, i) => (i === idx ? nextRow : r))
          : [nextRow, ...prevRows]
      return {
        ...old,
        [host]: { rows: nextRows, synced: current?.synced ?? Date.now() }
      }
    })
  }
  function removeTask(host: string, id: number) {
    setResults((old) => {
      const current = old[host]
      if (!current) return old
      return {
        ...old,
        [host]: { ...current, rows: current.rows.filter((r) => r.id !== id) }
      }
    })
  }
  const stale = (id: string) => !!results[id]?.error || !!hosts.find(h => h.id === id)?.offline
  const disabled = (id: string) => results[id]?.error === 'Task management is disabled'
  return { rows, stale, disabled, loaded: !!results[''] || !!rows.length, loadError, refresh, applyTask, removeTask }
}
