import { randomUUID } from 'node:crypto'
import {
  createHarborError,
  hostKey,
  MAX_DELEGATE_PROMPT_LENGTH,
  MAX_SESSION_TITLE_LENGTH,
  onHostId,
  resolveBotDelegation,
  resourceHost,
  RPC_METHOD,
  truncateUtf16Safe,
  type SessionRecord,
  type WorkerDispatch
} from '@harbor/contracts'
import {
  asNonEmptyString,
  asOptionalString,
  fromResult,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcCallContext,
  type RpcMethodTable
} from './rpc-helpers.js'

const ONE_HOP_LIMIT_MESSAGE = '受委派的子 Bot 会话不能再次向其他 Bot 转包委派（限 1 跳）'

function isDelegatedChildBotSession(session: SessionRecord | undefined): boolean {
  return Boolean(
    session?.botId &&
      (session.delegatedFrom || session.createdByBotId || session.createdBySessionId)
  )
}

function synthesizeRemoteDelegatedSession(d: WorkerDispatch): SessionRecord {
  const host = resourceHost(d.workerSessionId)
  return {
    sessionId: d.workerSessionId,
    workspaceId: hostKey(host, '__harbor_bots__'),
    cwd: '',
    title: d.title,
    sessionKind: 'agent',
    runtimeKind: 'structured',
    management: 'active',
    runtimeState: d.finishedAtMs ? 'online' : 'online',
    agentMode: 'structured',
    agentKind: null,
    status:
      d.status === 'waiting_approval'
        ? 'waiting_approval'
        : d.status === 'waiting_input'
          ? 'waiting_input'
          : d.status === 'failed' || d.status === 'uncertain'
            ? 'error'
            : d.finishedAtMs
              ? 'idle'
              : 'running',
    dispatchStatus: d.status,
    createdByBotId: d.botId,
    createdBySessionId: d.parentSessionId,
    cols: 0,
    rows: 0,
    createdAtMs: d.createdAtMs,
    updatedAtMs: d.finishedAtMs ?? d.startedAtMs ?? d.createdAtMs
  }
}

