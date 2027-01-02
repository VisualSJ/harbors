import { projectWork } from './worker-task.js'
import { adapterMetadata } from './workbench-reads.js'
import { readRunConfig } from '@harbor/contracts'
import { realpathSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { createQueueHandler } from './message-queue.js'
import { createSettingsHandlers } from './handlers-settings.js'
import {
  createHarborError,
  NON_RPC_AUTHZ_ACTIONS,
  hostKey,
  onHostId,
  resourceHost,
  managedTaskDecision,
  TaskApprovalParamsSchema,
  TaskCommandSchema,
  TaskListParamsSchema,
  acceptsTaskDelivery,
  taskExecutionSessionId,
  TaskUnmergeRequestSchema,
  RPC_METHOD,
  type AuthzSubject,
  type RpcRequest,
  type RpcResponse,
  type ServerEvent,
  type SessionId,
  type TaskRecord,
  type SessionRecord,
  type WorkerDispatch
} from '@harbor/contracts'
import { RuntimeDiagnostics, effectiveTaskOwner, managedTaskScope, resolveTaskRef, taskHasSession } from '@harbor/core'
import { createDefaultAuthzPort } from '../../auth/index.js'
import type {
  RpcReceiver,
  TransportConnection,
  TransportListeners
} from '../../transport-common/index.js'

import { createAgentSubscriptions } from './agent-history.js'
import { createDelivery } from './delivery.js'
import { createWorkerHandlers } from './handlers-worker.js'
import { createAgentHandlers } from './handlers-agent.js'
import { createBotHandlers } from './handlers-bot.js'
import { createSessionHandlers } from './handlers-session.js'
import { createSystemHandlers } from './handlers-system.js'
import { createTerminalHandlers } from './handlers-terminal.js'
import { createWorkspaceHandlers } from './handlers-workspace.js'
import { endpoint, guardRequests, recheckAuthorization } from './requests.js'
import {
  asNonEmptyString,
  asRecord,
  auditSubjectForConn,
  checkSessionAction,
  fromResult,
  rpcOk,
  rpcErr,
  rpcTry,
  withRequiredDep,
  type ConnectionState,
  type DispatcherContext,
  type RpcDispatcherDeps,
  type RpcMethodTable
} from './rpc-helpers.js'
import { createTerminalControl } from './terminal-control.js'

export type DispatcherClientKind = TransportConnection['clientKind']
export type DispatcherConnection = TransportConnection
export type DispatcherTransportHandler = RpcReceiver<TransportConnection> & TransportListeners
export type { RpcDispatcherDeps }

export interface RpcDispatcher {
  readonly handler: DispatcherTransportHandler
  dispose(): void
}

export function createRpcDispatcher(deps: RpcDispatcherDeps): RpcDispatcher {
  const { ptyRuntime, sessionService, agentSupervisor, eventBus } = deps

  function withApprovals(session: SessionRecord): SessionRecord {
    const count =
      session.agentMode === 'structured' && session.management !== 'archived'
        ? agentSupervisor.pendingApprovalCount(session.sessionId)
        : 0
    const latest = session.createdByBotId ? deps.workers?.latest(session.sessionId) : undefined
    const dispatchStatus = latest
      ? (deps.workers?.effectiveStatus?.(session.sessionId, session.status, latest) ?? latest.status)
      : undefined
    let execution = session.botId && session.management !== 'archived'
      ? deps.workers?.execution(session, id => agentSupervisor.pendingApprovalCount(id))
      : undefined
    if (!session.sideOfSessionId && session.management !== 'archived') {
      const sideSessions = sessionService.listSideSessions(session.sessionId)
      let sidePending = 0
      let firstSideWaiting: SessionId | undefined
      for (const side of sideSessions) {
        const n = agentSupervisor.pendingApprovalCount(side.sessionId)
        if (n > 0) {
          sidePending += n
          firstSideWaiting ??= side.sessionId
        }
      }
      if (sidePending > 0 && firstSideWaiting) {
        if (execution) {
          const total = execution.pendingApprovalCount + sidePending
          execution =
            execution.status === 'waiting_approval' && execution.pendingApprovalCount > 0
              ? { ...execution, pendingApprovalCount: total }
              : {
                  ...execution,
                  status: 'waiting_approval',
                  sessionId: firstSideWaiting,
                  reason: 'side',
                  pendingApprovalCount: total
                }
        } else {
          execution = {
            status: 'waiting_approval',
            sessionId: count > 0 ? session.sessionId : firstSideWaiting,
            pendingApprovalCount: count + sidePending,
            pendingWork: false,
            needsVerification: false,
            failedWork: false,
            ...(count > 0 ? {} : { reason: 'side' as const })
          }
        }
      }
    }
    const capabilities = count || execution?.pendingWork || (execution?.pendingApprovalCount ?? 0) > 0
      ? session.capabilities?.filter(action => action !== 'archive')
      : session.capabilities
    return {
      ...session,
      ...(session.agentMode === 'structured' && session.agentKind && session.launch ? {
        runConfig: readRunConfig(session.agentKind, session.launch ?? {})
      } : {}),
      capabilities,
      execution,
      pendingApprovalCount: count,
      ...(dispatchStatus ? { dispatchStatus } : {})
    }
  }

  const connections = new Map<string, ConnectionState>()
  const diagnostics = deps.diagnostics ?? new RuntimeDiagnostics()
  // Polling diagnostics must not repeatedly project every session's capabilities.
  let sessionCount: number | undefined
  const runtime = () => ({
    connections: connections.size,
    sessions: (sessionCount ??= sessionService.listSessions().length),
    subscriptions: [...connections.values()].reduce(
      (sum, state) => sum + state.agentSubscriptions.size() + state.attachedPtySessions.size,
      0
    )
  })
  const delivery = createDelivery(diagnostics)
  const control = createTerminalControl(delivery.send)
  const paused = new Map<SessionId, DispatcherConnection>()

  function acceptsPtyInput(conn: DispatcherConnection, sessionId: SessionId) {
    if (conn.managedAgent === true || conn.managedSessionId !== undefined) {
      return false
    }
    if (conn.trusted === false) {
      return false
    }
    return control.canWrite(conn, sessionId) && sessionService.acceptsRuntimeInput(sessionId)
  }

  function releaseFlow(id: SessionId) {
    if (paused.delete(id)) ptyRuntime.resume(id)
  }

  function detach(conn: DispatcherConnection, id: SessionId) {
    if (paused.get(id) === conn) releaseFlow(id)
    control.detach(conn, id)
    return sessionService.detachTerminal(id)
  }

  function mirrorTaskSession(sessionId?: string): import('@harbor/contracts').TaskSessionMirror | undefined {
    if (!sessionId) return undefined
    const raw = sessionService.getSession(sessionId)
    if (!raw) return { state: 'exited' }
    const session = withApprovals(raw)
    const pendingApprovals = session.execution?.pendingApprovalCount ?? session.pendingApprovalCount ?? 0
    const status = session.execution?.status ?? session.status
    const state: import('@harbor/contracts').TaskSessionMirror['state'] =
      pendingApprovals > 0 || status === 'waiting_approval'
        ? 'waiting_approval'
        : status === 'waiting_input'
          ? 'waiting_input'
          : status === 'running'
            ? 'running'
            : session.status === 'error'
              ? 'error'
              : session.status === 'exited' || session.management === 'archived'
                ? 'exited'
                : 'idle'
    const preview = deps.readSessionPreview?.(sessionId)
    return preview ? { state, preview } : { state }
  }

  function projectTask(t: import('@harbor/contracts').TaskRecord, compact: boolean): import('@harbor/contracts').TaskRecord {
    const sessionIds = t.sessionIds?.length ? t.sessionIds : t.sessionId ? [t.sessionId] : []
    const sessionMirrors: Record<string, import('@harbor/contracts').TaskSessionMirror> = {}
    for (const sid of sessionIds) {
      if (resourceHost(sid)) {
        const snap = t.sessionRefs?.[sid]
        sessionMirrors[sid] = { state: snap?.lastState ?? 'idle' }
        continue
      }
      const m = mirrorTaskSession(sid)
      if (m) sessionMirrors[sid] = m
    }
    const primaryMirror = sessionIds[0] ? sessionMirrors[sessionIds[0]] : undefined
    const executor = resourceHost(taskExecutionSessionId(t) ?? t.assigneeBotId)
    const offline = executor && t.status === 'in_progress' && !deps.resolveTaskPeerName?.(executor)?.online
    let waitingForHost: string | undefined
    if (
      t.assigneeBotId &&
      !t.archived &&
      t.status === 'in_progress' &&
      (t.activeLaunchId !== undefined || t.dispatchRequestedAtMs !== undefined) &&
      !t.launchError
    ) {
      const botHost = resourceHost(t.assigneeBotId)
      if (botHost) {
        const peerInfo = deps.resolveTaskPeerName?.(botHost)
        if (peerInfo && !peerInfo.online) waitingForHost = peerInfo.name
      }
    }
    const updatedAt = t.history.at(-1)?.time ?? t.updatedAt ?? t.created
    const mirrored: import('@harbor/contracts').TaskRecord = {
      ...t,
      updatedAt,
      sessionIds,
      ...(sessionIds[0] ? { sessionId: sessionIds[0] } : {}),
      ...(offline ? { executionOffline: true } : {}),
      ...(waitingForHost ? { waitingForHost } : {}),
      ...(primaryMirror ? { sessionMirror: primaryMirror } : {}),
      ...(Object.keys(sessionMirrors).length ? { sessionMirrors } : {})
    }
    return compact ? { ...mirrored, history: [] } : mirrored
  }

  // Managed reads expose ledger content only. Do not fetch live conversation previews.
  function projectManagedTask(task: import('@harbor/contracts').TaskRecord) {
    const { sessionMirror, sessionMirrors, sessionRefs, ...record } = task
    return record
  }

  function resolveActiveManagedCallerSession(conn: DispatcherConnection): SessionRecord | undefined {
    const sid = conn.managedSessionId
    if (!sid) return undefined
    const session = sessionService.getSession(sid)
    if (!session || session.management !== 'active') return undefined
    return session
  }

  function checkManagedTaskCreateEligibility(conn: DispatcherConnection): string | undefined {
    const callerSession = resolveActiveManagedCallerSession(conn)
    if (!callerSession) {
      return '受管 Agent 进程缺少有效的活跃会话身份，无权创建任务'
    }
    if (callerSession.sideOfSessionId) {
      return '旁路侧聊会话无权创建任务'
    }
    return undefined
  }

  const remoteStops = new Map<string, Promise<void>>()
  const ctx: DispatcherContext = {
    async waitForRemoteStops(ids) {
      await Promise.all(ids.map(id => remoteStops.get(id)))
    },
    deps,
    connections,
    control,
    withApprovals,
    denied: (id, sessionId, action) =>
      checkSessionAction(sessionService.getSession(sessionId), id, action),
    releaseFlow,
    detach
  }

  let queue!: ReturnType<typeof createQueueHandler>
  const cascadedDispatches = new Set<string>()
  deps.workers?.onCascadeStop?.((dispatches: readonly WorkerDispatch[]) => {
    for (const d of dispatches) {
      const remoteHost = resourceHost(d.workerSessionId)
      if (remoteHost) {
        if (remoteStops.has(d.dispatchId)) continue
        const sessionId = onHostId(remoteHost, d.workerSessionId)
        const stop = async () => {
          const parentBot = deps.botService?.get(d.botId)
          const result = await deps.delegatePeer?.(remoteHost, {
            action: 'stop', sessionId,
            origin: {
              botId: d.botId,
              ...(parentBot?.name ? { botName: parentBot.name } : {}),
              sessionId: d.parentSessionId
            }
          })
          if (result?.sessionId === sessionId && result.status === 'interrupted') {
            deps.workers?.resolve(d.dispatchId, true)
          }
        }
        // The dispatch already records a pending stop. A transport failure leaves it retryable.
        remoteStops.set(d.dispatchId, stop().catch(() => {}).finally(() => remoteStops.delete(d.dispatchId)))
        continue
      }
      if (cascadedDispatches.has(d.dispatchId)) continue
      cascadedDispatches.add(d.dispatchId)
      if (cascadedDispatches.size > 512) {
        const oldest = cascadedDispatches.values().next().value
        if (oldest) cascadedDispatches.delete(oldest)
      }
      const wId = d.workerSessionId
      if (deps.queues) {
        const q = deps.queues.get(wId)
        q.stopSeq = deps.queueTurn?.(wId).seq
        delete q.insertSeq
        if (q.items.length && !q.paused) q.paused = 'stopped'
        deps.queues.put(wId, q)
        queue?.publishSnapshot(wId)
      }
      if (agentSupervisor.abortExecution) {
        void agentSupervisor
          .abortExecution(wId, {
            outcome: 'interrupted',
            reason: 'Interrupted with parent session'
          })
          .catch(() => {})
      } else if (agentSupervisor.hasLiveSession?.(wId)) {
        void agentSupervisor
          .sendTurn(wId, '', { interrupt: true })
          .then((res) => {
            if (!res.ok) return sessionService.stopSession?.(wId)
          })
          .catch(() => {})
      } else if (ptyRuntime.listSessionIds?.()?.includes(wId)) {
        void sessionService.stopSession?.(wId).catch(() => {})
      }
    }
  })
  const { methods: agents, queued } = createAgentHandlers(ctx, {
    enqueue: (input) => queue.enqueueMessage(input),
    publishSnapshot: (sid) => {
      queue.publishSnapshot(sid)
    }
  })
  queue = createQueueHandler(ctx, queued)
  const methods: RpcMethodTable = {
    [RPC_METHOD.AGENT_QUEUE]: queue.handle,
    ...createSettingsHandlers(ctx),
    ...createSystemHandlers(ctx),
    ...createWorkspaceHandlers(ctx),
    ...createSessionHandlers(ctx),
    ...createTerminalHandlers(ctx),
    ...agents, ...createWorkerHandlers(ctx,agents),
    [RPC_METHOD.MEMORY]: withRequiredDep(
      () => deps.manageMemory,
      'Memory unavailable',
      (manageMemory, { id, params }) =>
        rpcTry(id, 'INVALID_ARGUMENT', 'Memory error', () =>
          manageMemory(params as import('@harbor/contracts').RequestParams<'memory.manage'>)
        )
    ),
    [RPC_METHOD.EVOLUTION_STATUS]: withRequiredDep(
      () => deps.evolution,
      'Evolution service unavailable',
      (evolution, { id, params }) => {
        const bot = asNonEmptyString(params.bot)
        if (!bot) return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'bot is required'))
        return rpcTry(id, 'INVALID_ARGUMENT', 'Evolution status error', () =>
          evolution.getStatus(bot)
        )
      }
    ),
    [RPC_METHOD.EVOLUTION_DISMISS]: withRequiredDep(
      () => deps.evolution,
      'Evolution service unavailable',
      (evolution, { id, params }) => {
        const bot = asNonEmptyString(params.bot)
        const text = asNonEmptyString(params.text)
        if (!bot || !text)
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'bot and text are required'))
        return rpcTry(id, 'INVALID_ARGUMENT', 'Evolution dismiss error', () =>
          evolution.dismissCandidate({
            botId: bot,
            text,
            signature: asNonEmptyString(params.signature)
          })
        )
      }
    ),
    [RPC_METHOD.EVOLUTION_RUN]: withRequiredDep(
      () => deps.evolution,
      'Evolution service unavailable',
      (evolution, { id, params }) => {
        const bot = asNonEmptyString(params.bot)
        if (!bot) return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'bot is required'))
        return rpcTry(id, 'INVALID_ARGUMENT', 'Evolution run error', () =>
          evolution.runNow({
            botId: bot,
            resume: params.resume === true,
            force: params.force === true
          })
        )
      }
    ),
    [RPC_METHOD.RESOURCE_READ]: async ({id, params, conn}) => {
      if (!deps.readResource || conn.transport !== 'ws' ||
          (conn.clientKind !== 'frontend' && conn.clientKind !== 'remote'))
        return rpcErr(id, createHarborError('UNAUTHORIZED', '此设备无权查看资源'))
      try {
        return rpcOk(id, await deps.readResource(params as import('@harbor/contracts').RequestParams<'resource.read'>))
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
        const isResourceError = error instanceof Error && error.name === 'ResourceError'
        const resourceError = isResourceError
          ? (error as Error & { resourceCode?: string; details?: Record<string, unknown> })
          : undefined
        const code =
          missing || resourceError?.resourceCode === 'NOT_FOUND' ? 'NOT_FOUND' : 'UNAVAILABLE'
        const message = missing
          ? '原文件不存在，且没有留存副本'
          : resourceError
            ? resourceError.message
            : '资源不可用或不在允许读取的范围内'
        return rpcErr(id, createHarborError(code, message, resourceError?.details))
      }
    },
    [RPC_METHOD.TASK_LIST]: ({ id, params, conn }) => {
      const parsed = TaskListParamsSchema.safeParse(params)
      if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '无效任务查询'))
      const query = parsed.data.query?.toLowerCase()
      const ledger = ctx.deps.tasks?.list() ?? []
      const allTasks = ledger.filter(t => !query ||
        [t.id, t.title, t.description, t.acceptance, ...t.tags].some(v => v.toLowerCase().includes(query)) ||
        t.history.some(h => h.note.toLowerCase().includes(query)))
      if (conn.managedAgent || conn.managedSessionId) {
        const callerSession = resolveActiveManagedCallerSession(conn)
        if (!callerSession) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '受管 Agent 进程缺少有效的活跃会话身份，无权读取任务'))
        }
        const boundOnly = params.boundOnly === true
        const node = ctx.deps.tasks?.getNodeId() ?? ''
        const dispatch = callerSession.botId ? undefined : deps.workers?.open(callerSession.sessionId)
        const parent = !callerSession.botId && (dispatch?.parentSessionId ?? callerSession.createdBySessionId)
        const sid = callerSession.sessionId
        const scope = callerSession.botId && !callerSession.sideOfSessionId ? managedTaskScope(ledger, sid, node) : []
        const inherited = (t: TaskRecord) => {
          const owner = t.inlineParent && effectiveTaskOwner(ledger, t)
          return owner && (owner === callerSession.sessionId || owner === hostKey(node, callerSession.sessionId))
        }
        return rpcOk(
          id,
          allTasks
            .filter(t => !boundOnly || taskHasSession(t, callerSession.sessionId, node) ||
              inherited(t) ||
              (dispatch && dispatch.taskId === t.id) || (parent && taskHasSession(t, parent, node)))
            .map(t => {
              const owner = scope.includes(t) && effectiveTaskOwner(ledger, t)
              const sessionRelation = owner && (owner === sid || owner === hostKey(node, sid)) ? 'execution'
                : scope.includes(t) ? 'subtree' : taskHasSession(t, sid, node) ? 'linked'
                : (dispatch && dispatch.taskId === t.id) || (parent && taskHasSession(t, parent, node)) ? 'inherited' : undefined
              return { ...projectManagedTask(t), sessionRelation }
            })
        )
      }
      return rpcOk(id, allTasks.map(t =>
        projectTask(t, params.compact === true && String(params.selected ?? '') !== t.id &&
          !(typeof params.selected === 'number' && params.selected === t.legacyLocalId))
      ))
    },
    [RPC_METHOD.TASK_APPROVAL]: withRequiredDep(
      () => ctx.deps.tasks,
      'Tasks unavailable',
      async (tasks, { id, params, conn }) => {
        const parsed = TaskApprovalParamsSchema.safeParse(params)
        if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '无效确认请求'))
        const input = parsed.data
        const deny = () => rpcErr(id, createHarborError('UNAUTHORIZED', '当前身份不能处理该申请'))
        if (conn.trusted === false || conn.clientKind === 'hook') return deny()
        if (input.action === 'request' || input.action === 'get') {
          const session = resolveActiveManagedCallerSession(conn)
          if (!session || session.sideOfSessionId || conn.transport !== 'unix') return deny()
          if (input.action === 'request' && input.command.action !== 'create' && !session.botId) return deny()
          const decision = authz.authorize({
            subject: { kind: 'managed_agent', sessionId: session.sessionId },
            action: RPC_METHOD.TASK_APPROVAL, params
          })
          if (!decision.allowed) return deny()
          return rpcTry(id, 'INVALID_ARGUMENT', '申请失败', () => input.action === 'get'
            ? tasks.approvals.get(input.requestId, session.sessionId)
            : tasks.approvals.request(session.sessionId, input.requestId, input.command))
        }
        if (conn.managedAgent || conn.managedSessionId ||
            (conn.clientKind !== 'frontend' && !(conn.clientKind === 'remote' && conn.deviceId))) return deny()
        const check = () => recheckAuthorization(conn, RPC_METHOD.TASK_APPROVAL, params, {
          authz, securityAudit: deps.securityAudit
        })
        if (check()) return deny()
        if (input.action === 'list') return rpcOk(id, tasks.approvals.list(input.sessionId))
        if (input.decision === 'deny' && input.changes) return deny()
        return rpcTry(id, 'CONFLICT', '确认失败', async () => {
          const item = tasks.approvals.get(input.requestId)
          if (item.status !== 'pending') return item
          const reviewer = auditSubjectForConn(conn)
          await deps.securityAudit?.record({
            actionClass: 'privilege_increase', category: 'task', action: 'task.approval.' + input.decision,
            outcome: 'allowed', subject: reviewer, target: 'task-approval:' + item.requestId,
            meta: { sessionId: item.sessionId, action: item.command.action }
          })
          const session = sessionService.getSession(item.sessionId)
          if (check() || !session || session.management !== 'active' || session.status === 'exited' || session.sideOfSessionId || (item.taskId && !session.botId)) {
            throw Error('会话或设备权限已变化')
          }
          const receipt = tasks.approvals.decide(input.requestId, input.decision === 'allow', reviewer, input.changes)
          if (receipt.status === 'applied') deps.onTasksChanged?.()
          return receipt
        })
      }
    ),
    [RPC_METHOD.TASK_CHANGE]: withRequiredDep(
      () => ctx.deps.tasks,
      'Tasks unavailable',
      async (tasks, { id, params, conn }) => {
        const parsed = TaskCommandSchema.safeParse(params)
        if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '无效任务参数'))
        if (conn.managedAgent || conn.managedSessionId) {
          const callerSession = resolveActiveManagedCallerSession(conn)
          if (!callerSession) {
            return rpcErr(id, createHarborError('UNAUTHORIZED', '受管 Agent 进程缺少有效的活跃会话身份，无权修改任务'))
          }
          const verifiedSessionId = callerSession.sessionId
          const node = tasks.getNodeId()
          const ledger = tasks.list()
          const managedTasks = callerSession.botId ? managedTaskScope(ledger, verifiedSessionId, node) : []
          // Resolve globally first, or a short prefix can silently select a different task.
          const managedTarget = (ref: string | number | null | undefined) => {
            const match = resolveTaskRef(ledger, ref, 'unmatched')
            return match && managedTasks.includes(match) ? match : undefined
          }

          const cmd = parsed.data
          const denied = () => rpcErr(id, createHarborError('UNAUTHORIZED', '当前会话无权管理或验收该任务。用 harbor task current 查看执行关系，仅关联或继承时请由负责 Bot 操作'))
          if (callerSession.sideOfSessionId || managedTaskDecision(cmd) !== 'allow') return denied()
          if (cmd.fields?.parent && !managedTarget(cmd.fields.parent)) return denied()
          if (cmd.fields?.depends?.some(ref => !managedTarget(ref))) return denied()
          if (cmd.action !== 'create') {
            const target = managedTarget(cmd.id)
            if (!target) return denied()
            if (cmd.inlineParent && target.assigneeBotId && target.assigneeBotId !== callerSession.botId &&
                target.assigneeBotId !== hostKey(node, callerSession.botId!)) return denied()
            if ((cmd.action === 'complete' || cmd.action === 'returnReview') &&
                !(cmd.action === 'complete' && tasks.progress.authorized(target, verifiedSessionId)) &&
                (target.status !== 'pending_review' || !managedTasks.some(t => t.id === target.parent))) {
              return rpcErr(id, createHarborError('UNAUTHORIZED',
                '当前会话无权验收该任务。只能验收负责范围内已提交的子任务。先用 harbor task submit-review ID --note "交付与证据"，主任务由用户验收或单次授权'))
            }
          }
          return rpcTry(id, 'INVALID_ARGUMENT', '任务操作失败', () => {
            const updated = tasks.command(cmd, {
              kind: 'managed_session', sessionId: verifiedSessionId, botId: callerSession.botId ?? undefined
            })
            ctx.deps.onTasksChanged?.()
            return projectManagedTask(updated)
          })
        }
        return rpcTry(id, 'INVALID_ARGUMENT', '任务操作失败', async () => {
          const cmd = parsed.data
          if (cmd.inlineParent) {
            const ledger = tasks.list()
            const child = resolveTaskRef(ledger, cmd.id)
            const owner = child && effectiveTaskOwner(ledger, { ...child, status: 'in_progress', inlineParent: true })
            const host = resourceHost(owner)
            const session = owner && (!host || host === tasks.getNodeId())
              ? sessionService.getSession(host ? onHostId(host, owner) : owner) : undefined
            if (!session?.botId || session.sideOfSessionId || session.management !== 'active' ||
                (child?.assigneeBotId && child.assigneeBotId !== session.botId &&
                 child.assigneeBotId !== hostKey(tasks.getNodeId(), session.botId))) {
              throw Error('请在有效上级 Bot 会话所在主机直接推进')
            }
          }
          if (cmd.verifyExecution || cmd.newSession || cmd.delivery?.phase === 'reserve') {
            const task = resolveTaskRef(tasks.list(), cmd.id)
            if (!task || task.version !== cmd.version) throw Error('任务已更新，请刷新后核对最新版本')
            const owner = taskExecutionSessionId(task)
            const inherited = task.inlineParent && effectiveTaskOwner(tasks.list(), task)
            if (task.inlineParent && !cmd.verifyExecution && (!inherited ||
                (resourceHost(inherited) && resourceHost(inherited) !== tasks.getNodeId()) ||
                deps.workers?.unconsumedByParent(onHostId(resourceHost(inherited), inherited)).some(d => d.taskId === task.id))) {
              throw Error('请先核实上级会话和本任务在途委派')
            }
            const target = cmd.delivery ? cmd.sessionId : undefined
            if (owner && (resourceHost(owner) && resourceHost(owner) !== tasks.getNodeId())) {
              throw Error('请在原负责会话所在主机核实并移交')
            }
            // Check live records. The last persisted remote mirror can outlive the turn.
            for (const sid of new Set([target, owner])) {
              if (!sid) continue
              const host = resourceHost(sid)
              let record: SessionRecord | undefined
              if (host && host !== tasks.getNodeId()) {
                if (conn.id.startsWith('peer-') || !deps.onNodeRequest) throw Error('无法核实远端会话')
                const reply = await deps.onNodeRequest(RPC_METHOD.NODE_CALL, {
                  nodeId: host, input: { op: 'workbench', method: RPC_METHOD.SESSION_GET,
                    params: { sessionId: onHostId(host, sid) } }
                }, conn) as RpcResponse
                if (reply.error || !reply.result) throw Error('无法核实远端会话，请检查连接和权限')
                record = reply.result as SessionRecord
              } else {
                const local = host ? onHostId(host, sid) : sid
                if (deps.queues?.get(local).items.length) throw Error('会话仍有排队消息，请先核实')
                const raw = sessionService.getSession(local)
                if (raw) record = withApprovals(raw)
              }
              const state = record?.execution?.status ?? record?.status
              if (sid === target && record && acceptsTaskDelivery(record)) continue
              if (sid !== target && record && (record.management === 'archived' || state === 'exited')) continue
              if (sid === target || !record?.botId || record.sideOfSessionId || record.management === 'archived' ||
                  state !== 'idle' || record.status !== 'idle' ||
                  (record.execution?.pendingApprovalCount ?? record.pendingApprovalCount ?? 0) > 0) {
                throw Error('请先确认负责会话和目标 Bot 会话均已空闲')
              }
            }
            if (owner && deps.workers?.archiveBlocker?.(owner)) throw Error('原会话仍有在途委派或未读回执')
            const fresh = resolveTaskRef(tasks.list(), cmd.id)
            if (!fresh || taskExecutionSessionId(fresh) !== owner ||
                (task.inlineParent && effectiveTaskOwner(tasks.list(), fresh) !== inherited)) throw Error('负责会话已变更，请重新核对')
          }
          const updated = tasks.command(parsed.data, {
            kind: 'user',
            pairedWorkbench: conn.hostWorkbench === true,
            localOnly: conn.id.startsWith('peer-')
          })
          ctx.deps.onTasksChanged?.()
          return projectTask(updated, false)
        })
      }
    ),
    [RPC_METHOD.TASK_SYNC_LOG]: withRequiredDep(
      () => ctx.deps.tasks,
      'Tasks unavailable',
      (tasks, { id }) => {
        const meta = ctx.deps.getTaskSyncMeta?.()
        return rpcOk(id, {
          nodeId: meta?.nodeId || tasks.getNodeId(),
          ...(meta?.localName ? { localName: meta.localName } : {}),
          batches: tasks.listMergeBatches(),
          peers: tasks.listSyncPeers(),
          clockDrifts: meta?.clockDrifts ?? []
        })
      }
    ),
    [RPC_METHOD.TASK_UNMERGE_PREVIEW]: withRequiredDep(
      () => ctx.deps.tasks,
      'Tasks unavailable',
      (tasks, { id, params }) => {
        const parsed = TaskUnmergeRequestSchema.safeParse(params)
        if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '请指定要回滚的批次或来源设备'))
        return rpcOk(id, tasks.previewUnmerge(parsed.data))
      }
    ),
    [RPC_METHOD.TASK_UNMERGE]: withRequiredDep(
      () => ctx.deps.tasks,
      'Tasks unavailable',
      (tasks, { id, params, conn }) => {
        const parsed = TaskUnmergeRequestSchema.safeParse(params)
        if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '请指定要回滚的批次或来源设备'))
        return rpcTry(id, 'INVALID_ARGUMENT', '回滚剥离失败', async () => {
          const preview = tasks.previewUnmerge(parsed.data)
          // Step 1: disconnect syncTasks before purging locally so no tombstone or re-sync occurs.
          for (const peerId of preview.peerNodeIds) {
            await ctx.deps.disableTaskSyncPeer?.(peerId)
          }
          let stoppedSessions: string[] = []
          if (parsed.data.stopSessions && preview.activeLocalSessions.length > 0 && ctx.deps.stopLocalTaskSessions) {
            stoppedSessions = await ctx.deps.stopLocalTaskSessions(preview.activeLocalSessions)
          }
          // Step 2: strictly local Before-Image reverse replay & physical purge.
          const outcome = tasks.unmerge(parsed.data)
          ctx.deps.onTasksChanged?.()
          await ctx.deps.securityAudit?.record({
            actionClass: 'privilege_reduction',
            category: 'task',
            action: 'task.unmerge',
            outcome: 'allowed',
            subject: auditSubjectForConn(conn),
            target: parsed.data.batchId
              ? `batch:${parsed.data.batchId}`
              : parsed.data.fromNodeId
                ? `peer:${parsed.data.fromNodeId.slice(0, 12)}`
                : 'task:unmerge',
            meta: {
              peerCount: preview.peerNodeIds.length,
              stoppedSessions: stoppedSessions.length,
              stopSessions: Boolean(parsed.data.stopSessions)
            }
          })
          return { ...outcome, stoppedSessions }
        })
      }
    ),
    ...createBotHandlers(ctx)
  }

  const authz = deps.authz ?? createDefaultAuthzPort()

  function subjectForConnection(conn: DispatcherConnection): AuthzSubject {
    if (endpoint(conn) === 'device') {
      return {
        kind: 'remote_device',
        deviceId: conn.deviceId ?? conn.id,
        trusted: conn.trusted !== false && (!conn.deviceId || !deps.securityAudit?.isDeviceRevoked(conn.deviceId))
      }
    }
    return {
      kind: 'local_admin',
      clientKind: conn.clientKind === 'cli' || conn.clientKind === 'hook' ? conn.clientKind : 'frontend'
    }
  }

  /**
   * Unified push/subscription filter cutpoint for real-time revocation.
   */
  function canReceivePtyData(conn: DispatcherConnection, sessionId: SessionId): boolean {
    if (conn.trusted === false) return false
    return authz.authorize({
      subject: subjectForConnection(conn),
      action: NON_RPC_AUTHZ_ACTIONS.PTY_DATA,
      resource: { kind: 'terminal', id: sessionId }
    }).allowed
  }

  /**
   * Unified event subscription filter cutpoint for real-time revocation.
   */
  function canReceiveEvent(conn: DispatcherConnection, event: ServerEvent): boolean {
    if (conn.clientKind === 'hook' || conn.trusted === false) return false
    return authz.authorize({
      subject: subjectForConnection(conn),
      action: NON_RPC_AUTHZ_ACTIONS.EVENT_SUBSCRIBE,
      params: { eventKind: event.kind }
    }).allowed
  }

  const unsubPtyData = ptyRuntime.onData((chunk) => {
    for (const state of connections.values()) {
      if (state.attachedPtySessions.has(chunk.sessionId) && canReceivePtyData(state.conn, chunk.sessionId)) {
        delivery.pty(state.conn, chunk.sessionId, chunk.seq, () =>
          state.conn.sendPtyData(chunk.sessionId, chunk.seq, chunk.fgPgid, chunk.data)
        )
      }
    }
  })

  const unsubEventBus = eventBus.subscribe((event) => {
    if (event.kind === 'hub' || event.kind === 'node') {
      for (const { conn } of connections.values()) {
        if (canReceiveEvent(conn, event)) delivery.send(conn, event)
      }
      return
    }
    if (event.kind === 'session') {
      const fact = event.payload
      if (fact.type === 'session.created' || fact.type === 'session.removed') {
        sessionCount = undefined
      }
      if (
        fact.type === 'session.removed' ||
        fact.type === 'session.exited' ||
        fact.type === 'session.archived'
      ) {
        const id = fact.type === 'session.archived' ? fact.session.sessionId : fact.sessionId
        control.clear(id)
        paused.delete(id)
      }
    }
    if (event.kind === 'session' && 'session' in event.payload) {
      event = {
        ...event,
        payload: { ...event.payload, session: withApprovals(event.payload.session) }
      }
    }
    if (event.kind === 'settings' || event.kind === 'workspace' || event.kind === 'session' || event.kind === 'queue' || event.kind === 'bot' || event.kind === 'quota') {
      for (const state of connections.values()) {
        if (event.kind === 'session') {
          const fact = event.payload
          if (fact.type === 'session.removed' || fact.type === 'session.exited') {
            state.attachedPtySessions.delete(fact.sessionId)
            if (fact.type === 'session.removed') state.agentSubscriptions.remove(fact.sessionId)
          } else if (fact.type === 'session.archived') {
            state.attachedPtySessions.delete(fact.session.sessionId)
          }
        }
        if (canReceiveEvent(state.conn, event)) delivery.send(state.conn, event)
      }
      return
    }

    if (event.kind === 'agent') {
      const { sessionId, event: agentEvent } = event.payload
      let oversized: boolean | undefined
      for (const state of connections.values()) {
        if (!state.agentSubscriptions.includes(sessionId)) continue
        if (!canReceiveEvent(state.conn, event)) continue
        if (oversized === undefined) {
          try {
            oversized = Buffer.byteLength(JSON.stringify(event)) > 2 * 1024 * 1024
          } catch {
            oversized = true
          }
        }
        delivery.send(state.conn, event, oversized)
      }
      if (agentEvent.type === 'approval.requested' || agentEvent.type === 'approval.resolved') {
        const side = sessionService.getSession(sessionId)
        const parent = side?.sideOfSessionId ? sessionService.getSession(side.sideOfSessionId) : undefined
        if (parent && parent.management !== 'archived') {
          const update = {
            kind: 'session' as const,
            payload: { type: 'session.updated' as const, session: withApprovals(parent) }
          }
          for (const state of connections.values()) {
            if (canReceiveEvent(state.conn, update)) delivery.send(state.conn, update)
          }
        }
      }
    }
  })

  const getOrCreateState = (conn: DispatcherConnection): ConnectionState => {
    let state = connections.get(conn.id)
    if (!state) {
      state = {
        conn,
        attachedPtySessions: new Set<SessionId>(),
        agentSubscriptions: createAgentSubscriptions(agentSupervisor, sessionService)
      }
      connections.set(conn.id, state)
    }
    return state
  }

  const handler: DispatcherTransportHandler = {
    onConnect(conn: DispatcherConnection): void {
      getOrCreateState(conn)
    },

    onDisconnect(conn: DispatcherConnection): void {
      const state = connections.get(conn.id)
      if (!state) return
      connections.delete(conn.id)
      deps.onNodeDisconnect?.(conn.id)

      for (const sessionId of state.attachedPtySessions) {
        detach(conn, sessionId)
      }
      state.attachedPtySessions.clear()
    },

    onRpcDelivery(conn, method, { trace, id, code, sent }) {
      if (method === RPC_METHOD.DIAGNOSTICS_READ) return
      diagnostics.record({
        trace,
        name: method,
        rpcId: id,
        connectionId: conn.id,
        source: 'transport',
        target: endpoint(conn),
        phase: sent ? 'sent' : 'dropped',
        code: sent ? code : 'UNAVAILABLE',
        outcome: !sent || code === 'OUTCOME_UNKNOWN' ? 'unknown' : code ? 'error' : 'ok'
      })
    },

    async onRpcRequest(conn: DispatcherConnection, request: RpcRequest): Promise<RpcResponse> {
      const { id, method } = request
      let params = asRecord(request.params)
      const state = getOrCreateState(conn)
      const remote = conn.deviceId !== undefined || conn.clientKind === 'remote'

      const callerSessionId = conn.managedSessionId ?? asNonEmptyString(params.fromBotSession)
      const isManagedCaller = Boolean(conn.managedAgent || callerSessionId)
      if (isManagedCaller) {
        const callerSession = callerSessionId ? sessionService.getSession(callerSessionId) : undefined
        const isGenuineBotCaller = Boolean(
          callerSession?.botId &&
            callerSession.management === 'active' &&
            !callerSession.sideOfSessionId
        )
        const deny = (message: string) => rpcErr(id, createHarborError('UNAUTHORIZED', message))

        if (method === RPC_METHOD.SESSION_HISTORY) {
          const owner = resolveActiveManagedCallerSession(conn)
          if (!owner) return deny('回查历史需要有效的活跃会话身份')
          const targetId = asNonEmptyString(params.sessionId)
          if (owner.sessionId !== targetId) {
            // A delegated prompt must not acquire the user's workbench-wide read access.
            if (remote || owner.agentMode !== 'structured' || owner.sideOfSessionId ||
                owner.createdBySessionId || owner.createdByBotId || owner.delegatedFrom || owner.launch?.delegatedFrom) {
              return deny('仅本机主会话可跨会话回查历史')
            }
            if (targetId && sessionService.getSession(targetId)?.sideOfSessionId) {
              return deny('旁路问答仅允许本会话回查')
            }
          }
        }
        if ((conn.managedAgent || conn.managedSessionId) &&
            (method === RPC_METHOD.AGENT_HISTORY || method === RPC_METHOD.AGENT_SUBSCRIBE)) {
          return deny('受管 Agent 请通过 harbor session history 查阅本会话')
        }
        if (method === RPC_METHOD.HUB_MANAGE || method === RPC_METHOD.DAEMON_PLUGINS ||
            method === RPC_METHOD.NODE_MANAGE || method === RPC_METHOD.DAEMON_AUTOSTART) {
          return deny('受管进程不能管理设备信任、插件或自启')
        }
        if (method.startsWith('task.')) {
          const taskCaller = resolveActiveManagedCallerSession(conn)
          if (!taskCaller || taskCaller.status === 'exited') {
            return deny('受管 Agent 进程缺少有效的活跃会话身份，无权访问任务')
          }
          if (taskCaller.sideOfSessionId && method !== RPC_METHOD.TASK_LIST) return deny('旁路问答只读，不能修改任务')
          if (method === RPC_METHOD.TASK_APPROVAL) {
            if (params.action !== 'request' && params.action !== 'get') return deny('申请者不能自行确认')
          } else if (method === RPC_METHOD.TASK_LIST) {
            // The handler verifies identity and honors boundOnly.
          } else if (method === RPC_METHOD.TASK_CHANGE) {
            const taskAction = asNonEmptyString(params.action)
            if (taskAction === 'create') {
              const ineligible = checkManagedTaskCreateEligibility(conn)
              if (ineligible) return deny(ineligible)
              if (managedTaskDecision(params) !== 'allow') {
                return deny('受管会话仅允许创建无定时、无权限覆盖、无会话绑定的待办草稿任务')
              }
            } else if (managedTaskDecision(params) === 'allow') {
              // Visibility and author enforcement happen inside TASK_CHANGE handler
            } else {
              return deny('受管会话无权直接执行该任务操作')
            }
          } else {
            return deny('受管会话无权直接执行该任务操作')
          }
        }
        if (method === RPC_METHOD.AGENT_APPROVE) {
          return deny('受管 Agent 进程无权自行或代为批准工具权限（agent.approve），必须由人工审批')
        }
        if (
          method === RPC_METHOD.SETTINGS_SAVE ||
          method === RPC_METHOD.WORKSPACE_UPDATE ||
          method === RPC_METHOD.WORKSPACE_REGISTER ||
          method === RPC_METHOD.BOT_REMOVE ||
          method === RPC_METHOD.BOT_CREATE_SESSION ||
          method === RPC_METHOD.AGENT_SET_CONFIG
        ) {
          return deny('受管 Agent 进程无权修改全局、工作区、Bot 或会话执行权限与安全配置')
        }
        if (method === RPC_METHOD.BOT_CREATE || method === RPC_METHOD.BOT_UPDATE) {
          const owner = resolveActiveManagedCallerSession(conn)
          if (remote || conn.transport !== 'unix' || conn.trusted === false || conn.clientKind !== 'cli' ||
              !owner || owner.agentMode !== 'structured' ||
              owner.sideOfSessionId || owner.createdBySessionId || owner.createdByBotId ||
              owner.delegatedFrom || owner.launch?.delegatedFrom) {
            return deny('请在目标主机的 Bot 或项目主对话中管理角色')
          }
          const decision = authz.authorize({
            subject: { kind: 'managed_agent', sessionId: owner.sessionId,
              botId: owner.botId ?? undefined, isGenuineBotCaller },
            action: method, params
          })
          if (!decision.allowed) return deny('只可新建普通角色或修改本 Bot 的名称与职责，执行设置请在工作台调整')
          if (method === RPC_METHOD.BOT_CREATE) {
            if (!owner.agentKind) return deny('当前对话没有可用的 Agent，请在工作台选择')
            params = { name: params.name, purpose: params.purpose, agentKind: owner.agentKind }
          } else {
            params = { botId: owner.botId, name: params.name, purpose: params.purpose }
          }
        }
        if (method === RPC_METHOD.WORKSPACE_CREATE) {
          if (!isGenuineBotCaller) {
            return deny('叶子执行会话无权创建项目 Git Worktree')
          }
          const canonicalPath = (p: string): string => {
            const resolved = resolvePath(p)
            try {
              return realpathSync(resolved)
            } catch {
              return resolved
            }
          }
          const requestedRepoPath = asNonEmptyString(params.repoPath)
          const canonicalRequested = requestedRepoPath ? canonicalPath(requestedRepoPath) : undefined
          const registeredMain = canonicalRequested
            ? deps.workspaceService.list().find(
                (w) =>
                  w.workspaceId !== '__harbor_bots__' &&
                  w.isMainWorktree &&
                  (canonicalPath(w.path) === canonicalRequested ||
                    canonicalPath(w.repoPath) === canonicalRequested)
              )
            : undefined
          if (!registeredMain) {
            return deny('受管 Bot 会话仅允许基于已注册主项目派生受管 Git Worktree，严禁注册或操作未注册系统目录')
          }
        }
        if (
          method === RPC_METHOD.TERMINAL_ATTACH ||
          method === RPC_METHOD.TERMINAL_CONTROL ||
          method === RPC_METHOD.TERMINAL_RESIZE
        ) {
          return deny('受管 Agent 进程无权附着、控制或调整宿主机用户交互终端')
        }
        if (method === RPC_METHOD.BOT_SET_MEMORY) {
          const targetBotId = asNonEmptyString(params.botId)
          if (!isGenuineBotCaller || !targetBotId || targetBotId !== callerSession!.botId) {
            return deny('受管 Agent 进程无权修改非本 Bot 的记忆')
          }
        }
        if (method === RPC_METHOD.MEMORY) {
          const action = asNonEmptyString(params.action)
          const targetBotId = asNonEmptyString(params.bot)
          if (action === 'review' || action === 'repair' || action === 'restore') {
            return deny('记忆修复仅限个人工作台')
          }
          if (action !== 'read' && action !== 'list') {
            if (!isGenuineBotCaller || !targetBotId || targetBotId !== callerSession!.botId) {
              return deny('受管 Agent 进程无权写入或删除非本 Bot 的记忆')
            }
          }
        }
        if (method === RPC_METHOD.AGENT_SEND_TURN) {
          if (!isGenuineBotCaller) {
            return deny('受管 Agent 进程无权跨会话注入提示词（agent.sendTurn）')
          }
          const explicitFrom = asNonEmptyString(params.fromBotSession)
          const effectiveFrom = conn.managedSessionId ?? explicitFrom
          if (conn.managedSessionId && explicitFrom && explicitFrom !== conn.managedSessionId) {
            return deny('受管 Bot 会话不能冒用其他父会话身份发送指令')
          }
          const targetId = asNonEmptyString(params.sessionId)
          const targetSession = targetId ? sessionService.getSession(targetId) : undefined
          if (
            !effectiveFrom ||
            !targetSession ||
            Boolean(targetSession.botId) ||
            targetSession.createdByBotId !== callerSession!.botId
          ) {
            return deny('受管 Agent 进程无权无合法委派上下文跨会话注入提示词（agent.sendTurn）')
          }
          if (targetSession.createdBySessionId !== effectiveFrom) {
            if (
              deps.workers?.open(targetSession.sessionId) ||
              (targetSession.activity && targetSession.activity !== 'idle')
            ) {
              return deny('该 Worker 当前仍有其他对话的在途未结派发单，无法跨对话抢占')
            }
          }
          if (conn.managedSessionId) {
            params = {
              ...params,
              fromBotSession: conn.managedSessionId
            }
          }
        }
        if (
          method.startsWith('daemon.') ||
          method.startsWith('hub.') ||
          method.startsWith('lan.') ||
          method.startsWith('evolution.') ||
          method === RPC_METHOD.NODE_MANAGE ||
          method === RPC_METHOD.NODE_CALL
        ) {
          return deny('受管 Agent 进程无权调用守护进程、Hub 与局域网配对、后台提炼或节点管理接口')
        }
        if (method === RPC_METHOD.SESSION_DELETE || method === RPC_METHOD.SESSION_PROMOTE_SIDE_CHAT) {
          return deny('受管 Agent 进程无权删除或升格会话')
        }
        if (method === RPC_METHOD.WORKSPACE_REMOVE) {
          if (!isGenuineBotCaller) {
            return deny('叶子执行会话无权移除项目工作区')
          }
          const targetWsId = asNonEmptyString(params.workspaceId)
          const targetWs = targetWsId ? deps.workspaceService.get(targetWsId) : undefined
          if (targetWs?.isMainWorktree) {
            return deny('受管 Agent 进程无权移除或销毁主项目工作区')
          }
        }
        if (
          method === RPC_METHOD.SESSION_STOP ||
          method === RPC_METHOD.SESSION_ARCHIVE ||
          method === RPC_METHOD.SESSION_RESTORE ||
          method === RPC_METHOD.SESSION_RENAME ||
          method === RPC_METHOD.AGENT_HIBERNATE ||
          method === RPC_METHOD.TERMINAL_KILL
        ) {
          if (!isGenuineBotCaller) {
            return deny('叶子执行会话无权操控或终止会话')
          }
          const targetId = asNonEmptyString(params.sessionId)
          const targetSession = targetId ? sessionService.getSession(targetId) : undefined
          if (
            !targetSession ||
            Boolean(targetSession.botId) ||
            targetSession.createdByBotId !== callerSession!.botId
          ) {
            return deny('Bot 会话无权操控用户手动创建的会话或其他 Bot 的会话')
          }
          const reason = projectWork(deps, callerSession!.sessionId).conflict(deps.workers?.latest(targetSession.sessionId))
          if (reason) return deny(reason)
          if (targetSession.createdBySessionId !== callerSessionId) {
            const canCrossConversationManage =
              method === RPC_METHOD.AGENT_HIBERNATE || method === RPC_METHOD.SESSION_ARCHIVE
            if (!canCrossConversationManage) {
              return deny('Bot 会话无权操控非本会话派发的无关会话')
            }
            if (
              deps.workers?.open(targetSession.sessionId) ||
              (targetSession.activity && targetSession.activity !== 'idle') ||
              (method === RPC_METHOD.SESSION_ARCHIVE &&
                Boolean(deps.workers?.archiveBlocker(targetSession.sessionId)))
            ) {
              return deny('该 Worker 当前仍有其他对话的在途未结派发单，无法跨对话休眠或归档')
            }
          }
        }
        if (method === RPC_METHOD.WORKER_LIST && isGenuineBotCaller && callerSession?.botId) {
          const botScope = params.scope === 'bot' || params.all === true
          params = {
            ...params,
            botId: callerSession.botId,
            ...(botScope
              ? { scope: 'bot', parentSessionId: undefined, fromBotSession: undefined }
              : conn.managedSessionId
                ? {
                    parentSessionId: conn.managedSessionId,
                    fromBotSession: conn.managedSessionId
                  }
                : {})
          }
        }
        if (!isGenuineBotCaller) {
          if (
            method === RPC_METHOD.WORKER_START ||
            method === RPC_METHOD.WORKER_SEND ||
            method === RPC_METHOD.WORKER_STOP ||
            method === RPC_METHOD.AGENT_CREATE ||
            method === RPC_METHOD.AGENT_IMPORT_EXTERNAL ||
            method === RPC_METHOD.TERMINAL_CREATE
          ) {
            return deny('仅 Bot 主会话可以创建或调度项目子会话')
          }
        } else if (conn.managedSessionId) {
          if (method === RPC_METHOD.WORKER_START) {
            const explicitParent = asNonEmptyString(params.parentSessionId)
            if (explicitParent && explicitParent !== conn.managedSessionId) {
              return deny('受管 Bot 会话不能冒用其他父会话身份发起委派')
            }
            params = {
              ...params,
              parentSessionId: conn.managedSessionId,
              fromBotSession: conn.managedSessionId
            }
          } else if (
            method === RPC_METHOD.WORKER_SEND ||
            method === RPC_METHOD.WORKER_STOP ||
            method === RPC_METHOD.WORKER_WAIT ||
            method === RPC_METHOD.WORKER_READ
          ) {
            const explicitFrom = asNonEmptyString(params.fromBotSession)
            if (explicitFrom && explicitFrom !== conn.managedSessionId) {
              return deny('受管 Bot 会话不能冒用其他父会话身份操作 Worker')
            }
            const explicitParent = asNonEmptyString(params.parentSessionId)
            if (
              (method === RPC_METHOD.WORKER_STOP || method === RPC_METHOD.WORKER_WAIT) &&
              explicitParent &&
              explicitParent !== conn.managedSessionId
            ) {
              return deny('受管 Bot 会话不能冒用其他父会话身份操作 Worker')
            }
            params = {
              ...params,
              fromBotSession: conn.managedSessionId
            }
          } else if (method === RPC_METHOD.AGENT_CREATE) {
            const explicitCreator = asNonEmptyString(params.createdBySessionId)
            if (explicitCreator && explicitCreator !== conn.managedSessionId) {
              return deny('受管 Bot 会话不能冒用其他父会话身份创建项目会话')
            }
            params = {
              ...params,
              createdBySessionId: conn.managedSessionId,
              createdByBotId: callerSession!.botId!
            }
          }
        }
      }

      if (method.startsWith('node.') && deps.onNodeRequest) {
        if ((remote && conn.trusted === false) || conn.clientKind === 'hook') {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '设备授权已失效或已被吊销'))
        }
        const onNodeRequest = deps.onNodeRequest
        // The peer sees a normal paired channel. Never ask its plugin manager
        // for paths or deployment rights on behalf of the isolated workbench.
        const input = params.input as Record<string, unknown> | undefined
        if (conn.hostWorkbench && method === RPC_METHOD.NODE_CALL &&
            input?.op === 'workbench' && input.method === RPC_METHOD.AGENT_PLUGINS) {
          const metadata = adapterMetadata(id, input.params)
          if (metadata.error) return metadata
          return rpcTry(id, 'UNAVAILABLE', '节点请求失败', async () => {
            const reply = await onNodeRequest(method, {
              nodeId: params.nodeId, input: { op: 'workbench', method: RPC_METHOD.AGENT_CATALOG, params: {} }
            }, conn) as RpcResponse
            if (reply.error) return reply
            return { id: reply.id, result: { ...metadata.result as object, catalog: reply.result } }
          })
        }
        return rpcTry(id, 'UNAVAILABLE', '节点请求失败', () => onNodeRequest(method, params, conn))
      }

      if (method.startsWith('hub.') && deps.onHubRequest) {
        if ((remote && conn.trusted === false) || conn.clientKind === 'hook') {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '设备授权已失效或已被吊销'))
        }
        return fromResult(
          id,
          await deps.onHubRequest(
            method,
            params,
            () =>
              !remote ||
              (conn.trusted !== false && !deps.securityAudit?.isDeviceRevoked(conn.deviceId ?? conn.id))
          )
        )
      }

      const routeHandler = Object.prototype.hasOwnProperty.call(methods, method)
        ? methods[method]
        : undefined
      if (!routeHandler) {
        return rpcErr(id, createHarborError('NOT_FOUND', `Unknown RPC method: ${method}`))
      }

      let release: (() => void) | undefined
      try { release = deps.admitBusiness?.(method, params) }
      catch (error) {
        return rpcErr(id, createHarborError('UNAVAILABLE', error instanceof Error ? error.message : 'Plugin unavailable'))
      }
      try { return await routeHandler({ id, method, params, conn, state, remote }) }
      finally { release?.() }
    },

    onPtyWrite(conn: DispatcherConnection, sessionId: SessionId, data: Uint8Array): void {
      if (!acceptsPtyInput(conn, sessionId)) return
      diagnostics.record({
        name: 'pty.write',
        source: endpoint(conn),
        target: 'service',
        connectionId: conn.id,
        sessionId,
        phase: 'stream'
      })
      ptyRuntime.write(sessionId, data)
      if (data.byteLength > 0) sessionService.touchSession(sessionId, 60_000)
    },

    onPtyFencedWrite(
      conn: DispatcherConnection,
      sessionId: SessionId,
      expectedFgPgid: number,
      data: Uint8Array
    ): void {
      if (!acceptsPtyInput(conn, sessionId)) return
      diagnostics.record({
        name: 'pty.fencedWrite',
        source: endpoint(conn),
        target: 'service',
        connectionId: conn.id,
        sessionId,
        phase: 'stream'
      })
      ptyRuntime.fencedWrite(sessionId, expectedFgPgid, data)
      if (data.byteLength > 0) sessionService.touchSession(sessionId, 60_000)
    },

    onPtyFlow(conn: DispatcherConnection, sessionId: SessionId, action: 'pause' | 'resume'): void {
      if (conn.managedAgent === true || conn.managedSessionId !== undefined || conn.trusted === false) {
        return
      }
      if (!control.canWrite(conn, sessionId)) return
      diagnostics.record({
        name: 'pty.flow',
        source: endpoint(conn),
        target: 'service',
        connectionId: conn.id,
        sessionId,
        phase: 'stream'
      })
      if (action === 'pause') {
        if (ptyRuntime.pause(sessionId).ok) paused.set(sessionId, conn)
      } else releaseFlow(sessionId)
    },

    onPermissionsChanged(conn: DispatcherConnection): void {
      const state = connections.get(conn.id)
      if (!state) return
      if (conn.trusted === false) {
        control.revoke(conn)
        for (const [sid, holder] of [...paused]) {
          if (holder === conn) releaseFlow(sid)
        }
        for (const sessionId of [...state.attachedPtySessions]) {
          state.attachedPtySessions.delete(sessionId)
          detach(conn, sessionId)
        }
        state.agentSubscriptions.clear()
      }
    }
  }

  return {
    handler: {
      ...handler,
      onRpcRequest: guardRequests(diagnostics, runtime, handler.onRpcRequest, authz)
    },
    dispose(): void {
      queue.dispose()
      unsubPtyData()
      unsubEventBus()
      connections.clear()
      if (!deps.diagnostics) diagnostics.dispose()
    }
  }
}
