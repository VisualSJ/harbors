import { DelegateStartRejected } from '../../nodes/index.js'
import { createUncertainBackoff } from './remote-reconcile.js'
import {
  hostKey,
  onHostId,
  resourceHost,
  sanitizeLogArg,
  taskReservedSessionId,
  type IEventBus,
  type NodeDelegateResult,
  type PermissionTier,
  type Result,
  type TaskSessionSnapshot
} from '@harbor/contracts'
import {
  buildTaskPromptContext,
  formatTaskPrompt,
  type createTaskService,
  type WorkerService
} from '@harbor/core'
import { createBusinessRuntime, type BusinessId } from './business-runtime.js'
import { createWorkerNotifications } from './worker-notifications.js'

export function remoteTaskLaunch(result: NodeDelegateResult, reserved: string, botId: string): RemoteLaunch {
  if (result.sessionId !== reserved || result.botId !== botId || result.sessionState === 'missing' ||
      (!result.sessionState && result.status === 'failed')) {
    throw Error('远端任务会话尚未核实')
  }
  const states = {
    running: 'running', waiting_input: 'waiting_input', waiting_approval: 'waiting_approval',
    completed: 'idle', interrupted: 'exited', failed: 'error'
  } as const
  return {
    sessionId: reserved,
    lastState: result.sessionState === 'archived' ? 'exited' : states[result.status]
  }
}

interface RemoteLaunch {
  readonly sessionId: string
  readonly hostName?: string
  readonly lastState?: TaskSessionSnapshot['lastState']
}

export interface TaskBotLauncher {
  probeRemoteConversation?(hostId: string, botId: string, reservedSessionId: string): Promise<RemoteLaunch | null>
  readonly maxRunning?: number
  localNodeId?(): string
  isLedgerPeer?(hostId: string): boolean
  isPeerOnline?(hostId: string): boolean
  peerName?(hostId: string): string | undefined
  hasBot(botId: string): boolean
  resolveBotSafetyCeiling?(botId: string): PermissionTier
  isSessionRunning(sessionId: string): boolean
  readSessionPreview?(sessionId: string): string | undefined
  cleanupSession?(sessionId: string): Promise<void> | void
  startConversation(
    botId: string,
    title: string,
    prompt: string,
    options?: { readonly safetyMode?: PermissionTier; readonly nativeLaunchMode?: { readonly agent: string; readonly value: string } }
  ): Promise<{ readonly sessionId: string; kickoff(): Promise<Result<void>> } | null>
  startRemoteConversation?(
    hostId: string,
    botId: string,
    reservedSessionId: string,
    title: string,
    prompt: string,
    options?: { readonly safetyMode?: PermissionTier; readonly nativeLaunchMode?: { readonly agent: string; readonly value: string }; readonly personalOwner?: boolean }
  ): Promise<RemoteLaunch | null>
}

interface Services {
  tasks?: ReturnType<typeof createTaskService>
  taskLauncher?: TaskBotLauncher
  workers: WorkerService
  eventBus: IEventBus
  hasLiveExecution(): boolean
  recoverWorkers?(): void
  queue: Omit<Parameters<typeof createWorkerNotifications>[0], 'workers' | 'eventBus' | 'paused'>
}

