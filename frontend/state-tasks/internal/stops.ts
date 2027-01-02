import { RPC_METHOD, taskExecutionSessionId, type TaskRecord } from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

type Action = 'pauseTask' | 'cancel'
const key = (scope: string, id: string) => 'harbor.taskStop.' + JSON.stringify([scope, id])
const identity = (t: TaskRecord) => JSON.stringify([
  t.version, taskExecutionSessionId(t), t.activeLaunchId, t.pendingDelivery?.id, t.activeCycleRunId
])

export function offlineStop(scope: string, task: TaskRecord) {
  if (!scope) return
  try {
    const raw = localStorage.getItem(key(scope, task.id))
    if (!raw) return
    const data = JSON.parse(raw)
    if (data.action === 'pauseTask' || data.action === 'cancel') {
      return { action: data.action as Action, matches: identity(task) === data.identity, raw }
    }
  } catch { /* Storage denied or corrupt. */ }
}

export function rememberStop(scope: string, task: TaskRecord, action?: Action) {
  if (!scope) return false
  try {
    const name = key(scope, task.id)
    if (action) localStorage.setItem(name, JSON.stringify({ action, identity: identity(task) }))
    else localStorage.removeItem(name)
    window.dispatchEvent(new Event('harbor-task-receipt'))
    return true
  } catch { return false }
}

// Reconcile only against a fresh list from the same connection. Never advance a
// stale stop across a handoff or an intervening resume, even on reconnect.
export async function drainOfflineStops(scope: string, rows: TaskRecord[], current: () => boolean) {
  for (const [index, task] of rows.entries()) {
    const pending = offlineStop(scope, task)
    if (!pending || !current()) continue
    const { action } = pending
    if (task.status !== 'cancelled' && !(task.status === 'paused' && action === 'pauseTask')) {
      if (!pending.matches || task.archived || task.status === 'done') continue
      const result = await client.callHost<TaskRecord>('', RPC_METHOD.TASK_CHANGE, {
        action, id: task.id, version: task.version
      })
      if (!current() || !result.ok || result.value.id !== task.id ||
          result.value.status !== (action === 'pauseTask' ? 'paused' : 'cancelled')) continue
      rows[index] = result.value
    }
    if (offlineStop(scope, task)?.raw === pending.raw) rememberStop(scope, task)
  }
}
