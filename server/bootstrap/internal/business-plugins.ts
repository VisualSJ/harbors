import { matchesTurn } from './execution-port.js'
import type { IEventBus } from '@harbor/contracts'
import {
  requiresExecution, needsExecutionOwner, needsTaskOwner, taskGuidance, taskSnapshot,
  type createTaskService, type WorkerService
} from '@harbor/core'
import { createBusinessRuntime, type BusinessId } from './business-runtime.js'
import { createWorkerNotifications } from './worker-notifications.js'

interface Services {
  interactions?: ReturnType<typeof import('@harbor/core').createInteractions>
  tasks?: ReturnType<typeof createTaskService>
  workers: WorkerService
  eventBus: IEventBus
  hasLiveExecution(): boolean
  recoverWorkers?(): void
  queue: Omit<Parameters<typeof createWorkerNotifications>[0], 'workers' | 'eventBus' | 'task'>
}

// Trusted composition only. A signed Bot service is still just a Bot service.
export function createBusinessPlugins(
  { interactions, tasks, workers, eventBus, hasLiveExecution, queue, recoverWorkers }: Services,
  enabled: readonly BusinessId[] = ['task', 'bot']
) {
  let notifications: ReturnType<typeof createWorkerNotifications> | undefined
  const linked = new Set<string>()
  let claimed = !recoverWorkers
  const runtime = createBusinessRuntime([
    {
      id: 'task',
      activate(scope) {
        if (!tasks) throw Error('Task service unavailable')
        scope.provide('task.manage', 1)
        scope.guard(() => {
          tasks.handoff()
          if (tasks.list().some(needsTaskOwner)) throw Error('Task execution or review still needs its owner')
          workers.assertIdle(true)
          notifications?.assertIdle(true)
        })
        scope.context(id => {
          const task = tasks.context({ session: id, action: 'read' }).task
          const previous = linked.has(id)
          if (task && !task.archived) linked.add(id)
          else linked.delete(id)
          const session = queue.session(id)
          const guidance = session?.botId && !session.createdBySessionId ? taskGuidance(linked.has(id)) : ''
          return guidance + taskSnapshot(task, previous)
        })
      }
    },
    {
      id: 'bot',
      activate(scope) {
        const owner = createWorkerNotifications({
          ...queue, workers, eventBus, task: id => {
            const state = runtime.available('task') ? tasks?.notificationReady(id) : undefined
            return interactions?.pending(id) ? { binding: state?.binding ?? '', paused: true, retired: false } : state
          }
        })
        notifications = owner
        scope.cleanup(() => {
          notifications = undefined
          owner.close()
        })
        scope.provide('bot.execute', 1)
        scope.guard(() => {
          tasks?.handoff()
          if (hasLiveExecution()) throw Error('Bot session still active or waiting for input')
          owner.assertIdle()
          workers.assertIdle()
          if (tasks?.list().some(needsExecutionOwner))
            throw Error('Task execution still needs orchestration')
        })
        scope.cleanup(eventBus.subscribe(event => {
          if (!claimed || !tasks || !runtime.available('task') || event.kind !== 'agent') return
          const { sessionId, event: fact, seq } = event.payload
          if (fact.type === 'turn.finished' && fact.outcome !== 'completed' &&
              matchesTurn(queue.storage.latestAgentEvent(sessionId, 'turn.started'), event.payload))
            tasks.stopContinuation(sessionId, fact.outcome)
          if (fact.type === 'turn.started' && !fact.workerNotice && (fact.userPrompt || fact.attachments?.length))
            tasks.workerTurn(sessionId, seq, true)
          if (fact.type === 'turn.started' && fact.workerNotice) {
            const notice = fact.workerNotice
            if (notice.dispatchId) {
              const dispatch = workers.get(notice.dispatchId)
              if (!dispatch?.taskId || dispatch.parentSessionId !== sessionId ||
                  dispatch.workerSessionId !== notice.worker ||
                  dispatch.taskBinding !== tasks.notificationState(sessionId).binding ||
                  workers.latest(notice.worker)?.dispatchId !== notice.dispatchId ||
                  (notice.outcome !== 'waiting_input' && notice.seq !== dispatch.endSeq)) return
            }
            tasks.workerTurn(sessionId, seq)
          }
        }))
        scope.job('scheduler', () => {
          if (runtime.supports('task.manage', 1)) tasks?.tick()
        })
        scope.job('reports', owner.tick)
      }
    }
  ])
  try {
    for (const id of enabled) runtime.setEnabled(id, true)
  } catch (error) {
    runtime.close()
    throw error
  }
  // Construction does not grant ownership. A cold standby cannot mutate live
  // claims. A disabled owner waits until the enable commit has succeeded.
  function ensureReady() {
    if (!claimed) throw Error('Business ownership pending')
    if (recoverWorkers && runtime.available('bot')) {
      recoverWorkers()
      recoverWorkers = undefined
    }
  }
  // Admission is synchronous with shutdown checks. Retain the lease across async sends.
  function admit(method: string, params: Record<string, unknown>) {
    if (!claimed) throw Error('Business ownership pending')
    const task = method.startsWith('task.')
    if (task && !runtime.supports('task.manage', 1)) throw Error('Task management is disabled')
    const approving = method === 'agent.approve' && params.decision === 'allow'
    const interaction = method === 'session.request' || method === 'session.respond'
    const session = (interaction || method === 'agent.sendTurn' || method === 'worker.send' || approving) &&
      typeof params.sessionId === 'string' ? queue.session(params.sessionId) : undefined
    const stop = params.interrupt === true && typeof params.content === 'string' && !params.content.trim()
    const execution = method.startsWith('bot.') || method.startsWith('worker.') ||
      (method === 'agent.create' && (params.createdBySessionId !== undefined || params.botId !== undefined)) ||
      ((interaction || method === 'agent.sendTurn') && !stop && !!(session?.botId || session?.createdBySessionId || params.fromBotSession)) ||
      (approving && !!(session?.botId || session?.createdBySessionId)) ||
      (method === 'memory.manage' && !!params.bot) ||
      (method === 'task.change' && requiresExecution(params, () => tasks?.list() ?? []))
    if (execution) ensureReady()
    if (execution && !runtime.supports('bot.execute', 1)) throw Error('Orchestration unavailable. No work queued.')
    if (!task && !execution) return
    // Retain the original task authority for a linked parent even when a
    // caller explicitly omits the task ID. Independent chats remain available.
    // worker.start and worker.send delegate directly to Agent handlers, without
    // passing through RPC admission again. Resolve the same parent here.
    const createdBy = method === 'worker.start'
      ? (typeof params.fromBotSession === 'string' && params.fromBotSession.trim() ? params.fromBotSession : params.parentSessionId)
      : method === 'agent.create' ? params.createdBySessionId : undefined
    const parent = typeof createdBy === 'string' ? createdBy
      : session?.createdBySessionId ?? (session?.botId ? session.sessionId : undefined)
    const bound = !!parent && !!tasks?.notificationState(parent).binding
    if (bound && !runtime.available('task')) throw Error('Task management is disabled')
    const releaseTask = task || bound ? runtime.acquire('task.manage', 1) : undefined
    const releaseBot = execution ? runtime.acquire('bot.execute', 1) : undefined
    return () => { releaseBot?.(); releaseTask?.() }
  }
  return {
    claim() { claimed = true; ensureReady() },
    acquireExecution() { ensureReady(); return runtime.acquire('bot.execute', 1) },
    setEnabled: runtime.setEnabled, available: runtime.available,
    tick() {
      if (!claimed) return
      try { ensureReady() } catch (error) { console.error('Worker recovery failed', error); return }
      runtime.tick()
    },
    close: runtime.close, admit,
    context(id: string) {
      if (!runtime.available('task') && linked.delete(id)) return taskSnapshot(undefined, true)
      return runtime.context(id)
    },
    notifications: {
      watch(worker: string, parent: string, after: number) { notifications?.watch(worker, parent, after) },
      acknowledge(worker: string, parent: string, seq: number) { notifications?.acknowledge(worker, parent, seq) }
    }
  }
}
