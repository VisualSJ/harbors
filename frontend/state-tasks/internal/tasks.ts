import { useEffect, useRef, useState } from 'react'
import {
  RPC_METHOD,
  hostKey,
  onHostId,
  resourceHost,
  err,
  createHarborError,
  type Result,
  type TaskCommand,
  type TaskContext,
  type TaskContextRequest,
  type TaskDelivery,
  type TaskRecord
} from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

type Source = { id: number; version?: number; host?: string }
export type HostedTask = TaskRecord & { host?: string }
type Feed = { id: string; name: string; offline?: boolean }

export function hostedTask(host: string, t: TaskRecord): HostedTask {
  if (!host) return t
  const key = (id: string) => hostKey(host, id)
  return {
    ...t,
    host,
    bot: key(t.bot),
    actionSession: t.actionSession && key(t.actionSession),
    project: key(t.project),
    linked: t.linked?.map(key),
    continuation: t.continuation && { ...t.continuation, session: key(t.continuation.session) },
    runs: t.runs.map((r) => ({ ...r, bot: key(r.bot), session: r.session && key(r.session) })),
    history: t.history.map((h) => ({
      ...h,
      session: h.session && key(h.session),
      worker: h.worker && key(h.worker)
    })),
    workerRuns: t.workerRuns?.map((r) => ({ ...r, worker: key(r.worker) }))
  }
}

export const tasks = {
  list: (selected?: number, host = '') =>
    client.callHost<TaskRecord[]>(host, RPC_METHOD.TASK_LIST, { compact: true, selected }),
  async change(command: TaskCommand, host = ''): Promise<Result<{ id?: number }>> {
    let fields = command.fields
    try {
      if (command.session || command.worker) command = {
        ...command,
        session: command.session && onHostId(host, command.session),
        worker: command.worker && onHostId(host, command.worker)
      }
      if (fields)
        fields = {
          ...fields,
          bot: fields.bot && onHostId(host, fields.bot),
          project: fields.project && onHostId(host, fields.project)
        }
    } catch {
      return err(createHarborError('INVALID_ARGUMENT', '项目和执行 Bot 必须在同一台主机'))
    }
    return client.callHost<TaskRecord>(host, RPC_METHOD.TASK_CHANGE, { ...command, fields })
  },
  resolveWorker: (worker: string, dispatchId: string) => {
    const host = resourceHost(worker)
    return client.callHost(host, RPC_METHOD.WORKER_RESOLVE, {
      sessionId: onHostId(host, worker), dispatchId, confirm: true
    })
  },
  context: (request: TaskContextRequest) => {
    const host = resourceHost(request.session)
    return client.callHost<TaskContext>(host, RPC_METHOD.TASK_CONTEXT, {
      ...request,
      session: onHostId(host, request.session)
    })
  },
  async asset({ host = '', ...source }: Source & { ref: string }): Promise<Result<{ data:string; mime:string }>> {
    if (!host) return client.call(RPC_METHOD.TASK_ASSET,source)
    let data = ''
    for (;;) {
      const res = await client.callHost<{data:string;mime:string;size?:number}>(host, RPC_METHOD.TASK_ASSET, {
        ...source, offset:data.length
      })
      if (!res.ok) return res
      const part = res.value
      // Older peers return a complete response without size.
      if (part.size === undefined && !data) return res
      data += part.data
      if (!part.data || !part.size || data.length > part.size || part.size > 5600000)
        return err(createHarborError('UNAVAILABLE','附件传输中断'))
      if (data.length === part.size) return {ok:true,value:{data,mime:part.mime}}
    }
  },
  material: ({ host = '', ...source }: Source & { file?: string }) =>
    client.callHost<TaskDelivery | null>(host, RPC_METHOD.TASK_MATERIAL, source),
  summary: (sessionId: string) =>
    client.call<{ assistantReply: string }>(RPC_METHOD.AGENT_READ_SUMMARY, { sessionId })
}

export function useTaskList(
  active: boolean,
  selected?: number,
  selectedHost = '',
  hosts: readonly Feed[] = []
) {
  const [results, setResults] = useState<Record<string, { rows: HostedTask[]; paused?: boolean; error?: string; synced?: number }>>({})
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
      // Query only the selected task's host. Never infer a peer's capability
      // from the local plugin setting or from an empty Bot catalog.
      const bound = host === selectedHost && rows.some(row => row.id === selected && row.bot)
      const catalog = bound ? await client.callHost(host, RPC_METHOD.BOT_LIST, {}) : undefined
      if (seq.current.get(host) !== n) return
      const paused = catalog?.ok === false && catalog.error.code === 'UNAVAILABLE' &&
        catalog.error.message === 'Orchestration unavailable. No work queued.'
      setResults((old) => ({ ...old, [host]: { rows, paused, synced: Date.now() } }))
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
      if (!topic || topic === 'tasks' || (topic === 'catalog' && selected !== undefined)) update(host ? [host] : full)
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
  const stale = (id: string) => !!results[id]?.error || !!hosts.find(h => h.id === id)?.offline
  const disabled = (id: string) => results[id]?.error === 'Task management is disabled'
  return { rows, stale, disabled, orchestrationPaused: results[selectedHost]?.paused, loaded: !!results[''] || !!rows.length, loadError, refresh }
}

export function useTaskContext(session: string, busy: boolean, action: 'read' | 'proposal' = 'read') {
  const [unsupported, setUnsupported] = useState(false)
  const [context, setContext] = useState<TaskContext>({})
  useEffect(() => {
    if (busy) return
    let live = true
    async function read() {
      const result = await tasks.context({
        action,
        session
      })
      if (!live) return
      if (result.ok) {
        setContext(result.value)
        setUnsupported(false)
      } else if (result.error.code === 'NOT_FOUND') {
        setUnsupported(true)
        clearInterval(timer)
      }
    }
    void read()
    const timer = setInterval(() => void read(), 4000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [session, busy, action])

  return { context, setContext, unsupported }
}
