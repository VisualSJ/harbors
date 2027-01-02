import { checkoutKey, takenOver, projectWork, selectProjectWorker, validWorkerDirectory } from './worker-task.js'
import { adapterMetadata } from './workbench-reads.js'
import { conversationHistory } from './session-history.js'
import { accessibleDirectory, workerDirectory } from '@harbor/core'
import { randomUUID } from 'node:crypto'
import type { WorkerDispatch } from '@harbor/contracts'
import {
  isAgentQuestionReply,
  ADAPTER_API_VERSION,
  AgentPluginsParamsSchema,
  CHAT_ATTACHMENT_LIMITS,
  HARBOR_VERSION,
  hostKey, temporaryScope,
  isPermissionTier,
  normalizePermissionTier, matchesSelection, readRunConfig, transferModelSettings,
  pickProjectAgent,
  resolveDefaults,
  resourceHost,
  createHarborError,
  RPC_METHOD,
  type AgentKind,
  type ManagedWorkerWorktree,
  type PermissionTier
} from '@harbor/contracts'
import { canAuthorizeDirectory, endpoint, recheckAuthorization } from './requests.js'
import {
  asNonEmptyString,
  asOptionalBoolean,
  asOptionalInt,
  asOptionalString,
  asOptionalStringArray,
  asOptionalStringRecord,
  auditSubjectForConn,
  fromResult,
  resolveEffectiveSessionConfig,
  resolveWorkerModel,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcCallContext,
  type RpcMethodTable
} from './rpc-helpers.js'

const SENSITIVE_OVERRIDE_ENV_RE =
  /^(PATH|LD_|DYLD_|NODE_OPTIONS|HARBOR_|HOME|SHELL|SSH_|AWS_|ANTHROPIC_|OPENAI_|GOOGLE_|GEMINI_|GH_|GITHUB_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|.*_(TOKEN|KEY|SECRET|PASSWORD|COOKIE))$/i

