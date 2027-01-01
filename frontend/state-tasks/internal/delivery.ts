import { randomUuid, type TaskRecord } from '@harbor/contracts'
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
  return active.has(key) ? undefined : read(key)
}

type Outcome = { updated?: TaskRecord; error?: string; verify?: boolean }

export async function deliverTask(scope: string, task: HostedTask,
  action: { session: string; content: string } | { checked: string; advance: boolean }
): Promise<Outcome> {
  const key = keyFor(scope, task)
  const connection = client.getConnectionSnapshot()
  async function run(): Promise<Outcome> {
    if (active.has(key) || connection !== client.getConnectionSnapshot()) return { verify: true }
    const prior = read(key)
    if ('checked' in action) {
      if (prior?.id !== action.checked) return { verify: true }
      if (action.advance && !task.sessionIds?.includes(prior.session) && task.sessionId !== prior.session) {
        return { verify: true }
      }
      if (!action.advance) {
        save(key)
        return {}
      }
    } else if (prior) return { verify: true }
    active.add(key)
    try {
      if ('session' in action) {
        // Two browsers can submit the same pending revision to the same chat.
        // The supervisor deduplicates recent client IDs within that session.
        const id = task.status === 'todo' ? 'task:' + task.id + ':' + task.version : randomUuid()
        const receipt = { id: randomUuid(), session: action.session, version: task.version, accepted: false }
        save(key, receipt)
        const sent = await client.sendAgentTurn(action.session, action.content, { clientMessageId: id })
        if (!sent.ok) {
          if (['TIMEOUT', 'OUTCOME_UNKNOWN', 'UNAVAILABLE', 'CANCELLED'].includes(sent.error.code)) return { verify: true }
          save(key)
          return { error: sent.error.message }
        }
        save(key, { ...receipt, accepted: true })
      }
      if (task.status !== 'todo') {
        save(key)
        return {}
      }
      // Never promote a newer revision or a different host after awaiting the send.
      if (connection !== client.getConnectionSnapshot() || task.schedule || task.launchError ||
          task.archived || !(task.sessionIds?.length || task.sessionId)) return { verify: true }
      const result = await tasks.change({ action: 'start', id: task.id, version: task.version }, task.host)
      if (!result.ok) return { verify: true, error: result.error.message }
      save(key)
      return { updated: result.value }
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