// Trusted composition only. The optional task board never injects context into
// conversations or locks sessions; when assigned to a Bot, it only starts a 100%
// ordinary native Bot conversation with the task title/description as first prompt.
export function createBusinessPlugins(
  { tasks, taskLauncher, workers, eventBus, hasLiveExecution, queue, recoverWorkers }: Services,
  enabled: readonly BusinessId[] = ['task', 'bot']
) {
  let notifications: ReturnType<typeof createWorkerNotifications> | undefined
  let claimed = !recoverWorkers
  const backoff = createUncertainBackoff()
  const launchingTasks = new Set<string>()

  async function sendInitialPrompt(id: string, sessionId: string, send: () => Promise<Result<void>>) {
    let sent: Result<void>
    try {
      sent = await send()
    } catch (error) {
      tasks?.launchFailed(id, sessionId, '首条消息发送结果未知，请核对原对话。' + String(error))
      return
    }
    if (!sent.ok) {
      const unknown = ['TIMEOUT', 'OUTCOME_UNKNOWN'].includes(sent.error.code)
      tasks?.launchFailed(id, sessionId,
        (unknown ? '首条消息发送结果未知，请核对原对话。' : '首条消息发送失败。') + sent.error.message)
    }
  }

  function dispatchReadyBotTasks() {
    if (!claimed || !tasks || !taskLauncher || !runtime.available('task')) return
    const maxRunning = taskLauncher.maxRunning ?? 4
    let activeRunning =
      launchingTasks.size +
      tasks
        .list()
        .filter((t) => {
          if (t.archived || t.status !== 'in_progress' || !t.assigneeBotId) return false
          const linked = t.sessionIds?.length ? t.sessionIds : t.sessionId ? [t.sessionId] : []
          return linked.some((sid) => taskLauncher.isSessionRunning(sid))
        }).length
    if (activeRunning >= maxRunning) return

    const localId = taskLauncher.localNodeId?.() ?? ''
    const allTasks = tasks.list()
    const readyTasks = tasks.readyForBot()
    backoff.prune(new Set(readyTasks.map(t => t.id)))
    for (const ready of readyTasks) {
      if (activeRunning >= maxRunning) break
      if (launchingTasks.has(ready.id) || !ready.assigneeBotId) continue
      const targetHost = resourceHost(ready.assigneeBotId)
      const isRemote = Boolean(targetHost && targetHost !== localId)
      const promptContext = buildTaskPromptContext(
        allTasks,
        ready,
        isRemote ? undefined : taskLauncher.readSessionPreview,
        { isCrossHost: isRemote, shareSessionPreviews: !isRemote }
      )
      if (isRemote) {
        if (!taskLauncher.isPeerOnline?.(targetHost)) continue
        const remoteGrantCheck = tasks.verifyExecutionGrant(ready.id, {
          isCrossHost: true,
          requestedSafetyMode: ready.launchSafetyMode ?? undefined
        })
        const reserved = taskReservedSessionId(ready.id)
        const qualifiedReserved = hostKey(targetHost, reserved)
        const botId = ready.assigneeBotId
        const grantId = ready.executionGrant?.grantId
        if (!grantId) continue
        const pending = tasks.remoteLaunchPending(ready.id, grantId, botId, qualifiedReserved)
        // A new ledger relationship must not turn an existing reservation into another start.
        if (pending) {
          if (!taskLauncher.probeRemoteConversation || backoff.shouldSkip(ready.id)) continue
        } else if (taskLauncher.isLedgerPeer?.(targetHost) || !taskLauncher.startRemoteConversation) continue
        if (!remoteGrantCheck.ok) {
          if (pending) continue
          tasks.launchFailed(ready.id, qualifiedReserved, remoteGrantCheck.reason)
          continue
        }
        launchingTasks.add(ready.id)
        activeRunning++
        const prompt = formatTaskPrompt(ready, promptContext, { isCrossHost: true })
        const rawBotId = onHostId(targetHost, ready.assigneeBotId)
        const title = ready.title.slice(0, 120)
        const effectiveSafety =
          remoteGrantCheck.effectiveSafetyMode ?? ready.launchSafetyMode ?? undefined
        const launchOptions = {
          ...(effectiveSafety ? { safetyMode: effectiveSafety } : {}),
          ...(ready.nativeLaunchMode ? { nativeLaunchMode: ready.nativeLaunchMode } : {}),
          personalOwner: remoteGrantCheck.grant.personalOwner === true && remoteGrantCheck.grant.grantedBy.kind === 'local_admin'
        }
        void (async () => {
          let releaseTask: (() => void) | undefined
          try {
            if (!claimed || !runtime.available('task')) return
            releaseTask = runtime.acquire('task.manage', 1)
            // Commit before crossing the network, including the crash window before the reply.
            if (!pending) tasks.reserveRemoteLaunch(ready.id, grantId, botId, qualifiedReserved)
            const started = pending
              ? await taskLauncher.probeRemoteConversation!(targetHost, rawBotId, reserved)
              : await taskLauncher.startRemoteConversation!(
                  targetHost, rawBotId, reserved, title, prompt, launchOptions
                )
            if (!started) {
              // Only the local pre-send offline check can return null from start.
              if (!pending) tasks.clearRemoteLaunch(ready.id)
              else backoff.recordRunning(ready.id, targetHost)
              return
            }
            const snapshot: TaskSessionSnapshot = {
              hostId: targetHost,
              hostName: started.hostName ?? taskLauncher.peerName?.(targetHost),
              title,
              kind: 'bot',
              lastState: started.lastState ?? 'running'
            }
            const linked = tasks.linkSession(ready.id, ready.version, hostKey(targetHost, started.sessionId),
              snapshot, botId, grantId)
            if (linked) {
              tasks.clearRemoteLaunch(ready.id)
              backoff.delete(ready.id)
            }
          } catch (error) {
            if (!pending && error instanceof DelegateStartRejected) {
              tasks.launchFailed(ready.id, qualifiedReserved, '跨机任务启动失败：' + error.message, grantId)
              tasks.clearRemoteLaunch(ready.id)
            } else {
              backoff.recordRunning(ready.id, targetHost)
              console.error('Remote task launch pending verification', sanitizeLogArg(ready.id), sanitizeLogArg(error))
            }
          } finally {
            releaseTask?.()
            launchingTasks.delete(ready.id)
          }
        })()
        continue
      }

      if (!runtime.available('bot')) continue
      const rawBotId = targetHost ? onHostId(targetHost, ready.assigneeBotId) : ready.assigneeBotId
      if (!taskLauncher.hasBot(rawBotId)) continue
      const localCeiling = taskLauncher.resolveBotSafetyCeiling?.(rawBotId)
      const localGrantCheck = tasks.verifyExecutionGrant(ready.id, {
        isCrossHost: false,
        requestedSafetyMode: ready.launchSafetyMode ?? undefined,
        ...(localCeiling ? { targetCeilingMode: localCeiling } : {})
      })
      if (!localGrantCheck.ok) {
        tasks.launchFailed(ready.id, taskReservedSessionId(ready.id), localGrantCheck.reason)
        continue
      }
      launchingTasks.add(ready.id)
      activeRunning++
      const prompt = formatTaskPrompt(ready, promptContext)
      const title = ready.title.slice(0, 120)
      const effectiveLocalSafety =
        localGrantCheck.effectiveSafetyMode ?? ready.launchSafetyMode ?? undefined
      const launchOptions = effectiveLocalSafety || ready.nativeLaunchMode ? {
        ...(effectiveLocalSafety ? { safetyMode: effectiveLocalSafety } : {}),
        ...(ready.nativeLaunchMode ? { nativeLaunchMode: ready.nativeLaunchMode } : {})
      } : undefined
      void (async () => {
        let releaseTask: (() => void) | undefined
        let releaseBot: (() => void) | undefined
        try {
          if (!claimed || !runtime.available('task') || !runtime.available('bot')) return
          const recheck = tasks.verifyExecutionGrant(ready.id, {
            isCrossHost: false,
            requestedSafetyMode: ready.launchSafetyMode ?? undefined,
            ...(localCeiling ? { targetCeilingMode: localCeiling } : {})
          })
          if (!recheck.ok) {
            tasks.launchFailed(ready.id, taskReservedSessionId(ready.id), recheck.reason)
            return
          }
          releaseTask = runtime.acquire('task.manage', 1)
          releaseBot = runtime.acquire('bot.execute', 1)
          const started = await taskLauncher.startConversation(
            rawBotId,
            title,
            prompt,
            launchOptions
          )
          if (!started) return
          const linked = tasks.linkSession(
            ready.id,
            ready.version,
            started.sessionId,
            undefined,
            ready.assigneeBotId ?? undefined
          )
          if (!linked) {
            await Promise.resolve(taskLauncher.cleanupSession?.(started.sessionId)).catch(() => {})
            return
          }
          // Some adapters resolve only after approval or turn completion.
          void sendInitialPrompt(ready.id, started.sessionId, started.kickoff).catch(error => {
            console.error(
              'Task launch result could not be saved',
              sanitizeLogArg(ready.id),
              sanitizeLogArg(error)
            )
          })
        } catch (error) {
          console.error(
            'Task Bot conversation launch failed',
            sanitizeLogArg(ready.id),
            sanitizeLogArg(error)
          )
          const msg = error instanceof Error ? error.message : String(error)
          tasks.launchFailed(ready.id, taskReservedSessionId(ready.id), '任务启动失败：' + msg)
        } finally {
          releaseBot?.()
          releaseTask?.()
          launchingTasks.delete(ready.id)
        }
      })()
    }
  }

  const runtime = createBusinessRuntime([
    {
      id: 'task',
      activate(scope) {
        if (!tasks) throw Error('Task service unavailable')
        scope.provide('task.manage', 1)
        scope.guard(() => {
          if (launchingTasks.size > 0) throw Error('Task Bot conversation launch in progress')
          tasks.handoff()
        })
        scope.job('scheduler', () => {
          tasks.tick()
          dispatchReadyBotTasks()
        })
      }
    },
    {
      id: 'bot',
      activate(scope) {
        const owner = createWorkerNotifications({
          ...queue,
          workers,
          eventBus
        })
        notifications = owner
        scope.cleanup(() => {
          notifications = undefined
          owner.close()
        })
        scope.provide('bot.execute', 1)
        scope.guard(() => {
          if (hasLiveExecution()) throw Error('Bot session still active or waiting for input')
          owner.assertIdle()
          workers.assertIdle()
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
    const session = (method === 'agent.sendTurn' || method === 'worker.send' || approving) &&
      typeof params.sessionId === 'string' ? queue.session(params.sessionId) : undefined
    const stop = params.interrupt === true && typeof params.content === 'string' && !params.content.trim()
    const execution = method.startsWith('bot.') || method.startsWith('worker.') || method.startsWith('evolution.') ||
      (method === 'agent.create' && (params.createdBySessionId !== undefined || params.botId !== undefined)) ||
      (method === 'agent.sendTurn' && !stop && !!(session?.botId || session?.createdBySessionId || params.fromBotSession)) ||
      (approving && !!(session?.botId || session?.createdBySessionId)) ||
      (method === 'memory.manage' && !!params.bot)
    if (execution) ensureReady()
    if (execution && !runtime.supports('bot.execute', 1)) throw Error('Orchestration unavailable. No work queued.')
    if (!task && !execution) return
    const releaseTask = task ? runtime.acquire('task.manage', 1) : undefined
    const releaseBot = execution ? runtime.acquire('bot.execute', 1) : undefined
    return () => { releaseBot?.(); releaseTask?.() }
  }
  return {
    claim() { claimed = true; ensureReady() },
    acquireExecution() { ensureReady(); return runtime.acquire('bot.execute', 1) },
    setEnabled: runtime.setEnabled,
    available: runtime.available,
    tick() {
      if (!claimed) return
      try { ensureReady() } catch (error) { console.error('Worker recovery failed', sanitizeLogArg(error)); return }
      runtime.tick()
    },
    close: runtime.close,
    admit,
    context: runtime.context,
    notifications: {
      watch(worker: string, parent: string, after: number) { notifications?.watch(worker, parent, after) },
      acknowledge(worker: string, parent: string, seq: number) { notifications?.acknowledge(worker, parent, seq) }
    }
  }
}
