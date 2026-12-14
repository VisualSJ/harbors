import { useEffect, useRef, useState } from 'react'
import {
  RPC_METHOD, type TaskCommand, type TaskContext, type TaskContextRequest,
  type TaskDelivery, type TaskRecord
} from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

type Source = { id: number; version?: number }

export const tasks = {
  list: (selected?: number) => client.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { compact: true, selected }),
  change: (command: TaskCommand) => client.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, command),
  context: (request: TaskContextRequest) => client.call<TaskContext>(RPC_METHOD.TASK_CONTEXT, request),
  asset: (source: Source & { ref: string }) =>
    client.call<{ data: string; mime: string }>(RPC_METHOD.TASK_ASSET, source),
  material: (source: Source & { file?: string }) =>
    client.call<TaskDelivery | null>(RPC_METHOD.TASK_MATERIAL, source),
  summary: (sessionId: string) =>
    client.call<{ assistantReply: string }>(RPC_METHOD.AGENT_READ_SUMMARY, { sessionId })
}

export function useTaskList(active: boolean, selected?: number) {
  const [loaded, setLoaded] = useState(false)
  const [rows, setRows] = useState<TaskRecord[]>([])
  const [loadError, setLoadError] = useState('')
  const seq = useRef(0)
  async function refresh() {
    const n = ++seq.current
    const res = await tasks.list(selected)
    if (n !== seq.current) return
    setLoadError(res.ok ? '' : res.error.message)
    if (res.ok) {
      setRows(res.value)
      setLoaded(true)
    }
  }
  useEffect(() => {
    if (!active) return
    void refresh()
    const timer = setInterval(() => void refresh(), 4000)
    return () => {
      clearInterval(timer)
      seq.current++
    }
  }, [active, selected])
  return { rows, loaded, loadError, refresh }
}

export function useTaskContext(session: string, busy: boolean) {
  const [unsupported, setUnsupported] = useState(false)
  const [context, setContext] = useState<TaskContext>({})
  useEffect(() => {
    if (busy) return
    let live = true
    async function read() {
      const result = await tasks.context({
        action: 'read',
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
  }, [session, busy])

  return { context, setContext, unsupported }
}
