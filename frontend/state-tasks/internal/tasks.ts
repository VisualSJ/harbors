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
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

export type HostedTask = TaskRecord & { host?: string }
type Feed = { id: string; name: string; offline?: boolean }

export function hostedTask(host: string, t: TaskRecord): HostedTask {
  return host ? { ...t, host } : t
}

export const tasks = {
  list: (selected?: string | number, host = '') =>
    client.callHost<TaskRecord[]>(host, RPC_METHOD.TASK_LIST, { compact: true, selected }),
  change: (command: TaskCommand, host = ''): Promise<Result<TaskRecord>> =>
    client.callHost<TaskRecord>(host, RPC_METHOD.TASK_CHANGE, command),
  syncLog: (): Promise<Result<TaskSyncLogResponse>> =>
    client.call<TaskSyncLogResponse>(RPC_METHOD.TASK_SYNC_LOG),
  unmergePreview: (req: TaskUnmergeRequest): Promise<Result<TaskUnmergePreview>> =>
    client.call<TaskUnmergePreview>(RPC_METHOD.TASK_UNMERGE_PREVIEW, req),
  unmerge: (req: TaskUnmergeRequest): Promise<Result<TaskUnmergeResult>> =>
    client.call<TaskUnmergeResult>(RPC_METHOD.TASK_UNMERGE, req),
  autostartStatus: (): Promise<Result<DaemonAutostartResult>> =>
    client.call<DaemonAutostartResult>(RPC_METHOD.DAEMON_AUTOSTART, { action: 'status' }),
  sendToSession: (sessionId: string, content: string): Promise<Result<unknown>> =>
    client.sendAgentTurn(sessionId, content)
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
  hosts: readonly Feed[] = []
) {
  const [state, setState] = useState<{ rows: HostedTask[]; error?: string; synced?: number } | undefined>()
  const [connState, setConnState] = useState(() => client.getConnectionSnapshot().state)
  const seq = useRef(0)
  const initialLoadedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    return client.onConnectionState((snap) => setConnState(snap.state))
  }, [])

  async function refresh(_host = '') {
    const n = ++seq.current
    const res = await tasks.list(selected, '')
    if (seq.current !== n) return
    try {
      if (!res.ok) throw Error(res.error.message)
      const rows = res.value.map((t) => hostedTask('', { ...t, id: String(t.id) }))
      setState({ rows, synced: Date.now() })
    } catch (e) {
      setState((old) => ({
        rows: old?.rows ?? [],
        synced: old?.synced,
        error: e instanceof Error ? e.message : '读取失败'
      }))
    }
  }

  const isConnected = connState === 'connected'

  useEffect(() => {
    if (!active) {
      initialLoadedKeyRef.current = null
      return
    }
    const selectionKey = String(selected ?? '')
    let pending = false
    let dirty = false
    const trigger = () => {
      if (pending) {
        dirty = true
        return
      }
      pending = true
      void refresh('').finally(() => {
        pending = false
        if (dirty) {
          dirty = false
          trigger()
        }
      })
    }
    if (!isConnected) {
      if (initialLoadedKeyRef.current !== selectionKey) {
        initialLoadedKeyRef.current = selectionKey
        trigger()
      }
      return () => {
        dirty = false
        seq.current += 1
      }
    }
    initialLoadedKeyRef.current = selectionKey
    trigger()
    const timer = setInterval(trigger, 4000)
    const unsubscribe = client.onServerEvent((event) => {
      if (event.kind !== 'node') return
      const { topic } = event.payload
      if (!topic || topic === 'tasks') trigger()
    })
    return () => {
      dirty = false
      unsubscribe()
      clearInterval(timer)
      seq.current += 1
    }
  }, [active, selected, isConnected])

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
    stale,
    disabled,
    loaded: Boolean(state),
    loadError,
    refresh,
    applyTask,
    removeTask
  }
}
