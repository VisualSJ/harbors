import { createQueueHandler } from './message-queue.js'
import { createSettingsHandlers } from './handlers-settings.js'
import {
  createHarborError,
  DENY_ALL_DEVICE_CAPABILITIES,
  formatTaskSessionAuthor,
  hostKey,
  NON_RPC_AUTHZ_ACTIONS,
  resourceHost,
  TaskCommandSchema,
  TaskUnmergeRequestSchema,
  RPC_METHOD,
  type AuthzSubject,
  type RpcRequest,
  type RpcResponse,
  type ServerEvent,
  type SessionId,
  type SessionRecord
} from '@harbor/contracts'
import { RuntimeDiagnostics } from '@harbor/core'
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
import { endpoint, guardRequests } from './requests.js'
import {
  asNonEmptyString,
  asRecord,
  auditSubjectForConn,
  checkSessionAction,
  fromResult,
  rpcOk,
  rpcErr,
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
    if (conn.deviceCapabilities && conn.deviceCapabilities.terminalControl !== true) {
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
    let waitingForHost: string | undefined
    if (
      t.assigneeBotId &&
      !t.archived &&
      t.status === 'in_progress' &&
      (t.activeLaunchId !== undefined || sessionIds.length === 0 || t.dispatchRequestedAtMs !== undefined) &&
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
      ...(waitingForHost ? { waitingForHost } : {}),
      ...(primaryMirror ? { sessionMirror: primaryMirror } : {}),
      ...(Object.keys(sessionMirrors).length ? { sessionMirrors } : {})
    }
    return compact ? { ...mirrored, history: [] } : mirrored
  }

  const MANAGED_TASK_CREATE_ALLOWED_FIELDS: ReadonlySet<string> = new Set([
    'title',
    'description',
    'acceptance',
    'priority',
    'planned',
    'due',
    'tags',
    'parent',
    'depends',
    'assigneeBotId'
  ])

  function taskHasSession(task: import('@harbor/contracts').TaskRecord, sessionId: string): boolean {
    const ids = task.sessionIds?.length ? task.sessionIds : task.sessionId ? [task.sessionId] : []
    const localNodeId = ctx.deps.tasks?.getNodeId()
    const qualified = localNodeId ? hostKey(localNodeId, sessionId) : undefined
    return ids.some((sid) => sid === sessionId || (qualified !== undefined && sid === qualified))
  }

  function isTaskVisibleToManagedSession(
    task: import('@harbor/contracts').TaskRecord,
    sessionId: string
  ): boolean {
    if (taskHasSession(task, sessionId)) return true
    const localNodeId = ctx.deps.tasks?.getNodeId()
    const qualified = localNodeId ? hostKey(localNodeId, sessionId) : undefined
    return (
      task.author === formatTaskSessionAuthor(sessionId) ||
      (qualified !== undefined && task.author === formatTaskSessionAuthor(qualified))
    )
  }

  function matchVisibleTaskRef(
    visibleRows: readonly import('@harbor/contracts').TaskRecord[],
    ref?: string | number | null
  ): import('@harbor/contracts').TaskRecord | undefined {
    if (ref === undefined || ref === null) return undefined
    const raw = String(ref).trim()
    if (!raw) return undefined
    const exact = visibleRows.find((t) => t.id === raw)
    if (exact) return exact
    if (/^\d+$/.test(raw)) {
      const num = Number(raw)
      const legacy = visibleRows.find((t) => t.legacyLocalId === num)
      if (legacy) return legacy
    }
    const matches = visibleRows.filter((t) => t.id.startsWith(raw))
    return matches.length === 1 ? matches[0] : undefined
  }

  function hasDisallowedManagedTaskTopLevelParams(params: Readonly<Record<string, unknown>>): boolean {
    return (
      params.at !== undefined ||
      params.minutes !== undefined ||
      params.recurrence !== undefined ||
      params.keepCurrentInstance !== undefined ||
      params.endRecurrence !== undefined ||
      params.runNowSafetyMode !== undefined ||
      params.runNowNativeLaunchMode !== undefined ||
      params.sessionId !== undefined ||
      params.sessionSnapshot !== undefined
    )
  }

  function isManagedAllowedTaskCreate(params: Readonly<Record<string, unknown>>): boolean {
    if (params.action !== 'create') return false
    if (params.id !== undefined || params.version !== undefined) return false
    if (hasDisallowedManagedTaskTopLevelParams(params)) return false
    if (!params.fields || typeof params.fields !== 'object' || Array.isArray(params.fields)) return false
    const rawFields = asRecord(params.fields)
    if (typeof rawFields.title !== 'string' || rawFields.title.trim().length === 0) return false
    const presentKeys = Object.keys(rawFields).filter((k) => rawFields[k] !== undefined)
    return presentKeys.every((k) => MANAGED_TASK_CREATE_ALLOWED_FIELDS.has(k))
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
    const isLeafWorker = !callerSession.botId && Boolean(callerSession.createdByBotId)
    if (isLeafWorker) {
      return '叶子 Worker 会话无权创建任务'
    }
    if (callerSession.sideOfSessionId) {
      return '旁路侧聊会话无权创建任务'
    }
    return undefined
  }

  function isManagedTitleOnlyEdit(params: Readonly<Record<string, unknown>>): boolean {
    if (params.action !== 'edit') return false
    if (hasDisallowedManagedTaskTopLevelParams(params)) {
      return false
    }
    const rawFields = asRecord(params.fields)
    const presentKeys = Object.keys(rawFields).filter((k) => rawFields[k] !== undefined)
    return (
      presentKeys.length === 1 &&
      presentKeys[0] === 'title' &&
      typeof rawFields.title === 'string' &&
      rawFields.title.trim().length > 0
    )
  }

  const ctx: DispatcherContext = {
    deps,
    connections,
    control,
    withApprovals,
    denied: (id, sessionId, action) =>
      checkSessionAction(sessionService.getSession(sessionId), id, action),
    releaseFlow,
    detach
  }

  const { methods: agents, queued } = createAgentHandlers(ctx)
  const queue = createQueueHandler(ctx, queued)
  const methods: RpcMethodTable = {
    [RPC_METHOD.AGENT_QUEUE]: queue.handle,
    ...createSettingsHandlers(ctx),
    ...createSystemHandlers(ctx),
    ...createWorkspaceHandlers(ctx),
    ...createSessionHandlers(ctx),
    ...createTerminalHandlers(ctx),
    ...agents, ...createWorkerHandlers(ctx,agents),
    [RPC_METHOD.MEMORY]: async ({id,params}) => {
      if (!deps.manageMemory) return rpcErr(id, createHarborError('UNAVAILABLE', 'Memory unavailable'))
      try {
        return rpcOk(id, await deps.manageMemory(params as import('@harbor/contracts').RequestParams<'memory.manage'>))
      } catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : 'Memory error'))
      }
    },
    [RPC_METHOD.EVOLUTION_STATUS]: async ({ id, params }) => {
      if (!deps.evolution) return rpcErr(id, createHarborError('UNAVAILABLE', 'Evolution service unavailable'))
      const bot = asNonEmptyString(params.bot)
      if (!bot) return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'bot is required'))
      try {
        return rpcOk(id, await deps.evolution.getStatus(bot))
      } catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : 'Evolution status error'))
      }
    },
    [RPC_METHOD.EVOLUTION_DISMISS]: async ({ id, params }) => {
      if (!deps.evolution) return rpcErr(id, createHarborError('UNAVAILABLE', 'Evolution service unavailable'))
      const bot = asNonEmptyString(params.bot)
      const text = asNonEmptyString(params.text)
      if (!bot || !text) return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'bot and text are required'))
      try {
        return rpcOk(
          id,
          await deps.evolution.dismissCandidate({
            botId: bot,
            text,
            signature: asNonEmptyString(params.signature)
          })
        )
      } catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : 'Evolution dismiss error'))
      }
    },
    [RPC_METHOD.EVOLUTION_RUN]: async ({ id, params }) => {
      if (!deps.evolution) return rpcErr(id, createHarborError('UNAVAILABLE', 'Evolution service unavailable'))
      const bot = asNonEmptyString(params.bot)
      if (!bot) return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'bot is required'))
      try {
        return rpcOk(
          id,
          await deps.evolution.runNow({
            botId: bot,
            resume: params.resume === true,
            force: params.force === true
          })
        )
      } catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : 'Evolution run error'))
      }
    },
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
      const allTasks = ctx.deps.tasks?.list() ?? []
      if (conn.managedAgent || conn.managedSessionId) {
        const callerSession = resolveActiveManagedCallerSession(conn)
        if (!callerSession) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '受管 Agent 进程缺少有效的活跃会话身份，无权读取任务'))
        }
        const verifiedSessionId = callerSession.sessionId
        const boundOnly = params.boundOnly === true
        return rpcOk(
          id,
          allTasks
            .filter((t) =>
              boundOnly
                ? taskHasSession(t, verifiedSessionId)
                : isTaskVisibleToManagedSession(t, verifiedSessionId)
            )
            .map((t) => projectTask(t, false))
        )
      }
      return rpcOk(id, allTasks.map(t =>
        projectTask(t, params.compact === true && String(params.selected ?? '') !== t.id &&
          !(typeof params.selected === 'number' && params.selected === t.legacyLocalId))
      ))
    },
    [RPC_METHOD.TASK_CHANGE]: async ({ id, params, conn }) => {
      if (!ctx.deps.tasks) return rpcErr(id, createHarborError('UNAVAILABLE', 'Tasks unavailable'))
      const parsed = TaskCommandSchema.safeParse(params)
      if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '无效任务参数'))
      if (conn.managedAgent || conn.managedSessionId) {
        const callerSession = resolveActiveManagedCallerSession(conn)
        if (!callerSession) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '受管 Agent 进程缺少有效的活跃会话身份，无权修改任务'))
        }
        const verifiedSessionId = callerSession.sessionId
        const visibleTasks = ctx.deps.tasks
          .list()
          .filter((t) => isTaskVisibleToManagedSession(t, verifiedSessionId))

        if (parsed.data.action === 'create') {
          const ineligible = checkManagedTaskCreateEligibility(conn)
          if (ineligible) {
            return rpcErr(id, createHarborError('UNAUTHORIZED', ineligible))
          }
          if (!isManagedAllowedTaskCreate(params)) {
            return rpcErr(
              id,
              createHarborError(
                'UNAUTHORIZED',
                '受管会话仅允许创建无定时、无权限覆盖、无会话绑定的待办草稿任务'
              )
            )
          }
          const nextFields = { ...parsed.data.fields }
          if (nextFields.parent !== undefined && nextFields.parent !== null) {
            const matchedParent = matchVisibleTaskRef(visibleTasks, nextFields.parent)
            if (!matchedParent) {
              return rpcErr(
                id,
                createHarborError('UNAUTHORIZED', '引用的父任务不存在或不属于当前会话可见范围')
              )
            }
            nextFields.parent = matchedParent.id
          }
          if (nextFields.depends !== undefined) {
            const resolvedDepends: string[] = []
            for (const depRef of nextFields.depends) {
              const matchedDep = matchVisibleTaskRef(visibleTasks, depRef)
              if (!matchedDep) {
                return rpcErr(
                  id,
                  createHarborError('UNAUTHORIZED', '引用的依赖任务不存在或不属于当前会话可见范围')
                )
              }
              resolvedDepends.push(matchedDep.id)
            }
            nextFields.depends = resolvedDepends
          }
          try {
            const created = ctx.deps.tasks.command(
              { ...parsed.data, fields: nextFields },
              { kind: 'managed_session', sessionId: verifiedSessionId }
            )
            ctx.deps.onTasksChanged?.()
            return rpcOk(id, projectTask(created, false))
          } catch (error) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : '任务创建失败')
            )
          }
        }

        const allowedOp =
          parsed.data.action === 'comment' ||
          isManagedTitleOnlyEdit(params)
        if (!allowedOp) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '受管会话仅允许受控创建待办草稿、修改可见任务标题或添加备注'))
        }
        const target = matchVisibleTaskRef(visibleTasks, parsed.data.id)
        if (!target) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '只能修改当前会话可见的任务'))
        }
        try {
          const updated = ctx.deps.tasks.command(
            { ...parsed.data, id: target.id },
            { kind: 'managed_session', sessionId: verifiedSessionId }
          )
          ctx.deps.onTasksChanged?.()
          return rpcOk(id, projectTask(updated, false))
        } catch (error) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : '任务操作失败'))
        }
      }
      try {
        const updated = ctx.deps.tasks.command(parsed.data, { kind: 'user' })
        ctx.deps.onTasksChanged?.()
        return rpcOk(id, projectTask(updated, false))
      } catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : '任务操作失败'))
      }
    },
    [RPC_METHOD.TASK_SYNC_LOG]: ({ id }) => {
      if (!ctx.deps.tasks) return rpcErr(id, createHarborError('UNAVAILABLE', 'Tasks unavailable'))
      const meta = ctx.deps.getTaskSyncMeta?.()
      return rpcOk(id, {
        nodeId: meta?.nodeId || ctx.deps.tasks.getNodeId(),
        ...(meta?.localName ? { localName: meta.localName } : {}),
        batches: ctx.deps.tasks.listMergeBatches(),
        peers: ctx.deps.tasks.listSyncPeers(),
        clockDrifts: meta?.clockDrifts ?? []
      })
    },
    [RPC_METHOD.TASK_UNMERGE_PREVIEW]: ({ id, params }) => {
      if (!ctx.deps.tasks) return rpcErr(id, createHarborError('UNAVAILABLE', 'Tasks unavailable'))
      const parsed = TaskUnmergeRequestSchema.safeParse(params)
      if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '请指定要回滚的批次或来源设备'))
      return rpcOk(id, ctx.deps.tasks.previewUnmerge(parsed.data))
    },
    [RPC_METHOD.TASK_UNMERGE]: async ({ id, params, conn }) => {
      if (!ctx.deps.tasks) return rpcErr(id, createHarborError('UNAVAILABLE', 'Tasks unavailable'))
      const parsed = TaskUnmergeRequestSchema.safeParse(params)
      if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '请指定要回滚的批次或来源设备'))
      try {
        const preview = ctx.deps.tasks.previewUnmerge(parsed.data)
        // Step 1: disconnect syncTasks before purging locally so no tombstone or re-sync occurs.
        for (const peerId of preview.peerNodeIds) {
          await ctx.deps.disableTaskSyncPeer?.(peerId)
        }
        let stoppedSessions: string[] = []
        if (parsed.data.stopSessions && preview.activeLocalSessions.length > 0 && ctx.deps.stopLocalTaskSessions) {
          stoppedSessions = await ctx.deps.stopLocalTaskSessions(preview.activeLocalSessions)
        }
        // Step 2: strictly local Before-Image reverse replay & physical purge.
        const outcome = ctx.deps.tasks.unmerge(parsed.data)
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
        return rpcOk(id, { ...outcome, stoppedSessions })
      } catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : '回滚剥离失败'))
      }
    },
    ...createBotHandlers(ctx)
  }

  const authz = deps.authz ?? createDefaultAuthzPort()

  function subjectForConnection(conn: DispatcherConnection): AuthzSubject {
    if (endpoint(conn) === 'device') {
      return {
        kind: 'remote_device',
        deviceId: conn.deviceId ?? conn.id,
        fullTrust: conn.fullTrust === true,
        capabilities: conn.deviceCapabilities ?? DENY_ALL_DEVICE_CAPABILITIES
      }
    }
    return {
      kind: 'local_admin',
      clientKind: conn.clientKind === 'cli' || conn.clientKind === 'hook' ? conn.clientKind : 'frontend'
    }
  }

  /**
   * Unified push/subscription filter cutpoint for real-time downgrade/revocation (M2.3/M2.5).
   */
  function canReceivePtyData(conn: DispatcherConnection, sessionId: SessionId): boolean {
    if (conn.deviceCapabilities && endpoint(conn) !== 'device') {
      return conn.deviceCapabilities.terminalRead === true || conn.deviceCapabilities.terminalControl === true
    }
    return authz.authorize({
      subject: subjectForConnection(conn),
      action: NON_RPC_AUTHZ_ACTIONS.PTY_DATA,
      resource: { kind: 'terminal', id: sessionId }
    }).allowed
  }

  /**
   * Unified event subscription filter cutpoint for real-time downgrade/revocation (M2.3/M2.5).
   */
  function canReceiveEvent(conn: DispatcherConnection, event: ServerEvent): boolean {
    if (conn.clientKind === 'hook') return false
    const eventKind = (event as { readonly kind: string }).kind
    if (eventKind === 'task' || eventKind === 'task.changed') {
      if (endpoint(conn) === 'device' || conn.deviceCapabilities) {
        return conn.deviceCapabilities?.taskRead === true
      }
      return true
    }
    if (conn.deviceCapabilities && endpoint(conn) !== 'device') {
      if (eventKind === 'agent' || eventKind === 'agent.historyGap' || eventKind === 'session' || eventKind === 'bot' || eventKind === 'workspace' || eventKind === 'quota') {
        if (conn.deviceCapabilities.workspaceRead !== true) return false
      }
      if (eventKind === 'terminal') {
        if (conn.deviceCapabilities.terminalRead !== true && conn.deviceCapabilities.terminalControl !== true) {
          return false
        }
      }
    }
    if (event.kind === 'hub' || event.kind === 'node') {
      if (endpoint(conn) === 'device') {
        if (!(event.kind === 'node' && conn.multiHost && conn.clientKind === 'remote')) {
          return false
        }
        if (event.kind === 'node' && event.payload.topic === 'tasks') {
          if (conn.deviceCapabilities?.taskRead !== true) {
            return false
          }
        }
      }
    }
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
    if (event.kind === 'settings' || event.kind === 'workspace' || event.kind === 'session' || event.kind === 'bot' || event.kind === 'quota') {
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

        if (method === RPC_METHOD.HUB_MANAGE || method === RPC_METHOD.DAEMON_PLUGINS ||
            method === RPC_METHOD.NODE_MANAGE || method === RPC_METHOD.DAEMON_AUTOSTART) {
          return deny('受管进程不能管理设备信任、插件或自启')
        }
        if (method.startsWith('task.')) {
          if (!resolveActiveManagedCallerSession(conn)) {
            return deny('受管 Agent 进程缺少有效的活跃会话身份，无权访问任务')
          }
          if (method === RPC_METHOD.TASK_LIST) {
            // Scoped strictly to conn.managedSessionId inside TASK_LIST handler
          } else if (method === RPC_METHOD.TASK_CHANGE) {
            const taskAction = asNonEmptyString(params.action)
            if (taskAction === 'create') {
              const ineligible = checkManagedTaskCreateEligibility(conn)
              if (ineligible) return deny(ineligible)
              if (!isManagedAllowedTaskCreate(params)) {
                return deny('受管会话仅允许创建无定时、无权限覆盖、无会话绑定的待办草稿任务')
              }
            } else if (taskAction === 'comment' || isManagedTitleOnlyEdit(params)) {
              // Visibility and author enforcement happen inside TASK_CHANGE handler
            } else {
              return deny('受管会话仅允许读取可见任务、受控创建待办草稿、修改标题或添加备注')
            }
          } else {
            return deny('受管会话仅允许读取可见任务、受控创建待办草稿、修改标题或添加备注')
          }
        }
        if (method === RPC_METHOD.AGENT_APPROVE) {
          return deny('受管 Agent 进程无权自行或代为批准工具权限（agent.approve），必须由人工审批')
        }
        if (
          method === RPC_METHOD.SETTINGS_SAVE ||
          method === RPC_METHOD.WORKSPACE_UPDATE ||
          method === RPC_METHOD.WORKSPACE_REGISTER ||
          method === RPC_METHOD.WORKSPACE_CREATE ||
          method === RPC_METHOD.BOT_UPDATE ||
          method === RPC_METHOD.BOT_CREATE ||
          method === RPC_METHOD.BOT_REMOVE ||
          method === RPC_METHOD.BOT_CREATE_SESSION ||
          method === RPC_METHOD.AGENT_SET_CONFIG
        ) {
          return deny('受管 Agent 进程无权修改全局、工作区、Bot 或会话执行权限与安全配置')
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
            targetSession.createdBySessionId !== effectiveFrom ||
            targetSession.createdByBotId !== callerSession!.botId
          ) {
            return deny('受管 Agent 进程无权无合法委派上下文跨会话注入提示词（agent.sendTurn）')
          }
          if (conn.managedSessionId) {
            params = {
              ...params,
              fromBotSession: conn.managedSessionId
            }
          }
        }
        if (
          method === RPC_METHOD.AGENT_PLUGINS &&
          (params.action === 'installLink' || params.action === 'uninstall')
        ) {
          return deny('受管 Agent 进程无权挂载或卸载自定义 Agent 适配器')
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
          if (!targetSession || targetSession.createdBySessionId !== callerSessionId) {
            return deny('Bot 会话无权操控非本会话派发的无关会话')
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
            return deny('普通项目会话与项目 Worker 属于叶子执行节点，无权派发子会话或孙子 Worker')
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
          } else if (method === RPC_METHOD.WORKER_SEND || method === RPC_METHOD.WORKER_STOP) {
            const explicitFrom = asNonEmptyString(params.fromBotSession)
            if (explicitFrom && explicitFrom !== conn.managedSessionId) {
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
        if ((remote && !conn.fullTrust && (!conn.multiHost || method === 'node.manage')) || conn.clientKind === 'hook') return rpcErr(id, createHarborError('INVALID_ARGUMENT', '请使用已确认完整信任的个人工作台管理主机'))
        try {
          return rpcOk(id, await deps.onNodeRequest(method, params, conn))
        } catch (error) {
          return rpcErr(id, createHarborError('UNAVAILABLE', error instanceof Error ? error.message : '节点请求失败'))
        }
      }

      if (method.startsWith('hub.') && deps.onHubRequest) {
        if ((remote && !conn.fullTrust) || conn.clientKind === 'hook') {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '请使用已确认完整信任的个人工作台管理连接与设备授权'))
        }
        return fromResult(id, await deps.onHubRequest(method, params, () => !remote || (conn.fullTrust === true && !deps.securityAudit?.isDeviceRevoked(conn.deviceId ?? conn.id))))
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
      if (conn.managedAgent === true || conn.managedSessionId !== undefined) {
        return
      }
      if (conn.deviceCapabilities && conn.deviceCapabilities.terminalRead !== true && conn.deviceCapabilities.terminalControl !== true) {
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
      const caps = conn.deviceCapabilities
      const canControlTerminal = !caps || caps.terminalControl === true
      const canReadTerminal = !caps || caps.terminalRead === true || caps.terminalControl === true
      const canReadWorkspace = !caps || caps.workspaceRead === true
      if (!canControlTerminal) {
        control.revoke(conn)
        for (const [sid, holder] of [...paused]) {
          if (holder === conn) releaseFlow(sid)
        }
      }
      if (!canReadTerminal) {
        for (const sessionId of [...state.attachedPtySessions]) {
          state.attachedPtySessions.delete(sessionId)
          detach(conn, sessionId)
        }
      }
      if (!canReadWorkspace) {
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
