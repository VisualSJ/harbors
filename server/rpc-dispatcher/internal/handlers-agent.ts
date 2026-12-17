import { workerDirectory } from '@harbor/core'
import { randomUUID } from 'node:crypto'
import type { WorkerDispatch } from '@harbor/contracts'
import {
  CHAT_ATTACHMENT_LIMITS,
  resolveDefaults,
  createHarborError,
  RPC_METHOD,
  type AgentKind
} from '@harbor/contracts'
import {
  asNonEmptyString,
  asOptionalBoolean,
  asOptionalInt,
  asOptionalString,
  asOptionalStringArray,
  asOptionalStringRecord,
  fromResult,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcCallContext,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createAgentHandlers(ctx: DispatcherContext) {
  const { workspaceService, sessionService, agentSupervisor, botService } = ctx.deps
  const { withApprovals, denied } = ctx

  const decisionLocked = (id: string, session: string) =>
    rpcErr(
      id,
      createHarborError(
        'CONFLICT',
        ctx.deps.tasks?.decisionBlock(session) ?? '当前只读，请先完成讨论或打回交付。等待审批时可拒绝该请求。'
      )
    )
  const reviewLocked = (id: string) =>
    rpcErr(
      id,
      createHarborError(
        'CONFLICT',
        '等待用户验收，不能派发新的 Worker 指令。请只读查询进度，修改前请用户打回。'
      )
    )

  const { workers, tasks } = ctx.deps
  function reserve(
    id: string,
    params: Record<string, unknown>,
    parent: string,
    worker: string,
    title: string,
    beforeSeq: number,
    bot: boolean,
    replying = false
  ) {
    const owner = sessionService.getSession(parent)
    if (
      !workers ||
      !sessionService.acceptsRuntimeInput(parent) ||
      !owner?.botId ||
      owner.management !== 'active' ||
      owner.createdByBotId
    )
      return rpcErr(id, createHarborError('CONFLICT', 'Worker requires an active Bot conversation'))
    try {
      const state = tasks?.notificationState(parent)
      const binding = state?.binding ?? ''
      const current = binding ? Number(binding.split('/')[0]) : null
      const previous = workers.latest(worker)
      if ((state?.paused && !replying) || state?.retired) throw Error('The current task is not accepting work')
      if (params.taskId !== undefined && params.taskId !== null && params.taskId !== current)
        throw Error('Selected task must match the current conversation')
      if (
        previous &&
        previous.taskId !== current &&
        previous.taskBinding !== (binding || null) &&
        params.taskId === undefined
      )
        throw Error('Task changed. Select the current task explicitly or start a new Worker.')
      return workers.start({
        workerSessionId: worker,
        parentSessionId: parent,
        botId: owner.botId,
        requestId: asNonEmptyString(params.requestId) ?? id,
        title,
        beforeSeq,
        binding,
        unlinked: params.taskId === null || (params.taskId === undefined && previous?.taskId === null),
        source: bot ? 'bot' : 'user'
      })
    } catch (e) {
      return rpcErr(id, createHarborError('CONFLICT', e instanceof Error ? e.message : 'Cannot dispatch'))
    }
  }
  async function track<T extends { ok: true } | { ok: false; error: { code: string; message: string } }>(
    dispatch: WorkerDispatch | undefined,
    run: () => Promise<T>
  ) {
    try {
      const result = await run()
      if (dispatch && !result.ok)
        workers!.fail(
          dispatch.dispatchId,
          result.error.message,
          ['TIMEOUT', 'OUTCOME_UNKNOWN'].includes(result.error.code)
        )
      return result
    } catch (error) {
      if (dispatch) workers!.fail(dispatch.dispatchId, 'Check the Agent history before retrying', true)
      throw error
    }
  }
  const handleSubscription = ({ id, method, params, state, remote }: RpcCallContext) =>
    state.agentSubscriptions.handle(id, method, params, remote)

  async function send(id: string, params: Record<string, unknown>,
    conn: RpcCallContext['conn'] | undefined, interactionReply?: boolean, beforeSend?: () => boolean) {
    const frontend = !conn || (conn.transport === 'ws' && (conn.clientKind === 'frontend' || conn.multiHost === true))
    const sessionId = asNonEmptyString(params.sessionId)
    const content = asOptionalString(params.content)
    if (!sessionId || content === undefined) {
      return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId and content are required'))
    }
    const source = asNonEmptyString(params.fromBotSession)
    const worker = sessionService.getSession(sessionId)
    if (source) {
      if (conn?.transport !== 'unix' || conn.clientKind !== 'cli' || worker?.createdBySessionId !== source)
        return rpcErr(
          id,
          createHarborError('CONFLICT', 'Only the originating Bot conversation may dispatch')
        )
      const owner = sessionService.getSession(source)?.botId
      if (!owner || worker?.createdByBotId !== owner)
        return reviewLocked(id)
    }
    const interrupt = asOptionalBoolean(params.interrupt)
    const refs = params.attachments === undefined ? [] : params.attachments
    const invalid = (message: string) => rpcErr(id, createHarborError('INVALID_ARGUMENT', message))
    if (
      !Array.isArray(refs) ||
      refs.length > CHAT_ATTACHMENT_LIMITS.count ||
      refs.some((ref) => !ref || typeof ref.id !== 'string' || Object.keys(ref).length !== 1)
    )
      return invalid('Expected at most eight attachment IDs')
    if (interrupt && refs.length) return invalid('Cannot interrupt with attachments')
    const stopping = interrupt && !content.trim()
    if (!stopping && worker?.createdBySessionId && tasks?.reviewing(worker.createdBySessionId)) return reviewLocked(id)
    if (!stopping && !content.trim() && !refs.length) return invalid('Content or attachments required')
    if (worker?.botId && !content.trim() && refs.length && ctx.deps.tasks?.readOnly(sessionId))
      return invalid('A decision reply requires text')
    if (!stopping && source && ctx.deps.tasks?.readOnly(source)) return decisionLocked(id, source)
    const parent = worker?.createdBySessionId
    const pending = ctx.deps.interactions?.pending(sessionId)
    if (!stopping && ((parent && ctx.deps.interactions?.pending(parent)) ||
        (pending && !interactionReply && (source || pending.busy)))) return decisionLocked(id, parent || sessionId)
    // A queued continuation waits for this dispatch. Only an explicit user reply
    // to the same live input request can pass the queue lock.
    const inputDispatch = parent && !source && !stopping && worker?.status === 'waiting_input'
      ? workers?.open(sessionId) : undefined
    const replying = !!(parent && inputDispatch?.status === 'waiting_input' &&
      inputDispatch.parentSessionId === parent && inputDispatch.taskBinding && params.taskId !== null &&
      frontend && tasks?.canReplyWhileQueued(parent, inputDispatch.taskBinding))
    if (!stopping && parent && tasks?.readOnly(parent) && !replying) return decisionLocked(id, parent)
    if (!stopping && parent && workers) {
      const prior = workers.prior(parent, asNonEmptyString(params.requestId) ?? id)
      if (prior)
        return prior.workerSessionId === sessionId
          ? rpcOk(id, {
              sessionId,
              workerId: sessionId,
              dispatchId: prior.dispatchId,
              dispatchStatus: prior.status,
              beforeSeq: prior.beforeSeq
            })
          : rpcErr(id, createHarborError('CONFLICT', 'Request already assigned to a different Worker'))
    }
    const rejected = denied(id, sessionId, interrupt ? 'interrupt' : 'send')
    if (rejected) return rejected
    const store = ctx.deps.queues
    if (stopping && conn && store) {
      const q = store.get(sessionId)
      q.stopSeq = ctx.deps.queueTurn?.(sessionId).seq
      delete q.insertSeq
      if (q.items.length && !q.paused) q.paused = 'stopped'
      store.put(sessionId, q)
    }
    const beforeSeq = agentSupervisor.lastAgentSeq(sessionId)
    const chat =
      worker?.botId &&
      !source &&
      !worker.createdByBotId && frontend
    const waiting = chat && stopping ? ctx.deps.tasks?.waitingForReply(sessionId) : undefined
    const decision =
      chat && content.trim() && worker.botId
        ? ctx.deps.tasks?.prepareTurn(sessionId, worker.botId, content, params.discussionOnly === true)
        : undefined
    if (params.discussionOnly === true && !decision && !(interactionReply && pending)) return invalid('提问会话已变更，请刷新后重试')
    const batch = refs.length
      ? ctx.deps.attachments?.acquire(
          sessionId,
          refs.map((ref) => ref.id)
        )
      : undefined
    if (refs.length && !batch) return invalid('Invalid or unavailable attachments, or total exceeds 20 MiB')
    let res
    let dispatch: WorkerDispatch | undefined
    try {
      for (const attachment of batch?.attachments ?? []) {
        const capability = attachment.kind === 'image' ? 'images' : 'files'
        if (!worker?.attachmentCapabilities?.[capability])
          return invalid('Session does not support ' + capability)
      }
      if (!stopping && parent && workers) {
        const entry = reserve(id, params, parent, sessionId, content || 'Attachments', beforeSeq, !!source, replying)
        if (!('dispatchId' in entry)) return entry
        dispatch = entry
      }
      const workerContext =
        chat && !stopping
          ? workers?.context(sessionId, tasks?.notificationState(sessionId).binding ?? '')
          : undefined
      const userMessage = !stopping && !source && !parent && frontend && !!content.trim() || undefined
      const readOnly = stopping ? undefined : (pending && (!interactionReply || params.discussionOnly === true))
        || tasks?.readOnly(sessionId)
      res = await track(dispatch, () =>
        agentSupervisor.sendTurn(
          sessionId,
          content,
          beforeSend || userMessage || batch || decision || workerContext || interrupt !== undefined || readOnly
            ? { beforeSend, userMessage, interrupt, decision, workerContext, attachments: batch?.attachments, readOnly }
            : undefined
        )
      )
    } finally {
      batch?.finish(res?.ok === true)
    }
    if (!dispatch && res.ok && source && !stopping)
      ctx.deps.notifications?.watch(sessionId, source, beforeSeq)
    if (res.ok && decision) tasks?.replySent(sessionId, decision.version, decision.taskId, decision.message)
    if (res.ok && waiting) {
      try {
        ctx.deps.tasks?.command({
          action: 'discuss',
          id: waiting.id,
          version: waiting.version,
          session: sessionId
        })
      } catch {
        return rpcErr(id, createHarborError('CONFLICT', '已停止会话，任务状态有变化，请核对待决事项'))
      }
    }
    return fromResult(id, res, () => ({
      sessionId,
      sent: true,
      beforeSeq,
      ...(dispatch
        ? {
            workerId: sessionId,
            dispatchId: dispatch.dispatchId,
            dispatchStatus: workers?.get(dispatch.dispatchId)?.status
          }
        : {})
    }))
  }

  const methods: RpcMethodTable = {
    [RPC_METHOD.AGENT_CATALOG]: async ({ id }) => rpcOk(id, await agentSupervisor.catalog()),

    [RPC_METHOD.AGENT_CREATE]: async ({ id, params, conn }) => {
      const workspaceId = asNonEmptyString(params.workspaceId)
      const kind = (asNonEmptyString(params.agentKind) ?? asNonEmptyString(params.kind)) as
        | AgentKind
        | undefined
      if (!workspaceId || !kind) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId and agentKind are required'))
      }

      const mode =
        params.mode === 'pty'
          ? 'pty'
          : params.mode === undefined || params.mode === 'structured'
            ? 'structured'
            : null
      if (mode === null) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'mode must be "structured" or "pty"'))
      }

      const project = workspaceService.get(workspaceId)
      if (!project) return rpcErr(id, createHarborError('NOT_FOUND', 'Workspace not found: ' + workspaceId))
      let cwd = project.path
      if (params.cwd !== undefined && params.cwd !== cwd) {
        const requested = asNonEmptyString(params.cwd)
        if (!requested) return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Expected a working directory'))
        try { cwd = await workerDirectory(project.path, requested) }
        catch { return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid project working directory')) }
      }

      const title = asOptionalString(params.title)
      const model = asNonEmptyString(params.model)
      const initialPrompt = asOptionalString(params.initialPrompt)
      const createdBySessionId = asNonEmptyString(params.createdBySessionId)
      const parent = createdBySessionId ? sessionService.getSession(createdBySessionId) : undefined
      const createdByBotId = asNonEmptyString(params.createdByBotId) ?? parent?.botId ?? undefined
      if (params.createdBySessionId !== undefined) {
        if (
          !parent?.botId ||
          parent.botId !== createdByBotId ||
          parent.management !== 'active' ||
          !botService?.get(parent.botId)
        ) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Worker origin or project'))
        }
      }
      if (createdBySessionId && (ctx.deps.tasks?.readOnly(createdBySessionId) || ctx.deps.interactions?.pending(createdBySessionId))) return decisionLocked(id, createdBySessionId)
      if (createdBySessionId && ctx.deps.tasks?.reviewing(createdBySessionId)) return reviewLocked(id)
      const defaultSafetyMode = asNonEmptyString(params.defaultSafetyMode)
      if (createdByBotId && defaultSafetyMode && !['auto', 'default'].includes(defaultSafetyMode))
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Worker safety mode'))
      const env = asOptionalStringRecord(params.env)
      const commandOverride = asNonEmptyString(params.commandOverride)
      const argsOverride = asOptionalStringArray(params.argsOverride)

      if (createdByBotId) {
        const owner = botService?.get(createdByBotId)
        const policy = owner?.workerSafetyMode && owner.workerSafetyMode !== 'inherit'
          ? owner.workerSafetyMode : owner?.safetyMode
        if ((defaultSafetyMode === 'default' || (policy && policy !== 'compat')) &&
            (mode === 'pty' || commandOverride || argsOverride))
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', '指定 Worker 权限需要标准结构化 Agent'))
      }

      if (mode === 'pty') {
        let ptyCommand = commandOverride
        if (!ptyCommand) {
          const catalog = await agentSupervisor.catalog()
          const entry = catalog.find((item) => item.kind === kind)
          ptyCommand = entry?.resolvedBinaryPath ?? entry?.defaultCommand ?? kind
        }
        const guarded = createdByBotId && ctx.deps.guardWorker?.(ptyCommand, argsOverride ?? [], workspaceId)
        const termRes = await sessionService.createTerminalSession({
          workspaceId,
          cwd,
          title: title ?? `${kind} (pty)`,
          command: guarded ? guarded[0] : ptyCommand,
          agentKind: kind,
          createdBySessionId,
          createdByBotId,
          args: guarded ? [...guarded[1]] : argsOverride,
          env: createdByBotId ? { ...env, HARBOR_WORKER_OWNER: createdByBotId } : env
        })
        if (!termRes.ok) {
          return rpcErr(id, termRes.error)
        }
        return rpcOk(id, withApprovals(termRes.value.session))
      }

      let dispatch: WorkerDispatch | undefined
      if (workers && createdBySessionId && initialPrompt?.trim()) {
        const prior = workers.prior(createdBySessionId, asNonEmptyString(params.requestId) ?? id)
        if (prior)
          return rpcOk(id, {
            ...sessionService.getSession(prior.workerSessionId),
            sessionId: prior.workerSessionId,
            workerId: prior.workerSessionId,
            dispatchId: prior.dispatchId,
            dispatchStatus: prior.status
          })
        const entry = reserve(
          id,
          params,
          createdBySessionId,
          'sess_' + randomUUID(),
          title || initialPrompt,
          0,
          conn.clientKind === 'cli'
        )
        if (!('dispatchId' in entry)) return entry
        dispatch = entry
      }
      const res = await track(dispatch, () =>
        agentSupervisor.createStructuredAgent({
          reservedSessionId: dispatch?.workerSessionId,
          workspaceId,
          cwd,
          kind:
            params.useDefaultAgent === true
              ? (resolveDefaults(ctx.deps.defaults?.list() ?? [], { workspaceId, createdByBotId }).agent ??
                kind)
              : kind,
          title,
          model,
          initialPrompt,
          createdBySessionId,
          createdByBotId,
          defaultSafetyMode,
          env,
          commandOverride,
          argsOverride
        })
      )
      if (!dispatch && res.ok && createdBySessionId && initialPrompt?.trim())
        ctx.deps.notifications?.watch(res.value.sessionId, createdBySessionId, 0)
      return fromResult(id, res, (s) => ({
        ...withApprovals(s),
        ...(dispatch ? { workerId: s.sessionId, dispatchId: dispatch.dispatchId } : {})
      }))
    },

    [RPC_METHOD.AGENT_SEND_TURN]: ({ id, params, conn, interactionReply }) =>
      send(id, params, conn, interactionReply),
    [RPC_METHOD.AGENT_APPROVE]: async ({ id, params, conn }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      const requestId = asNonEmptyString(params.requestId)
      const decision = params.decision
      if (!sessionId || !requestId || (decision !== 'allow' && decision !== 'deny')) {
        return rpcErr(
          id,
          createHarborError(
            'INVALID_ARGUMENT',
            'sessionId, requestId, and decision ("allow" | "deny") are required'
          )
        )
      }
      const reason = asOptionalString(params.reason)
      const owner = sessionService.getSession(sessionId)?.createdBySessionId ?? sessionId
      if (decision === 'allow' && sessionId !== owner && ctx.deps.interactions?.pending(owner))
        return decisionLocked(id, owner)
      if (decision === 'allow' && tasks?.readOnly(owner, true)) {
        // Only the user's approval of a live request on the decision's own conversation.
        if (owner !== sessionId || conn.transport !== 'ws' ||
            (conn.clientKind !== 'frontend' && !conn.multiHost) ||
            !tasks.canApproveDiscussion(owner) || !agentSupervisor.pendingApprovalCount(sessionId))
          return decisionLocked(id, owner)
      }
      const rejected = denied(id, sessionId, 'approve')
      if (rejected) return rejected
      const res = await agentSupervisor.approve(sessionId, requestId, decision, reason)
      return fromResult(id, res, () => ({ sessionId, requestId, decision }))
    },

    [RPC_METHOD.AGENT_SET_CONFIG]: async ({ id, params }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      const configId = asNonEmptyString(params.configId)
      const value = asNonEmptyString(params.value)
      if (!sessionId || !configId || !value) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'sessionId, configId, and value are required')
        )
      }
      const owner = sessionService.getSession(sessionId)?.createdBySessionId ?? sessionId
      if (ctx.deps.tasks?.readOnly(owner)) return decisionLocked(id, owner)
      const rejected = denied(id, sessionId, 'configure')
      if (rejected) return rejected
      const res = await agentSupervisor.setConfigOption(sessionId, configId, value)
      return fromResult(id, res, (options) => ({ sessionId, options }))
    },

    [RPC_METHOD.AGENT_HIBERNATE]: async ({ id, params }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      if (!sessionId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
      }
      const res = await sessionService.hibernateSession(sessionId)
      return fromResult(id, res, (session) => ({ session: withApprovals(session) }))
    },

    [RPC_METHOD.AGENT_READ_SUMMARY]: ({ id, params, conn }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      if (!sessionId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
      }
      const res = agentSupervisor.readLatestSummary(sessionId)
      const parent = asNonEmptyString(params.fromBotSession)
      if (res.ok && parent && conn.transport === 'unix' && conn.clientKind === 'cli')
        ctx.deps.notifications?.acknowledge(sessionId, parent, res.value.lastSeq)
      const session = sessionService.getSession(sessionId)
      if (res.ok && session?.botId)
        return rpcOk(id, { ...res.value, execution: withApprovals(session).execution })
      return fromResult(id, res)
    },

    [RPC_METHOD.AGENT_WAIT_TURN]: async ({ id, params, conn }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      if (!sessionId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
      }
      const afterSeq = asOptionalInt(params.afterSeq)
      const timeoutMs = asOptionalInt(params.timeoutMs)
      const res = await agentSupervisor.waitForIdle(sessionId, {
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
      })
      const parent = asNonEmptyString(params.fromBotSession)
      if (res.ok && parent && conn.transport === 'unix' && conn.clientKind === 'cli')
        ctx.deps.notifications?.acknowledge(sessionId, parent, res.value.lastSeq)
      return fromResult(id, res)
    },

    [RPC_METHOD.AGENT_LIST_EXTERNAL]: async ({ id, params }) => {
      const workspaceId = asNonEmptyString(params.workspaceId)
      if (!workspaceId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
      }
      const ws = workspaceService.get(workspaceId)
      if (!ws) {
        return rpcErr(id, createHarborError('NOT_FOUND', `Workspace not found: ${workspaceId}`))
      }
      const kind = asNonEmptyString(params.agentKind) as AgentKind | undefined
      const res = await agentSupervisor.listExternalSessions({
        workspaceId,
        cwd: ws.path,
        kind
      })
      return fromResult(id, res, (sessions) => ({ sessions }))
    },

    [RPC_METHOD.AGENT_IMPORT_EXTERNAL]: async ({ id, params }) => {
      const workspaceId = asNonEmptyString(params.workspaceId)
      const kind = asNonEmptyString(params.agentKind) as AgentKind | undefined
      const externalSessionId = asNonEmptyString(params.externalSessionId)
      if (!workspaceId || !kind || !externalSessionId) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'workspaceId, agentKind, and externalSessionId are required')
        )
      }
      const ws = workspaceService.get(workspaceId)
      if (!ws) {
        return rpcErr(id, createHarborError('NOT_FOUND', `Workspace not found: ${workspaceId}`))
      }
      const title = asOptionalString(params.title)
      const res = await agentSupervisor.importExternalSession({
        workspaceId,
        cwd: ws.path,
        kind,
        externalSessionId,
        title
      })
      return fromResult(id, res, withApprovals)
    },

    [RPC_METHOD.AGENT_SUBSCRIBE]: handleSubscription,
    [RPC_METHOD.AGENT_UNSUBSCRIBE]: handleSubscription,
    [RPC_METHOD.AGENT_HISTORY]: handleSubscription,

    [RPC_METHOD.AGENT_HOOK]: ({ id, params }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      const agentKind = asNonEmptyString(params.agentKind) as AgentKind | undefined
      const hookName = asNonEmptyString(params.hookName)
      if (!sessionId || !agentKind || !hookName) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'sessionId, agentKind, and hookName are required')
        )
      }
      const res = agentSupervisor.ingestHook({
        sessionId,
        agentKind,
        hookName,
        payload: params.payload
      })
      return fromResult(id, res)
    }
  }
  return { methods, queued: (id: string, params: Record<string, unknown>, beforeSend?: () => boolean) =>
    send(id, params, undefined, false, beforeSend) }
}