export function createAgentHandlers(
  ctx: DispatcherContext,
  queueHooks?: {
    enqueue(input: {
      readonly id: string
      readonly sessionId: string
      readonly content: string
      readonly attachments: unknown
      readonly clientMessageId?: string
      readonly conn?: RpcCallContext['conn']
    }):
      | { readonly ok: true; readonly snapshot: import('@harbor/contracts').SessionQueueSnapshot; readonly duplicate: boolean }
      | { readonly ok: false; readonly response: import('@harbor/contracts').RpcResponse }
    publishSnapshot(sessionId: string): void
  }
) {
  const { workspaceService, sessionService, agentSupervisor, botService } = ctx.deps
  const { withApprovals, denied } = ctx

  const { workers } = ctx.deps
  function reserve(
    id: string,
    params: Record<string, unknown>,
    parent: string,
    worker: string,
    title: string,
    beforeSeq: number,
    bot: boolean,
    key?: string
  ) {
    const owner = sessionService.getSession(parent)
    if (
      !workers ||
      !sessionService.acceptsRuntimeInput(parent) ||
      !owner?.botId ||
      owner.management !== 'active'
    )
      return rpcErr(id, createHarborError('CONFLICT', 'Worker requires an active Bot conversation'))
    try {
      const work = projectWork(ctx.deps, parent, params.taskId)
      const reason = work.conflict(workers.latest(worker))
      if (reason) throw Error(reason)
      return workers.start({
        checkoutKey: key,
        independentReview: params.independentReview === true,
        taskId: work.taskId,
        cycleRunId: work.cycleRunId,
        workerSessionId: worker,
        parentSessionId: parent,
        botId: owner.botId,
        requestId: asNonEmptyString(params.requestId) ?? id,
        title,
        beforeSeq,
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
    conn: RpcCallContext['conn'] | undefined, beforeSend?: () => boolean, selectedProject = false, key?: string) {
    const frontend =
      !conn ||
      (conn.transport === 'ws' &&
        (conn.clientKind === 'frontend' || conn.clientKind === 'remote'))
    const sessionId = asNonEmptyString(params.sessionId)
    const content = asOptionalString(params.content)
    if (!sessionId || content === undefined) {
      return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId and content are required'))
    }
    const source = asNonEmptyString(params.fromBotSession)
    const worker = sessionService.getSession(sessionId)
    if (source) {
      if (!selectedProject && (conn?.transport !== 'unix' || conn.clientKind !== 'cli'))
        return rpcErr(
          id,
          createHarborError('CONFLICT', 'Only the originating Bot conversation may dispatch')
        )
      const owner = sessionService.getSession(source)?.botId
      const directExchange = params.relation === 'dispatch' && !params.interrupt &&
        worker?.delegatedFrom?.sessionId === source && worker.delegatedFrom.botId === owner &&
        worker.createdBySessionId === source
      if (!owner || !worker || (worker.botId && !directExchange) || (!selectedProject && worker.createdByBotId !== owner))
        return rpcErr(id, createHarborError('CONFLICT', 'Only the originating Bot conversation may dispatch'))
      if (!worker.botId) {
        const work = projectWork(ctx.deps, source, params.taskId)
        const last = workers?.latest(sessionId)
        const reason = work.conflict(last)
        if (reason) return rpcErr(id, createHarborError('CONFLICT', reason))
        if (!selectedProject && (params.interrupt !== true || content.trim()) &&
            !await validWorkerDirectory(ctx.deps, worker.workspaceId, worker.cwd)) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '项目工作目录已不可用'))
        }
        if (!selectedProject && last) {
          const previous = last.previousDispatchId && workers?.get(last.previousDispatchId)
          const transferred = previous && previous.taskId !== last.taskId
          if ((params.dispatchId !== undefined && params.dispatchId !== last.dispatchId) ||
              (params.interrupt && (last.finishedAtMs !== null || last.parentSessionId !== source ||
              (transferred && !params.dispatchId)))) {
            return rpcErr(id, createHarborError('CONFLICT', '委派已变化，无法中断'))
          }
          if (!params.interrupt || content.trim()) {
            key = await checkoutKey(worker.cwd)
            if (workers?.latest(sessionId)?.dispatchId !== last.dispatchId ||
                (last.taskId && !work.matches(last)) || last.independentReview ||
                (last.checkoutKey && key !== last.checkoutKey) || ((work.taskId || last.taskId) && takenOver(ctx.deps, last))) {
              return rpcErr(id, createHarborError('CONFLICT', '项目上下文已变化，请重新选择或新建会话'))
            }
          }
        }
      }
      if (worker.createdBySessionId !== source && workers?.latest(sessionId)?.parentSessionId !== source) {
        if (workers?.open(sessionId) || (worker.activity && worker.activity !== 'idle')) {
          return rpcErr(
            id,
            createHarborError('CONFLICT', 'Worker currently has an unfinished dispatch in another conversation')
          )
        }
      }
    }
    const interrupt = asOptionalBoolean(params.interrupt)
    const enqueueRequested = asOptionalBoolean(params.enqueue) === true
    const clientMessageId = asNonEmptyString(params.clientMessageId)
    const refs = params.attachments === undefined ? [] : params.attachments
    const invalid = (message: string) => rpcErr(id, createHarborError('INVALID_ARGUMENT', message))
    if (
      !Array.isArray(refs) ||
      refs.length > CHAT_ATTACHMENT_LIMITS.count ||
      refs.some((ref) => !ref || typeof ref.id !== 'string' || Object.keys(ref).length !== 1)
    )
      return invalid('Expected at most eight attachment IDs')
    const questionReply = params.questionReply
    if (questionReply !== undefined && (!isAgentQuestionReply(questionReply) ||
        interrupt || enqueueRequested || refs.length || source)) return invalid('Invalid question reply')
    if (interrupt && refs.length) return invalid('Cannot interrupt with attachments')
    const stopping = interrupt && !content.trim()
    if (!stopping && !content.trim() && !refs.length) return invalid('Content or attachments required')
    if (
      enqueueRequested &&
      !interrupt &&
      !source &&
      !beforeSend &&
      frontend &&
      conn &&
      ctx.deps.queues &&
      ctx.deps.queueTurn &&
      queueHooks
    ) {
      const beforeSeq = agentSupervisor.lastAgentSeq?.(sessionId) ?? 0
      const enqueued = queueHooks.enqueue({
        id,
        sessionId,
        content,
        attachments: refs,
        clientMessageId,
        conn
      })
      if (!enqueued.ok) return enqueued.response
      return rpcOk(id, {
        sessionId,
        sent: true,
        queued: true,
        ...(enqueued.duplicate ? { duplicate: true } : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
        beforeSeq,
        queue: enqueued.snapshot
      })
    }
    const parent = source ?? worker?.createdBySessionId
    if (!stopping && source && parent && workers) {
      const prior = workers.prior(parent, asNonEmptyString(params.requestId) ?? id)
      if (prior)
        return prior.workerSessionId === sessionId &&
          (prior.taskId ?? undefined) === projectWork(ctx.deps, parent, params.taskId).taskId
          ? rpcOk(id, {
              sessionId,
              workerId: sessionId,
              dispatchId: prior.dispatchId,
              dispatchStatus: prior.status,
              beforeSeq: prior.beforeSeq
            })
          : rpcErr(id, createHarborError('CONFLICT', 'Request already assigned to a different Worker'))
    }
    const rejected = denied(id, sessionId, interrupt || questionReply?.delivery === 'async' ? 'interrupt' : 'send')
    if (rejected) return rejected
    if (questionReply && worker?.status !== (questionReply.delivery === 'async' ? 'running' : 'waiting_input')) {
      return rpcErr(id, createHarborError('CONFLICT', 'Question is no longer active'))
    }
    const beforeSeq = agentSupervisor.lastAgentSeq(sessionId)
    if (stopping && worker?.botId && workers) {
      if (conn && !source) ctx.deps.tasks?.interruptSession(sessionId)
      workers.interruptByParent(sessionId)
    }
    const store = ctx.deps.queues
    if (stopping && conn && store) {
      const q = store.get(sessionId)
      q.stopSeq = ctx.deps.queueTurn?.(sessionId).seq
      delete q.insertSeq
      if (q.items.length && !q.paused) q.paused = 'stopped'
      store.put(sessionId, q)
      queueHooks?.publishSnapshot(sessionId)
    }
    const chat =
      worker?.botId &&
      !source &&
      frontend
    const attIds = refs.map((ref) => ref.id)
    const batch = refs.length
      ? ctx.deps.attachments?.acquireAsync
        ? await ctx.deps.attachments.acquireAsync(sessionId, attIds)
        : ctx.deps.attachments?.acquire(sessionId, attIds)
      : undefined
    if (refs.length && !batch) {
      const reason = ctx.deps.attachments?.explainFailure?.(sessionId, attIds)
      return invalid(
        reason === 'missing'
          ? '附件已过期或不存在，请重新上传后再发送'
          : reason === 'limit_exceeded'
            ? '附件总大小超过 20 MiB 限制'
            : 'Invalid or unavailable attachments, or total exceeds 20 MiB'
      )
    }
    let res
    let dispatch: WorkerDispatch | undefined
    try {
      for (const attachment of batch?.attachments ?? []) {
        const capability = attachment.kind === 'image' ? 'images' : 'files'
        if (!worker?.attachmentCapabilities?.[capability])
          return invalid('Session does not support ' + capability)
      }
      if (!stopping && source && parent && workers) {
        const entry = reserve(id, params, parent, sessionId, content || 'Attachments', beforeSeq,
          !selectedProject || conn?.clientKind === 'cli', key)
        if (!('dispatchId' in entry)) return entry
        dispatch = entry
      }
      const workerContext =
        chat && !stopping && !questionReply
          ? workers?.context(sessionId, true)
          : undefined
      const clearInterruptFollowUp =
        interrupt && !stopping && workers
          ? workers.expectInterruptFollowUp(sessionId)
          : undefined
      res = await track(dispatch, () =>
        agentSupervisor.sendTurn(
          sessionId,
          content,
          questionReply || beforeSend || batch || workerContext || interrupt !== undefined || clientMessageId !== undefined
            ? {
                beforeSend,
                ...(questionReply ? { questionReply } : {}),
                interrupt,
                workerContext,
                attachments: batch?.attachments,
                ...(clientMessageId ? { clientMessageId } : {})
              }
            : undefined
        )
      )
      if (!res.ok) clearInterruptFollowUp?.()
    } finally {
      batch?.finish(res?.ok === true)
    }
    if (!dispatch && res.ok && source && !stopping)
      ctx.deps.notifications?.watch(sessionId, source, beforeSeq)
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

    [RPC_METHOD.AGENT_PLUGINS]: async ({ id, params, conn }) => {
      if (conn.hostWorkbench) return adapterMetadata(id, params)
      const parsed = AgentPluginsParamsSchema.safeParse(params)
      if (!parsed.success) {
        return rpcErr(
          id,
          createHarborError(
            'INVALID_ARGUMENT',
            parsed.error.issues[0]?.message ?? 'Invalid agent.plugins parameters'
          )
        )
      }
      const action = parsed.data.action ?? 'list'
      const isManaged = Boolean(
        conn.managedAgent || conn.managedSessionId || asNonEmptyString(params.fromBotSession)
      )
      const canManageLocal =
        conn.trusted !== false &&
        conn.clientKind !== 'hook' &&
        !isManaged

      // A session may refresh the existing catalog without acquiring installation rights.
      const refresh = action === 'reload' || action === 'checkUpdates'
      if (isManaged && action !== 'list') {
        const caller = conn.managedSessionId ? sessionService.getSession(conn.managedSessionId) : undefined
        if (!refresh || parsed.data.registryUrl !== undefined || conn.transport !== 'unix' ||
            conn.clientKind !== 'cli' || conn.trusted === false || caller?.management !== 'active' ||
            caller.sideOfSessionId || caller.agentMode !== 'structured') {
          return rpcErr(id, createHarborError('UNAUTHORIZED', '仅本机活跃会话可刷新已有适配器或检查默认源更新'))
        }
      }

      const requiresManage = action !== 'list' && action !== 'reload' &&
        !(isManaged && action === 'checkUpdates')
      if (requiresManage && !canManageLocal) {
        return rpcErr(
          id,
          createHarborError(
            'UNAUTHORIZED',
            '请使用已确认完整信任的个人工作台管理适配器与插件热更'
          )
        )
      }

      if (!ctx.deps.manageAgentPlugins) {
        if (requiresManage || refresh) {
          return rpcErr(id, createHarborError('UNAVAILABLE', 'Agent plugin manager unavailable'))
        }
        return rpcOk(id, {
          catalog: await agentSupervisor.catalog(),
          rejected: [],
          agentsDir: '',
          linkedDirs: [],
          hostApiVersion: ADAPTER_API_VERSION,
          harborVersion: HARBOR_VERSION,
          canManageLocal
        })
      }

      return fromResult(id, await ctx.deps.manageAgentPlugins(parsed.data, canManageLocal))
    },

    [RPC_METHOD.AGENT_USAGE]: async ({ id, params }) => {
      if (!ctx.deps.readUsage) return rpcErr(id, createHarborError('UNAVAILABLE', 'Usage reporting unavailable'))
      return rpcOk(id, ctx.deps.readUsage(params as import('@harbor/contracts').RequestParams<'agent.usage'>))
    },

    [RPC_METHOD.AGENT_QUOTA]: async ({ id, params }) => {
      const agentKind = asNonEmptyString(params.agentKind) as AgentKind | undefined
      const refresh = asOptionalBoolean(params.refresh)
      const quotas = agentSupervisor.queryQuotas
        ? await agentSupervisor.queryQuotas({
            ...(agentKind ? { agentKind } : {}),
            ...(refresh !== undefined ? { refresh } : {})
          })
        : []
      return rpcOk(id, { quotas })
    },

    [RPC_METHOD.AGENT_COMMANDS]: async ({ id, params }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      const workspaceId = asNonEmptyString(params.workspaceId)
      const requestedKind = asNonEmptyString(params.agentKind) as AgentKind | undefined
      const session = sessionId ? sessionService.getSession(sessionId) : undefined
      const ws =
        workspaceId && workspaceId !== '__harbor_bots__'
          ? workspaceService.get(workspaceId)
          : session && session.workspaceId !== '__harbor_bots__'
            ? workspaceService.get(session.workspaceId)
            : undefined
      const cwd =
        session && session.workspaceId !== '__harbor_bots__'
          ? session.cwd
          : ws?.path ?? session?.cwd
      if (session && session.workspaceId === temporaryScope(session.sessionId) &&
          await accessibleDirectory(session.cwd) !== session.cwd) {
        return rpcErr(id, createHarborError('UNAUTHORIZED', 'Session directory unavailable or changed'))
      }
      const agentKind = requestedKind ?? session?.agentKind ?? undefined
      const commands = agentSupervisor.discoverCommands
        ? await agentSupervisor.discoverCommands({
            ...(sessionId ? { sessionId } : {}),
            ...(agentKind ? { agentKind } : {}),
            ...(cwd ? { cwd } : {})
          })
        : []
      return rpcOk(id, { commands })
    },

    [RPC_METHOD.AGENT_CREATE]: async ({ id, params, conn, method }) => {
      const temporary = params.temporaryDirectory !== undefined
      if (temporary) {
        if (!canAuthorizeDirectory(conn)) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', 'Only the workbench can authorize a directory'))
        }
        const allowed = new Set(['temporaryDirectory', 'agentKind', 'useDefaultAgent', 'mode', 'lazy', 'title'])
        if (Object.keys(params).some(key => !allowed.has(key)) || params.mode === 'pty' ||
            params.lazy !== true || !asNonEmptyString(params.temporaryDirectory)) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Expected a temporary structured conversation'))
        }
      }
      const temporaryId = temporary ? 'sess_' + randomUUID() : undefined
      const workspaceId = temporaryId ? temporaryScope(temporaryId) : asNonEmptyString(params.workspaceId)
      const explicitKind = (asNonEmptyString(params.agentKind) ??
        asNonEmptyString(params.agent) ??
        asNonEmptyString(params.kind)) as AgentKind | undefined
      const useDefaultAgent = params.useDefaultAgent === true || !explicitKind
      if (!workspaceId || (!explicitKind && !params.createdBySessionId && params.useDefaultAgent !== true)) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId and agentKind are required'))
      }
      if (resourceHost(workspaceId)) {
        return rpcErr(
          id,
          createHarborError(
            'INVALID_ARGUMENT',
            '项目 Worker 仅限在当前主机启动；跨主机协作请委派给目标主机上的 Bot'
          )
        )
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

      let cwd: string
      if (temporary) {
        const directory = await accessibleDirectory(String(params.temporaryDirectory))
        if (!directory) return rpcErr(id, createHarborError('UNAUTHORIZED', 'Cannot access the selected directory'))
        cwd = directory
      } else {
        const project = workspaceService.get(workspaceId)
        if (!project) return rpcErr(id, createHarborError('NOT_FOUND', 'Workspace not found: ' + workspaceId))
        cwd = project.path
        if (params.cwd !== undefined && params.cwd !== cwd) {
          const requested = asNonEmptyString(params.cwd)
          if (!requested) return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Expected a working directory'))
          try { cwd = await workerDirectory(project.path, requested) }
          catch { return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid project working directory')) }
        }
      }
      const title = asOptionalString(params.title)
      const model = asNonEmptyString(params.model)
      const effort = asNonEmptyString(params.effort)
      let speed = asNonEmptyString(params.speed)
      const initialPrompt = asOptionalString(params.initialPrompt)
      const createdBySessionId = asNonEmptyString(params.createdBySessionId)
      const sideOfSessionId = asNonEmptyString(params.sideOfSessionId)
      if (params.sideOfSessionId !== undefined) {
        if (!sideOfSessionId || createdBySessionId) {
          return rpcErr(
            id,
            createHarborError('INVALID_ARGUMENT', 'Invalid sideOfSessionId for side chat')
          )
        }
        const hostParent = sessionService.getSession(sideOfSessionId)
        if (!hostParent || hostParent.management === 'archived') {
          return rpcErr(
            id,
            createHarborError('NOT_FOUND', 'Parent session not found for side chat')
          )
        }
        if (hostParent.sideOfSessionId) {
          return rpcErr(
            id,
            createHarborError('INVALID_ARGUMENT', 'Cannot create a nested side chat')
          )
        }
      }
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
      if (createdByBotId && (params.defaultSafetyMode !== undefined || params.safetyMode !== undefined)) {
        return rpcErr(
          id,
          createHarborError(
            'INVALID_ARGUMENT',
            'Worker creation does not accept safetyMode parameters; permissions inherit automatically and can be switched in the workbench'
          )
        )
      }
      const defaultSafetyMode = asNonEmptyString(params.defaultSafetyMode)
      if (defaultSafetyMode !== undefined && !isPermissionTier(defaultSafetyMode)) {
        return rpcErr(
          id,
          createHarborError(
            'INVALID_ARGUMENT',
            'Invalid safety mode; expected plan, default, accept-edits, auto, or bypass'
          )
        )
      }
      const env = asOptionalStringRecord(params.env)
      const commandOverride = asNonEmptyString(params.commandOverride)
      const argsOverride = asOptionalStringArray(params.argsOverride)

      if (endpoint(conn) === 'device') {
        if (params.commandOverride !== undefined || commandOverride !== undefined) {
          return rpcErr(
            id,
            createHarborError('UNAUTHORIZED', 'Remote devices cannot specify commandOverride')
          )
        }
        if (params.argsOverride !== undefined || argsOverride !== undefined) {
          return rpcErr(
            id,
            createHarborError('UNAUTHORIZED', 'Remote devices cannot specify argsOverride')
          )
        }
        if (env && Object.keys(env).some((k) => SENSITIVE_OVERRIDE_ENV_RE.test(k))) {
          return rpcErr(
            id,
            createHarborError('UNAUTHORIZED', 'Remote devices cannot override sensitive environment variables')
          )
        }
      }
      if (defaultSafetyMode === 'bypass' && ctx.deps.securityAudit) {
        await ctx.deps.securityAudit.record({
          actionClass: 'privilege_increase',
          category: 'agent',
          action: 'agent.create.bypass',
          outcome: 'allowed',
          subject: auditSubjectForConn(conn),
          target: `workspace:${workspaceId}`,
          meta: { defaultSafetyMode, agentKind: explicitKind ?? 'default' }
        })
        const denied = recheckAuthorization(conn, RPC_METHOD.AGENT_CREATE, params, ctx.deps)
        if (denied) return rpcErr(id, denied)
      }

      let resolvedKind: AgentKind
      let effectiveModel: string | undefined = model
      let effectiveEffort: string | undefined = effort
      let preResolvedModelConfig = false
      let effectiveWorkerSafety: PermissionTier | undefined = sideOfSessionId
        ? 'plan'
        : (defaultSafetyMode as PermissionTier | undefined)
      let fallbackUnsupportedSafetyToDefault = false
      let crossEngineFallbackNotice = false
      let effectiveNativeMode: { agent: string; value: string } | undefined
      let effectiveRuntimeMode: { agent: string; value: string } | undefined

      if (createdByBotId) {
        const parentConfig = resolveEffectiveSessionConfig(parent, ctx.deps, createdByBotId)
        resolvedKind = ((!useDefaultAgent ? explicitKind : undefined) ??
          parentConfig.agentKind ??
          explicitKind ??
          'codex') as AgentKind
        const sameEngine = !parentConfig.agentKind || parentConfig.agentKind === resolvedKind
        const specList =
          (!sameEngine || model !== undefined || effort !== undefined) && ctx.deps.modelOptions
            ? await ctx.deps.modelOptions(resolvedKind)
            : undefined
        const targetPluginDefaults = sameEngine
          ? undefined
          : resolveDefaults(ctx.deps.defaults?.list() ?? [], {
              selected: resolvedKind,
              modelOptions: specList
            })

        const base = sameEngine ? parentConfig : targetPluginDefaults!
        const selection = resolveWorkerModel(base, { model, effort }, resolvedKind, specList)
        effectiveModel = selection.model
        const spec = specList?.find(item => item.kind === resolvedKind)
        const transferred = sameEngine ? undefined : transferModelSettings(
          readRunConfig(parentConfig.agentKind!, parentConfig), resolvedKind,
          { ...selection, speed: base.speed }, spec
        )
        effectiveEffort = effort ?? transferred?.effort ?? selection.effort
        speed ??= sameEngine ? parentConfig.speed : transferred?.speed
        preResolvedModelConfig = true

        if ((model !== undefined || effort !== undefined) && specList) {
          if (spec?.input === 'catalog' && spec.models.length > 0) {
            if (model !== undefined && !spec.models.some((m) => m.name === model)) {
              return rpcErr(
                id,
                createHarborError('INVALID_ARGUMENT', `Unsupported model "${model}" for ${resolvedKind}`)
              )
            }
            if (effort !== undefined) {
              const targetModel = effectiveModel ?? spec.models[0]?.name
              const entry = spec.models.find((m) => m.name === targetModel)
              if (entry && (entry.levels.length === 0 || !entry.levels.includes(effort))) {
                return rpcErr(
                  id,
                  createHarborError(
                    'INVALID_ARGUMENT',
                    `Unsupported effort "${effort}" for ${resolvedKind}${entry ? '/' + entry.name : ''}`
                  )
                )
              }
            }
          } else if (
            spec?.input === 'text' &&
            effort !== undefined &&
            spec.effortLevels?.length &&
            !spec.effortLevels.includes(effort)
          ) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', `Unsupported effort "${effort}" for ${resolvedKind}`)
            )
          }
        }

        effectiveWorkerSafety =
          parentConfig.hasExplicitSafety || parentConfig.safetyMode !== 'default'
            ? parentConfig.safetyMode
            : undefined
        const target =
          parentConfig.nativeMode || (!sameEngine && effectiveWorkerSafety)
            ? (await agentSupervisor.catalog()).find((item) => item.kind === resolvedKind)
            : undefined
        if (parentConfig.nativeMode && sameEngine) {
          const native = { agent: resolvedKind, value: parentConfig.nativeMode }
          if (target?.nativeLaunchModes?.some((choice) => choice.value === native.value && !choice.disabled))
            effectiveNativeMode = native
          else effectiveRuntimeMode = native
          effectiveWorkerSafety = undefined
        } else if (!sameEngine && (effectiveWorkerSafety || parentConfig.nativeMode)) {
          const targetModes =
            target?.supportedSafetyModes ??
            (resolvedKind === 'codex' || resolvedKind === 'claude'
              ? ['plan', 'default', 'accept-edits', 'auto', 'bypass']
              : [])
          if (parentConfig.nativeMode) {
            if (!targetModes.includes('plan')) return rpcErr(id, createHarborError('CONFLICT', 'Target cannot enforce Plan'))
            effectiveWorkerSafety = 'plan'
          } else if (!targetModes.includes(effectiveWorkerSafety!)) {
            crossEngineFallbackNotice = true
            if (
              targetPluginDefaults?.nativeLaunchMode &&
              target?.nativeLaunchModes?.some(
                (choice) =>
                  choice.value === targetPluginDefaults.nativeLaunchMode && !choice.disabled
              )
            ) {
              effectiveNativeMode = {
                agent: resolvedKind,
                value: targetPluginDefaults.nativeLaunchMode
              }
              effectiveWorkerSafety = undefined
            } else if (
              targetPluginDefaults?.safetyMode &&
              targetModes.includes(targetPluginDefaults.safetyMode)
            ) {
              effectiveWorkerSafety = targetPluginDefaults.safetyMode
            } else {
              effectiveWorkerSafety = undefined
              fallbackUnsupportedSafetyToDefault = true
            }
          }
        }

        if (effectiveWorkerSafety !== undefined && (mode === 'pty' || commandOverride || argsOverride)) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', '指定 Worker 权限需要标准结构化 Agent'))
        }
      } else if (useDefaultAgent && mode === 'structured' && !createdBySessionId && !sideOfSessionId) {
        const configured = resolveDefaults(ctx.deps.defaults?.list() ?? [], { workspaceId }).agent
        const catalog = await agentSupervisor.catalog()
        // Older clients include a placeholder kind alongside useDefaultAgent.
        const picked = pickProjectAgent(catalog, configured)
        if (!picked) return rpcErr(id, createHarborError('UNAVAILABLE', '目标主机没有可用的结构化 Agent'))
        resolvedKind = picked
      } else {
        resolvedKind = explicitKind ?? 'codex'
      }

      if (mode === 'pty') {
        let ptyCommand = commandOverride
        let ptyArgs = argsOverride
        if (!ptyCommand && typeof agentSupervisor.catalog === 'function') {
          const catalog = await agentSupervisor.catalog()
          const entry = catalog.find((item) => item.kind === resolvedKind)
          ptyCommand = entry?.resolvedBinaryPath ?? entry?.defaultCommand ?? resolvedKind
          if (!ptyArgs && entry?.defaultArgs?.length) {
            ptyArgs = entry.defaultArgs
          }
        } else if (!ptyCommand) {
          ptyCommand = resolvedKind
        }
        const sessionId = 'sess_' + randomUUID()
        const inheritedTaskId =
          createdBySessionId && ctx.deps.tasks
            ? (() => {
                const localNid = ctx.deps.tasks.getNodeId()
                const qualified = localNid ? hostKey(localNid, createdBySessionId) : undefined
                const found = ctx.deps.tasks.list().find((t) => {
                  if (t.archived) return false
                  const ids = t.sessionIds?.length ? t.sessionIds : t.sessionId ? [t.sessionId] : []
                  return (
                    t.launchSessionId === createdBySessionId ||
                    (qualified !== undefined && t.launchSessionId === qualified) ||
                    ids.some((sid) => sid === createdBySessionId || (qualified !== undefined && sid === qualified))
                  )
                })
                return found?.id
              })()
            : undefined
        const termRes = await sessionService.createTerminalSession({
          sessionId,
          workspaceId,
          cwd,
          title: title ?? `${resolvedKind} (pty)`,
          command: ptyCommand,
          agentKind: resolvedKind,
          createdBySessionId,
          createdByBotId,
          args: ptyArgs,
          env: {
            ...env,
            HARBOR_SESSION_ID: sessionId,
            HARBOR_MANAGED_AGENT: '1',
            ...(createdByBotId ? { HARBOR_WORKER_OWNER: createdByBotId } : {}),
            ...(inheritedTaskId && !env?.HARBOR_TASK_ID ? { HARBOR_TASK_ID: inheritedTaskId } : {})
          }
        })
        if (!termRes.ok) {
          return rpcErr(id, termRes.error)
        }
        return rpcOk(id, withApprovals(termRes.value.session))
      }

      let dispatch: WorkerDispatch | undefined
      if (workers && createdBySessionId && initialPrompt?.trim()) {
        if (method === RPC_METHOD.WORKER_START) {
          if (!await validWorkerDirectory(ctx.deps, workspaceId, cwd)) {
            return rpcErr(id, createHarborError('UNAUTHORIZED', '项目工作目录已不可用'))
          }
        }
        const key = await checkoutKey(cwd)
        if (method === RPC_METHOD.WORKER_START) {
          const revoked = recheckAuthorization(conn, method, params, ctx.deps)
          if (revoked) return rpcErr(id, revoked)
        }
        const work = projectWork(ctx.deps, createdBySessionId, params.taskId)
        const reason = work.conflict()
        if (reason) return rpcErr(id, createHarborError('CONFLICT', reason))
        const prior = workers.prior(createdBySessionId, asNonEmptyString(params.requestId) ?? id)
        if (prior && (prior.taskId ?? undefined) !== work.taskId)
          return rpcErr(id, createHarborError('CONFLICT', '请求编号已用于另一任务'))
        if (prior)
          return rpcOk(id, {
            ...sessionService.getSession(prior.workerSessionId),
            sessionId: prior.workerSessionId,
            workerId: prior.workerSessionId,
            dispatchId: prior.dispatchId,
            dispatchStatus: prior.status
          })
        if (method === RPC_METHOD.WORKER_START && createdByBotId && !params.newSession && !params.independentReview &&
            !params.managedWorktree && !explicitKind && !model && !effort && !params.speed) {
          const requested = asNonEmptyString(params.reuseSessionId)
          const userSelected = !!requested && !params.fromBotSession && !conn.managedAgent && !conn.managedSessionId &&
            conn.trusted !== false && (canAuthorizeDirectory(conn) || (conn.transport === 'unix' && conn.clientKind === 'cli'))
          let target
          try {
            target = selectProjectWorker(ctx.deps, createdBySessionId, createdByBotId, workspaceId, cwd,
              requested, userSelected, work.taskId, key)
          } catch (error) {
            return rpcErr(id, createHarborError('CONFLICT', error instanceof Error ? error.message : '无法复用项目会话'))
          }
          if (target) {
            const previous = workers.latest(target.sessionId)
            // A live worker may still have the first task ID in its process environment.
            const handoff = work.taskId && previous?.taskId && previous.taskId !== work.taskId
              ? 'Current dispatch task ' + JSON.stringify(work.taskId) +
                '. Supersedes the previous task and any cached HARBOR_TASK_ID. Reuse verified context only. Report changes, tests and blockers.\n'
              : ''
            const sent = await send(id, {
              sessionId: target.sessionId, fromBotSession: createdBySessionId,
              taskId: work.taskId, requestId: params.requestId, content: handoff + initialPrompt
            }, conn, undefined, true, key)
            if (sent.error) return sent
            return rpcOk(id, { ...withApprovals(sessionService.getSession(target.sessionId) ?? target),
              ...sent.result as object, reused: true })
          }
        }
        const entry = reserve(
          id,
          params,
          createdBySessionId,
          'sess_' + randomUUID(),
          title || initialPrompt,
          0,
          conn.clientKind === 'cli', key
        )
        if (!('dispatchId' in entry)) return entry
        dispatch = entry
      }
      const managedWorktree =
        params.managedWorktree &&
        typeof params.managedWorktree === 'object' &&
        !Array.isArray(params.managedWorktree)
          ? (params.managedWorktree as ManagedWorkerWorktree)
          : undefined
      if (temporary) {
        const denied = recheckAuthorization(conn, RPC_METHOD.AGENT_CREATE, params, ctx.deps)
        if (denied) return rpcErr(id, denied)
      }
      const res = await track(dispatch, () =>
        agentSupervisor.createStructuredAgent({
          reservedSessionId: temporaryId ?? dispatch?.workerSessionId,
          workspaceId,
          cwd,
          kind: resolvedKind,
          title,
          model: effectiveModel,
          effort: effectiveEffort,
          speed,
          ...(preResolvedModelConfig ? { preResolvedModelConfig: true } : {}),
          initialPrompt,
          lazy: asOptionalBoolean(params.lazy),
          createdBySessionId,
          createdByBotId,
          sideOfSessionId: sideOfSessionId ?? null,
          ...(managedWorktree ? { managedWorktree } : {}),
          defaultSafetyMode: effectiveWorkerSafety,
          ...(effectiveNativeMode ? { nativeLaunchMode: effectiveNativeMode } : {}),
          ...(effectiveRuntimeMode ? { runtimeNativeMode: effectiveRuntimeMode } : {}),
          fallbackUnsupportedSafetyToDefault,
          env,
          commandOverride,
          argsOverride
        })
      )
      if (!dispatch && res.ok && createdBySessionId && initialPrompt?.trim())
        ctx.deps.notifications?.watch(res.value.sessionId, createdBySessionId, 0)
      return fromResult(id, res, (s) => ({
        ...withApprovals(s),
        ...(fallbackUnsupportedSafetyToDefault || crossEngineFallbackNotice
          ? {
              safetyModeNotice: `目标引擎没有等价模式，已使用其默认模式 ${s.launch?.safetyMode ?? s.launch?.nativeLaunchMode ?? s.launch?.runtimeNativeMode ?? ''}`
            }
          : {}),
        ...(dispatch ? { workerId: s.sessionId, dispatchId: dispatch.dispatchId } : {})
      }))
    },

    [RPC_METHOD.AGENT_SEND_TURN]: ({ id, params, conn }) =>
      send(id, params, conn),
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
      const rejected = denied(id, sessionId, 'approve')
      if (rejected) return rejected
      if (decision === 'allow' && ctx.deps.securityAudit) {
        await ctx.deps.securityAudit.record({
          actionClass: 'privilege_increase',
          category: 'approval',
          action: 'agent.approve.allow',
          outcome: 'allowed',
          subject: auditSubjectForConn(conn),
          target: `session:${sessionId}`,
          ...(reason !== undefined ? { reason } : {}),
          meta: { requestId, decision }
        })
      }
      // SEC-02: Re-check live caller privileges after async audit persistence
      // and right before committing the approval side effect.
      const commitErr = recheckAuthorization(conn, RPC_METHOD.AGENT_APPROVE, params, {
        authz: ctx.deps.authz,
        securityAudit: ctx.deps.securityAudit
      })
      if (commitErr) {
        return rpcErr(id, commitErr)
      }
      const res = await agentSupervisor.approve(sessionId, requestId, decision, reason)
      if (decision === 'deny' && ctx.deps.securityAudit) {
        await ctx.deps.securityAudit.record({
          actionClass: 'privilege_reduction',
          category: 'approval',
          action: 'agent.approve.deny',
          outcome: res.ok ? 'allowed' : 'failed',
          subject: auditSubjectForConn(conn),
          target: `session:${sessionId}`,
          ...(reason !== undefined ? { reason } : {}),
          meta: { requestId, decision }
        })
      }
      return fromResult(id, res, () => ({ sessionId, requestId, decision }))
    },

    [RPC_METHOD.AGENT_SET_CONFIG]: async ({ id, params, conn }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      const configId = asNonEmptyString(params.configId)
      const value = asNonEmptyString(params.value)
      if (!sessionId || !configId || !value) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'sessionId, configId, and value are required')
        )
      }
      if (configId === 'switchAgent') {
        const record = sessionService.getSession(sessionId)
        const view = record && withApprovals(record)
        if (view?.execution?.pendingWork || view?.execution?.pendingApprovalCount || view?.pendingApprovalCount ||
            workers?.open(sessionId) || ctx.deps.queues?.get(sessionId).items.length) {
          return rpcErr(id, createHarborError('CONFLICT', '会话还有未完成的审批、派发或排队消息'))
        }
      }
      const rejected = configId === 'switchAgent' ? undefined : denied(id, sessionId, 'configure')
      if (rejected) return rejected
      const session = sessionService.getSession(sessionId)
      if (params.selection !== undefined && (!session?.agentKind ||
          !matchesSelection(session.agentKind, configId, value, params.selection))) {
        return rpcErr(id, createHarborError('CONFLICT', 'Configuration does not match the current adapter'))
      }
      if (session?.sideOfSessionId && configId === 'mode') {
        const tier = normalizePermissionTier(value, session.agentKind)
        if (tier !== 'plan') {
          return rpcErr(
            id,
            createHarborError(
              'CONFLICT',
              'Side Q&A is locked to read-only Plan mode. Promote it to a standalone session to change permissions.'
            )
          )
        }
      }
      const isModeConfig = configId === 'mode' || configId === 'safetyMode'
      const targetTier = isModeConfig ? normalizePermissionTier(value, session?.agentKind) : undefined
      const isEnablingBypass = isModeConfig && (value === 'bypass' || targetTier === 'bypass')
      if (isEnablingBypass && ctx.deps.securityAudit) {
        await ctx.deps.securityAudit.record({
          actionClass: 'privilege_increase',
          category: 'agent',
          action: 'agent.setConfig.bypass',
          outcome: 'allowed',
          subject: auditSubjectForConn(conn),
          target: `session:${sessionId}`,
          meta: { configId, value }
        })
        const denied = recheckAuthorization(conn, RPC_METHOD.AGENT_SET_CONFIG, params, ctx.deps)
        if (denied) return rpcErr(id, denied)
      }
      const res = await agentSupervisor.setConfigOption(sessionId, configId, value)
      if (isModeConfig && !isEnablingBypass && ctx.deps.securityAudit) {
        await ctx.deps.securityAudit.record({
          actionClass: 'privilege_reduction',
          category: 'agent',
          action: 'agent.setConfig.mode',
          outcome: res.ok ? 'allowed' : 'failed',
          subject: auditSubjectForConn(conn),
          target: `session:${sessionId}`,
          meta: { configId, value }
        })
      }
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
    [RPC_METHOD.SESSION_HISTORY]: ({ id, params, conn }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      if (!sessionId || sessionService.getSession(sessionId)?.agentMode !== 'structured') {
        return rpcErr(id, createHarborError('NOT_FOUND', 'Structured session not found'))
      }
      const shared = Boolean(conn.managedSessionId && conn.managedSessionId !== sessionId)
      return fromResult(id, conversationHistory(params, query => agentSupervisor.readAgentHistory(sessionId, query), shared))
    },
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
    send(id, params, undefined, beforeSend) }
}
