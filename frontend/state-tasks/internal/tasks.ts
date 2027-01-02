import { drainOfflineStops } from './stops.js'
import { useEffect, useRef, useState } from 'react'
import {
  RPC_METHOD,
  type DaemonAutostartResult,
  type Result,
  type TaskCommand,
  type TaskRecord,
  type TaskSyncLogResponse,
  type TaskUnmergePreview,
  type TaskUnmergeRequest,
  type TaskUnmergeResult
} from '@harbor/contracts'
import { foreground, onWake, sharedProtocolClient as client } from '../../protocol-client/index.js'

export type HostedTask = TaskRecord & { host?: string }
type Feed = { id: string; name: string; offline?: boolean }

export function hostedTask(host: string, t: TaskRecord): HostedTask {
  return host ? { ...t, host } : t
}

export const tasks = {
  list: (selected?: string | number, host = '') =>
    client.callHost<TaskRecord[]>(host, RPC_METHOD.TASK_LIST, { compact: true, selected }),
  search: (query: string) =>
    client.callHost<TaskRecord[]>('', RPC_METHOD.TASK_LIST, { compact: true, query }),
  change: (command: TaskCommand, host = ''): Promise<Result<TaskRecord>> =>
    client.callHost<TaskRecord>(host, RPC_METHOD.TASK_CHANGE, command),
  syncLog: (): Promise<Result<TaskSyncLogResponse>> =>
    client.call<TaskSyncLogResponse>(RPC_METHOD.TASK_SYNC_LOG),
  unmergePreview: (req: TaskUnmergeRequest): Promise<Result<TaskUnmergePreview>> =>
    client.call<TaskUnmergePreview>(RPC_METHOD.TASK_UNMERGE_PREVIEW, req),
  unmerge: (req: TaskUnmergeRequest): Promise<Result<TaskUnmergeResult>> =>
    client.call<TaskUnmergeResult>(RPC_METHOD.TASK_UNMERGE, req),
  autostartStatus: (): Promise<Result<DaemonAutostartResult>> =>
    client.call<DaemonAutostartResult>(RPC_METHOD.DAEMON_AUTOSTART, { action: 'status' })
}

/**
 * Single roaming local ledger hook.
 * Always reads from the connected host's unified SQLite roaming ledger (`host = ''`).
 * Pure compute nodes are never polled for personal `task.list`.
 */
export function useTaskList(
  active: boolean,
  selected?: string | number,
  _selectedHost = '',
  hosts: readonly Feed[] = [],
  stopScope = ''
) {
  const [state, setState] = useState<{ rows: HostedTask[]; error?: string; synced?: number } | undefined>()
  const [connState, setConnState] = useState(() => client.getConnectionSnapshot().state)
  const seq = useRef(0)

  useEffect(() => {
    return client.onConnectionState((snap) => setConnState(snap.state))
  }, [])

  const disabledOnHost = useRef(false)

  async function refresh(_host = '') {
    // A timer or write completion may run before React applies the disconnect.
    if (client.getConnectionSnapshot().state !== 'connected') return
    const n = ++seq.current
    const connection = client.getConnectionSnapshot()
    const current = () => n === seq.current && client.getConnectionSnapshot() === connection
    const res = await tasks.list(selected, '')
    if (seq.current !== n) return
    if (!res.ok) {
      if (res.error.code === 'UNAVAILABLE' && res.error.message.includes('Task management is disabled')) {
        disabledOnHost.current = true
        setState({ rows: [], synced: Date.now() })
        return
      }
      setState((old) => ({
        rows: old?.rows ?? [],
        synced: old?.synced,
        error: res.error.message || '读取失败'
      }))
      return false
    }
    disabledOnHost.current = false
    const rows = res.value.map((t) => hostedTask('', { ...t, id: String(t.id) }))
    if (stopScope) {
      await drainOfflineStops(stopScope, rows, current)
      if (!current()) return
    }
    setState({ rows, synced: Date.now() })
  }

  const isConnected = connState === 'connected'

  useEffect(() => {
    if (!active || !isConnected) return
    disabledOnHost.current = false
    let disposed = false
    let pending = false
    let dirty = false
    let woke = false
    const trigger = (allowWhenDisabled = false) => {
      // A task event may overtake a read started before the tab was hidden.
      if (pending && allowWhenDisabled) dirty = true
      if (!foreground() || disposed || (disabledOnHost.current && !allowWhenDisabled)) return
      if (pending) {
        dirty = true
        return
      }
      pending = true
      void refresh('').catch(() => false).then(result => {
        if (woke && result === false) dirty = true
        woke = false
        pending = false
        if (dirty && !disabledOnHost.current) {
          dirty = false
          trigger()
        } else {
          dirty = false
        }
      })
    }
    trigger(true)
    const stopWake = onWake(() => { if (pending) woke = true; else trigger(true) }, () => client.getConnectionSnapshot().state === 'connected')
    const timer = setInterval(() => trigger(false), 120_000)
    const unsubscribe = client.onServerEvent((event) => {
      if (event.kind === 'settings') {
        trigger(true)
        return
      }
      if (event.kind !== 'node') return
      const { topic } = event.payload
      if (!topic || topic === 'tasks' || topic === 'catalog') trigger(true)
    })
    return () => {
      disposed = true
      stopWake()
      unsubscribe()
      clearInterval(timer)
      seq.current += 1
    }
  }, [active, selected, isConnected, stopScope])

  const rows = state?.rows ?? []
  const loadError = state?.error ?? ''

  function applyTask(_host: string, record?: TaskRecord) {
    if (!record || (typeof record.id !== 'string' && typeof record.id !== 'number') || typeof record.title !== 'string') {
      return
    }
    const normalized: HostedTask = hostedTask('', { ...record, id: String(record.id) })
    setState((old) => {
      const prevRows = old?.rows ?? []
      const idx = prevRows.findIndex((r) => String(r.id) === normalized.id)
      const nextRows =
        idx >= 0 ? prevRows.map((r, i) => (i === idx ? normalized : r)) : [normalized, ...prevRows]
      return { rows: nextRows, synced: old?.synced ?? Date.now() }
    })
  }

  function removeTask(_host: string, id: string | number) {
    const key = String(id)
    setState((old) => {
      if (!old) return old
      return { ...old, rows: old.rows.filter((r) => String(r.id) !== key) }
    })
  }

  const stale = (id: string) => {
    if (connState !== 'connected' || Boolean(state?.error)) return true
    if (id) {
      const peer = hosts.find((h) => h.id === id)
      return !peer || Boolean(peer.offline)
    }
    return false
  }
  const disabled = (_id: string) => state?.error === 'Task management is disabled'
  return {
    rows,
    isConnected,
    stale,
    disabled,
    loaded: Boolean(state),
    loadError,
    refresh,
    applyTask,
    removeTask
  }
}
