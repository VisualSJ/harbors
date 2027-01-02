import { randomUuid, taskExecutionSessionId, type TaskRecord } from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'
import { tasks, type HostedTask } from './tasks.js'

// Persist only correlation metadata, never task content. A lost receipt requires
// an explicit check of the linked chat, never a replay on mount or reconnect.
interface Receipt {
  id: string
  session: string
  version: number
  accepted: boolean
}
const active = new Set<string>()
const memory = new Map<string, Receipt>()
const keyFor = (scope: string, task: HostedTask) =>
  'harbor.taskDelivery.' + JSON.stringify([scope, task.host ?? '', task.id])

function read(key: string): Receipt | undefined {
  if (memory.has(key)) return memory.get(key)
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (typeof value?.id === 'string' && typeof value.session === 'string' &&
        Number.isSafeInteger(value.version) && typeof value.accepted === 'boolean') return value
  } catch { /* Storage may be disabled. */ }
}

function save(key: string, value?: Receipt) {
  try {
    if (value) localStorage.setItem(key, JSON.stringify(value))
    else localStorage.removeItem(key)
    memory.delete(key)
  } catch {
    if (value) memory.set(key, value)
    else memory.delete(key)
  }
  window.dispatchEvent(new Event('harbor-task-receipt'))
}

export function taskReceipt(scope: string, task: HostedTask) {
  const key = keyFor(scope, task)
  if (active.has(key)) return
  const local = read(key)
  const pending = task.pendingDelivery
  if (!pending || pending.id === local?.id) return local
  return { id: pending.id, session: pending.sessionId, version: task.version, accepted: false }
}

type Outcome = { updated?: TaskRecord; error?: string; verify?: boolean }

export async function deliverTask(scope: string, task: HostedTask,
  action: { session: string; content: string } | { checked: string; advance: boolean }
): Promise<Outcome> {
  const key = keyFor(scope, task)
  const connection = client.getConnectionSnapshot()
  async function run(): Promise<Outcome> {
    if (active.has(key) || connection !== client.getConnectionSnapshot()) return { verify: true }
    const prior = taskReceipt(scope, task)
    if ('checked' in action) {
      if (!prior || prior.id !== action.checked) return { verify: true }
      if (!task.pendingDelivery) {
        // A different browser may already have resolved this receipt.
        save(key)
        return {}
      }
    } else if (prior) return { verify: true }
    const receipt = prior ?? { id: randomUuid(), session: 'session' in action ? action.session : '',
      version: task.version, accepted: false }
    if (!task.sessionIds?.includes(receipt.session) && task.sessionId !== receipt.session) return { verify: true }
    let version = task.version
    const owner = taskExecutionSessionId(task)
    function change(phase: 'reserve' | 'confirm' | 'release') {
      return tasks.change({ action: 'start', id: task.id, version, sessionId: receipt.session,
        delivery: { id: receipt.id, phase, ...(owner && owner !== receipt.session ? { handoffFrom: owner } : {}) }
      }, task.host)
    }
    active.add(key)
    try {
      let error: string | undefined
      if ('session' in action) {
        const reserved = await change('reserve')
        if (!reserved.ok) return { error: reserved.error.message }
        if (reserved.value.pendingDelivery?.id !== receipt.id) return { verify: true }
        version = reserved.value.version
        save(key, receipt)
        if (connection !== client.getConnectionSnapshot()) return { verify: true }
        const sent = await client.sendAgentTurn(action.session, action.content, {
          clientMessageId: 'task:' + task.id + ':' + task.version
        })
        if (!sent.ok) {
          if (['TIMEOUT', 'OUTCOME_UNKNOWN', 'UNAVAILABLE', 'CANCELLED'].includes(sent.error.code)) return { verify: true }
          error = sent.error.message
        } else save(key, { ...receipt, accepted: true })
      }
      if (connection !== client.getConnectionSnapshot()) return { verify: true }
      const result = await change(error !== undefined || ('checked' in action && !action.advance) ? 'release' : 'confirm')
      if (!result.ok) return { verify: true, error: result.error.message }
      save(key)
      return { updated: result.value, error }
    } catch {
      return { verify: true }
    } finally {
      active.delete(key)
      window.dispatchEvent(new Event('harbor-task-receipt'))
    }
  }
  if (!navigator.locks?.request) return run()
  try {
    return await navigator.locks.request(key, { ifAvailable: true }, lock => lock ? run() : { verify: true })
  } catch {
    return { verify: true }
  }
}