export function createWorkerHandlers(ctx: DispatcherContext, agents: RpcMethodTable): RpcMethodTable {
  const { workers, agentSupervisor, sessionService, botService } = ctx.deps
  const { withApprovals } = ctx

  async function projectRemoteDelegatedSession(d: WorkerDispatch): Promise<SessionRecord> {
    const remoteHost = resourceHost(d.workerSessionId)
    if (remoteHost && d.finishedAtMs !== null && d.status === 'failed' && ctx.deps.delegatePeer) {
      const afterSeq = d.endSeq ?? d.startSeq ?? d.beforeSeq
      try {
        const probe = await ctx.deps.delegatePeer(remoteHost, {
          action: 'status',
          sessionId: onHostId(remoteHost, d.workerSessionId),
          afterSeq
        })
        if (probe.status === 'waiting_approval' || probe.status === 'waiting_input') {
          workers?.noteRemoteRecovery?.(d.workerSessionId, d.dispatchId, probe.status)
        } else if (
          probe.status === 'completed' &&
          typeof probe.endSeq === 'number' &&
          probe.endSeq > afterSeq
        ) {
          workers?.noteRemoteRecovery?.(d.workerSessionId, d.dispatchId, 'completed')
        } else if (probe.status === 'failed') {
          workers?.noteRemoteRecovery?.(d.workerSessionId, d.dispatchId, null)
        }
      } catch {
        // Keep cached or recorded dispatch status when peer is temporarily unreachable.
      }
    }
    const effective = workers?.effectiveStatus?.(d.workerSessionId, undefined, d) ?? d.status
    return synthesizeRemoteDelegatedSession(effective === d.status ? d : { ...d, status: effective })
  }

  async function handle(call: RpcCallContext) {
    const { params, id, method, conn } = call
    const invalid = (message: string) => rpcErr(id, createHarborError('INVALID_ARGUMENT', message))
    const conflict = (message: string) => rpcErr(id, createHarborError('CONFLICT', message))
    if (!workers) return invalid('Worker service unavailable')
    const source = asNonEmptyString(params.fromBotSession)
    if (source && (conn.transport !== 'unix' || conn.clientKind !== 'cli'))
      return invalid('Local Bot CLI required')
    const parent = source ?? asNonEmptyString(params.parentSessionId)
    const worker = asNonEmptyString(params.sessionId) ?? asNonEmptyString(params.remoteSessionId)
    const session = worker && !resourceHost(worker) ? sessionService.getSession(worker) : undefined

    if (method === RPC_METHOD.WORKER_BOTS) {
      const parentSession = parent ? sessionService.getSession(parent) : undefined
      const delegatedCaller = isDelegatedChildBotSession(parentSession)
      const localBots = (botService?.list() ?? []).map((b) => ({
        botId: b.botId,
        name: b.name,
        purpose: b.purpose,
        ...(parentSession?.botId === b.botId ? { self: true } : {})
      }))
      const peerHosts = (await ctx.deps.listPeerBots?.()) ?? []
      return rpcOk(id, {
        canDelegate: !delegatedCaller,
        ...(delegatedCaller ? { reason: ONE_HOP_LIMIT_MESSAGE } : {}),
        hosts: [
          { hostId: '', hostName: 'local', local: true, online: true, bots: localBots },
          ...peerHosts.map((peer) => ({
            hostId: peer.hostId,
            hostName: peer.hostName,
            local: false,
            online: peer.online,
            bots: peer.bots
          }))
        ]
      })
    }

    if (method === RPC_METHOD.WORKER_LIST) {
      await ctx.deps.reconcileRemote?.()
      const requestedWorkspace = asNonEmptyString(params.workspaceId)
      const requestedBotId = asNonEmptyString(params.botId)
      const localItems = sessionService
        .listSessions(requestedWorkspace)
        .filter(
          (s) =>
            s.createdByBotId &&
            (!parent || s.createdBySessionId === parent) &&
            (!requestedBotId || s.createdByBotId === requestedBotId) &&
            s.management !== 'archived'
        )
        .map((s) => ({
          session: withApprovals(s),
          latest: workers.latest(s.sessionId)
        }))
      const remoteItems = requestedWorkspace
        ? []
        : await Promise.all(
            workers.remoteByParent(parent, requestedBotId).map(async (d) => ({
              session: await projectRemoteDelegatedSession(d),
              latest: d
            }))
          )
      return rpcOk(id, [...remoteItems, ...localItems])
    }

    if (method === RPC_METHOD.WORKER_READ || method === RPC_METHOD.WORKER_WAIT) {
      let d = workers.get(asNonEmptyString(params.dispatchId) ?? '')
      if (!d || (worker && d.workerSessionId !== worker) || (parent && d.parentSessionId !== parent))
        return invalid('Unknown dispatch')
      const remoteHost = resourceHost(d.workerSessionId)
      const consume =
        source || (params.acknowledge === true && conn.clientKind === 'frontend' && !call.remote)

      if (remoteHost) {
        await ctx.deps.reconcileRemote?.(d.dispatchId)
        d = workers.get(d.dispatchId)
        if (!d) return invalid('Worker removed')
        if (method === RPC_METHOD.WORKER_WAIT && !d.finishedAtMs && d.status !== 'uncertain' && d.status !== 'waiting_input') {
          const timeout = Number(params.timeoutMs ?? 180000)
          if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 180000)
            return invalid('timeoutMs must be 1..180000')
          const deadline = Date.now() + timeout
          while (!d.finishedAtMs && d.status !== 'uncertain' && d.status !== 'waiting_input') {
            if (Date.now() >= deadline) {
              return rpcErr(id, createHarborError('TIMEOUT', 'Timed out waiting for delegated Bot'))
            }
            await new Promise((r) => setTimeout(r, Math.min(400, Math.max(50, deadline - Date.now()))))
            await ctx.deps.reconcileRemote?.(d.dispatchId)
            d = workers.get(d.dispatchId)
            if (!d) return invalid('Worker removed')
          }
        }
        const summary = d.resultSummary ? JSON.parse(d.resultSummary) : undefined
        const ackSeq = d.finishedAtMs
          ? Number.MAX_SAFE_INTEGER
          : (d.endSeq ?? summary?.lastSeq ?? (d.status === 'waiting_input' ? d.startSeq : null))
        if (consume && ackSeq) workers.outbox.consume(d.dispatchId, ackSeq)
        return rpcOk(id, { dispatch: d, ...(summary ? { summary } : {}) })
      }

      if (method === RPC_METHOD.WORKER_WAIT && !d.finishedAtMs && d.status !== 'uncertain') {
        const timeout = Number(params.timeoutMs ?? 180000)
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 180000)
          return invalid('timeoutMs must be 1..180000')
        const wait = await agentSupervisor.waitForIdle(d.workerSessionId, {
          afterSeq: d.beforeSeq,
          timeoutMs: timeout
        })
        if (!wait.ok) return rpcErr(id, wait.error)
        d = workers.get(d.dispatchId)
        if (!d) return invalid('Worker removed')
      }
      if (!d.startSeq) {
        if (consume && d.endSeq) workers.outbox.consume(d.dispatchId, d.endSeq)
        return rpcOk(id, { dispatch: d })
      }
      const result = agentSupervisor.readLatestSummary(d.workerSessionId, d.endSeq ?? undefined)
      if (!result.ok) return rpcErr(id, result.error)
      if (result.value.turnId && d.turnId && result.value.turnId !== d.turnId)
        return invalid('Read original turn in Agent history')
      if (consume) workers.outbox.consume(d.dispatchId, result.value.lastSeq)
      return rpcOk(id, { dispatch: d, summary: result.value })
    }

    if (method === RPC_METHOD.WORKER_START) {
      if (params.safetyMode !== undefined || params.defaultSafetyMode !== undefined) {
        return invalid('worker.start does not accept safetyMode parameters; permissions use target defaults and can be switched in the workbench')
      }
      const initialPrompt = asNonEmptyString(params.initialPrompt)
      if (!parent || !initialPrompt) return invalid('Parent and prompt required')
      const targetBotRaw = asNonEmptyString(params.targetBotId) ?? asNonEmptyString(params.bot)
      const workspaceId = asNonEmptyString(params.workspaceId)
      if (targetBotRaw && workspaceId) {
        return invalid('Specify either workspaceId (same-host project Worker) or targetBotId (Bot delegation), not both')
      }
      if (!targetBotRaw) {
        if (workspaceId && resourceHost(workspaceId)) {
          return invalid('项目 Worker 仅限在当前 Bot 所在主机启动；跨主机协作请委派给目标主机上的 Bot')
        }
        const hasExplicitAgent =
          params.useDefaultAgent !== true &&
          Boolean(
            asNonEmptyString(params.agentKind) ??
              asNonEmptyString(params.agent) ??
              asNonEmptyString(params.kind)
          )
        return agents[RPC_METHOD.AGENT_CREATE]!({
          ...call,
          params: {
            ...params,
            ...(!hasExplicitAgent ? { useDefaultAgent: true } : {}),
            createdBySessionId: parent,
            mode: 'structured'
          }
        })
      }

      if (
        params.agent !== undefined ||
        params.agentKind !== undefined ||
        params.kind !== undefined ||
        params.model !== undefined ||
        params.effort !== undefined
      ) {
        return invalid('委派给其他 Bot 时使用目标 Bot 自身配置，不接受 --agent / --model / --effort 参数')
      }

      const parentSession = sessionService.getSession(parent)
      if (
        !parentSession?.botId ||
        parentSession.management !== 'active' ||
        !sessionService.acceptsRuntimeInput(parent)
      ) {
        return conflict('Bot delegation requires an active Bot conversation')
      }
      if (isDelegatedChildBotSession(parentSession)) {
        return conflict(ONE_HOP_LIMIT_MESSAGE)
      }
      const requestId = asNonEmptyString(params.requestId) ?? id
      const prior = workers.prior(parent, requestId)
      if (prior) {
        const existingLocal = !resourceHost(prior.workerSessionId)
          ? sessionService.getSession(prior.workerSessionId)
          : undefined
        return rpcOk(id, {
          ...(existingLocal ? withApprovals(existingLocal) : synthesizeRemoteDelegatedSession(prior)),
          sessionId: prior.workerSessionId,
          workerId: prior.workerSessionId,
          dispatchId: prior.dispatchId,
          dispatchStatus: prior.status
        })
      }

      const explicitHost = asOptionalString(params.targetHost)?.trim() || ''
      const embeddedHost = resourceHost(targetBotRaw)
      const targetHost = explicitHost || embeddedHost
      const cleanTargetBot = embeddedHost ? onHostId(embeddedHost, targetBotRaw) : targetBotRaw
      const rawTitle = asOptionalString(params.title)?.trim()
      const title = rawTitle ? truncateUtf16Safe(rawTitle, MAX_SESSION_TITLE_LENGTH) : undefined
      const parentBot = botService?.get(parentSession.botId)

      if (!targetHost) {
        const targetBot =
          botService?.get(cleanTargetBot) ??
          botService?.list().find((b) => b.name === cleanTargetBot)
        if (!targetBot) {
          return rpcErr(id, createHarborError('NOT_FOUND', 'Target Bot not found: ' + cleanTargetBot))
        }
        if (targetBot.botId === parentSession.botId) {
          return conflict('不能向当前 Bot 自身发起 Bot 委派')
        }
        let dispatch: WorkerDispatch
        try {
          dispatch = workers.start({
            workerSessionId: 'sess_' + randomUUID(),
            parentSessionId: parent,
            botId: parentSession.botId,
            requestId,
            title: title || initialPrompt,
            beforeSeq: 0,
            source: conn.clientKind === 'cli' ? 'bot' : 'user'
          })
        } catch (e) {
          return conflict(e instanceof Error ? e.message : 'Cannot dispatch')
        }
        const config = resolveBotDelegation(ctx.deps.defaults?.list() ?? [], targetBot)
        try {
          const created = await agentSupervisor.createStructuredAgent({
            reservedSessionId: dispatch.workerSessionId,
            workspaceId: '__harbor_bots__',
            cwd: targetBot.homePath,
            kind: config.kind,
            title,
            model: config.model,
            effort: config.effort,
            initialPrompt,
            botId: targetBot.botId,
            createdBySessionId: parent,
            createdByBotId: parentSession.botId,
            ...(config.nativeLaunchMode
              ? { nativeLaunchMode: config.nativeLaunchMode }
              : { defaultSafetyMode: config.explicitTier ? config.tier : undefined }),
            delegatedFrom: {
              botId: parentSession.botId,
              ...(parentBot?.name ? { botName: parentBot.name } : {}),
              sessionId: parent
            }
          })
          if (!created.ok) {
            workers.fail(
              dispatch.dispatchId,
              created.error.message,
              ['TIMEOUT', 'OUTCOME_UNKNOWN'].includes(created.error.code)
            )
            return rpcErr(id, created.error)
          }
          return rpcOk(id, {
            ...withApprovals(created.value),
            workerId: created.value.sessionId,
            dispatchId: dispatch.dispatchId,
            dispatchStatus: workers.get(dispatch.dispatchId)?.status
          })
        } catch (error) {
          workers.fail(dispatch.dispatchId, 'Check the Agent history before retrying', true)
          throw error
        }
      }

      if (!ctx.deps.delegatePeer || !ctx.deps.resolvePeerHost) {
        return rpcErr(id, createHarborError('UNAVAILABLE', 'Cross-host delegation unavailable'))
      }
      if (initialPrompt.trim().length > MAX_DELEGATE_PROMPT_LENGTH) {
        return invalid(`Cross-host delegation prompt must not exceed ${MAX_DELEGATE_PROMPT_LENGTH} characters`)
      }
      const reservedSessionId = 'sess_' + randomUUID()
      let dispatch: WorkerDispatch
      let hostId: string
      try {
        hostId = ctx.deps.resolvePeerHost(targetHost)
        dispatch = workers.start({
          workerSessionId: hostKey(hostId, reservedSessionId),
          parentSessionId: parent,
          botId: parentSession.botId,
          requestId,
          title: title || initialPrompt,
          beforeSeq: 0,
          source: conn.clientKind === 'cli' ? 'bot' : 'user'
        })
      } catch (e) {
        return conflict(e instanceof Error ? e.message : 'Cannot dispatch')
      }
      let remote
      try {
        remote = await ctx.deps.delegatePeer(hostId, {
          action: 'start',
          reservedSessionId,
          botId: cleanTargetBot,
          ...(title ? { title } : {}),
          prompt: initialPrompt,
          origin: {
            botId: parentSession.botId,
            ...(parentBot?.name ? { botName: parentBot.name } : {}),
            sessionId: parent
          }
        })
        if (remote.sessionId !== reservedSessionId) throw Error('远端返回的会话与预留会话不一致')
      } catch (e) {
        const message = e instanceof Error ? e.message : '远端委派失败'
        workers.fail(dispatch.dispatchId, message, true)
        return rpcErr(id, createHarborError('OUTCOME_UNKNOWN', message))
      }
      dispatch = workers.syncRemote(dispatch.dispatchId, { status: 'running' })!
      return rpcOk(id, {
        ...synthesizeRemoteDelegatedSession(dispatch),
        botId: hostKey(remote.hostId, remote.botId),
        workerId: dispatch.workerSessionId,
        dispatchId: dispatch.dispatchId,
        dispatchStatus: dispatch.status
      })
    }

    const remoteWorkerHost = worker ? resourceHost(worker) : ''
    if (remoteWorkerHost && worker) {
      const latest = workers.latest(worker)
      if (!latest || (parent && latest.parentSessionId !== parent)) {
        return invalid('Unknown Worker')
      }
      if (method === RPC_METHOD.WORKER_GET) {
        await ctx.deps.reconcileRemote?.(latest.dispatchId)
        const refreshed = workers.latest(worker) ?? latest
        return rpcOk(id, { session: await projectRemoteDelegatedSession(refreshed), latest: refreshed })
      }
      if (method === RPC_METHOD.WORKER_DISPATCHES) {
        return rpcOk(id, workers.list(worker))
      }
      if (method === RPC_METHOD.WORKER_RESOLVE) {
        const d = workers.open(worker)
        if (
          !d ||
          d.dispatchId !== params.dispatchId ||
          source ||
          (conn.transport !== 'ws' ||
            (conn.clientKind !== 'frontend' && conn.clientKind !== 'remote') ||
            conn.trusted === false) ||
          params.confirm !== true ||
          !workers.resolve(d.dispatchId)
        ) {
          return invalid('Confirm an uncertain inactive dispatch')
        }
        const parentRecord = sessionService.getSession(d.parentSessionId)
        if (parentRecord) {
          ctx.deps.eventBus.publish({ kind: 'session', payload: { type: 'session.updated', session: parentRecord } })
        }
        return rpcOk(id, workers.get(d.dispatchId))
      }
      if (method === RPC_METHOD.WORKER_SET_KEEP_ALIVE) {
        return invalid('Keep-alive is managed on the remote Bot host')
      }
      const ownerParent = parent ?? latest.parentSessionId
      const parentSession = sessionService.getSession(ownerParent)
      if (!parentSession?.botId || parentSession.botId !== latest.botId || parentSession.management !== 'active') {
        return conflict('Only the originating Bot conversation may dispatch')
      }
      if (source && ownerParent !== source) {
        return conflict('Only the originating Bot conversation may dispatch')
      }
      if (!ctx.deps.delegatePeer) {
        return rpcErr(id, createHarborError('UNAVAILABLE', 'Cross-host delegation unavailable'))
      }
      const remoteSessionId = onHostId(remoteWorkerHost, worker)
      const parentBot = botService?.get(parentSession.botId)
      const origin = {
        botId: parentSession.botId,
        ...(parentBot?.name ? { botName: parentBot.name } : {}),
        sessionId: ownerParent
      }
      if (method === RPC_METHOD.WORKER_STOP) {
        try {
          await ctx.deps.delegatePeer(remoteWorkerHost, {
            action: 'stop',
            sessionId: remoteSessionId,
            origin
          })
        } catch (e) {
          return conflict(e instanceof Error ? e.message : '远端停止失败')
        }
        const active = workers.open(worker)
        if (active) workers.resolve(active.dispatchId, true)
        return rpcOk(id, { sessionId: worker, sent: true })
      }
      const content = asNonEmptyString(params.content)
      if (!content) return invalid('Content required')
      if (content.trim().length > MAX_DELEGATE_PROMPT_LENGTH) {
        return invalid(`Cross-host delegation prompt must not exceed ${MAX_DELEGATE_PROMPT_LENGTH} characters`)
      }
      if (!source) {
        // Human direct send without source does not create a parent-reporting dispatch.
        try {
          await ctx.deps.delegatePeer(remoteWorkerHost, {
            action: 'send',
            sessionId: remoteSessionId,
            prompt: content,
            origin
          })
          return rpcOk(id, { sessionId: worker, sent: true })
        } catch (e) {
          return conflict(e instanceof Error ? e.message : '远端发送失败')
        }
      }
      const requestId = asNonEmptyString(params.requestId) ?? id
      const replay = (prior: WorkerDispatch) => prior.workerSessionId === worker
        ? rpcOk(id, {
            sessionId: worker,
            workerId: worker,
            dispatchId: prior.dispatchId,
            dispatchStatus: prior.status,
            beforeSeq: prior.beforeSeq
          })
        : conflict('Request already assigned to a different Worker')
      const prior = workers.prior(ownerParent, requestId)
      if (prior) return replay(prior)
      try {
        workers.checkCapacity(parentSession.botId, ownerParent, worker)
      } catch (e) {
        return conflict(e instanceof Error ? e.message : 'Cannot dispatch')
      }

      // A human may have used the child since the last dispatch. Snapshot the
      // remote cursor before reserving, without sending any user input.
      let dispatch: WorkerDispatch
      try {
        const snapshot = await ctx.deps.delegatePeer(remoteWorkerHost, {
          action: 'status', sessionId: remoteSessionId, origin
        })
        const concurrent = workers.prior(ownerParent, requestId)
        if (concurrent) return replay(concurrent)
        if (snapshot.sessionId !== remoteSessionId || (snapshot.status === 'failed' && !snapshot.summary))
          return conflict(snapshot.errorMessage ?? 'Remote session unavailable')
        if (workers.latest(worker)?.dispatchId !== latest.dispatchId) return conflict('Worker changed during dispatch')
        const beforeSeq = snapshot.beforeSeq > 0
          ? snapshot.beforeSeq
          : Math.max(snapshot.endSeq ?? 0, latest.endSeq ?? 0, latest.beforeSeq)
        dispatch = workers.start({
          workerSessionId: worker,
          parentSessionId: ownerParent,
          botId: parentSession.botId,
          requestId,
          title: content,
          beforeSeq,
          source: 'bot'
        })
      } catch (e) {
        return conflict(e instanceof Error ? e.message : 'Cannot dispatch')
      }
      let sent
      try {
        sent = await ctx.deps.delegatePeer(remoteWorkerHost, {
          action: 'send', sessionId: remoteSessionId, prompt: content, origin
        })
      } catch (e) {
        const message = e instanceof Error ? e.message : '远端发送失败'
        workers.fail(dispatch.dispatchId, message, true)
        return rpcErr(id, createHarborError('OUTCOME_UNKNOWN', message))
      }
      dispatch = workers.syncRemote(dispatch.dispatchId, {
        status: 'running',
        ...(typeof sent.beforeSeq === 'number' && sent.beforeSeq >= dispatch.beforeSeq
          ? { beforeSeq: sent.beforeSeq }
          : {})
      })!
      return rpcOk(id, {
        sessionId: worker,
        workerId: worker,
        sent: true,
        beforeSeq: dispatch.beforeSeq,
        dispatchId: dispatch.dispatchId,
        dispatchStatus: dispatch.status
      })
    }

    if (!worker || (!session?.createdByBotId && !session?.delegatedFrom) || (parent && session.createdBySessionId !== parent))
      return invalid('Unknown Worker')
    if (method === RPC_METHOD.WORKER_SET_KEEP_ALIVE) {
      if (typeof params.keepAlive !== 'boolean' || source) return invalid('User setting required')
      return fromResult(id, await sessionService.setKeepAlive(worker, params.keepAlive))
    }
    if (method === RPC_METHOD.WORKER_RESOLVE) {
      const d = workers.open(worker)
      if (
        !d ||
        d.dispatchId !== params.dispatchId ||
        source ||
        (conn.transport !== 'ws' ||
          (conn.clientKind !== 'frontend' && conn.clientKind !== 'remote') ||
          conn.trusted === false) ||
        params.confirm !== true ||
        session.activity !== 'idle' ||
        !workers.resolve(d.dispatchId)
      )
        return invalid('Confirm an uncertain inactive dispatch')
      ctx.deps.eventBus.publish({ kind: 'session', payload: { type: 'session.updated', session } })
      return rpcOk(id, workers.get(d.dispatchId))
    }
    if (method === RPC_METHOD.WORKER_GET)
      return rpcOk(id, { session: withApprovals(session), latest: workers.latest(worker) })
    if (method === RPC_METHOD.WORKER_DISPATCHES) return rpcOk(id, workers.list(worker))
    if (!session.createdBySessionId) return invalid('No originating conversation')
    return agents[RPC_METHOD.AGENT_SEND_TURN]!({
      ...call,
      params: method === RPC_METHOD.WORKER_STOP ? { ...params, interrupt: true, content: '' } : params
    })
  }
  return Object.fromEntries(
    [
      RPC_METHOD.WORKER_SET_KEEP_ALIVE,
      RPC_METHOD.WORKER_RESOLVE,
      RPC_METHOD.WORKER_BOTS,
      RPC_METHOD.WORKER_START,
      RPC_METHOD.WORKER_SEND,
      RPC_METHOD.WORKER_STOP,
      RPC_METHOD.WORKER_GET,
      RPC_METHOD.WORKER_LIST,
      RPC_METHOD.WORKER_DISPATCHES,
      RPC_METHOD.WORKER_READ,
      RPC_METHOD.WORKER_WAIT
    ].map((method) => [method, handle])
  )
}
