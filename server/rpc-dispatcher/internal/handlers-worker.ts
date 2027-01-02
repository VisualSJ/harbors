import { projectWork, validWorkerDirectory } from './worker-task.js'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import {
  createHarborError,
  hostKey,
  MAX_DELEGATE_PROMPT_LENGTH,
  MAX_SESSION_TITLE_LENGTH,
  onHostId,
  resolveBotDelegation,
  resourceHost,
  RPC_METHOD,
  sliceUtf16Safe,
  truncateUtf16Safe,
  type SessionRecord,
  type WorkerDispatch,
  type WorkerFailureReason
} from '@harbor/contracts'
import {
  DEFAULT_DISPATCH_READ_LIMIT,
  MAX_DISPATCH_PAGE_LIMIT,
  dispatchTextPage,
  workerDirectory
} from '@harbor/core'
import {
  asNonEmptyString,
  asOptionalBoolean,
  asOptionalInt,
  asOptionalString,
  asOptionalStringArray,
  fromResult,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcCallContext,
  type RpcMethodTable
} from './rpc-helpers.js'

const execFileAsync = promisify(execFile)
const MAX_CHANGED_FILES = 100

function resolveFailureReason(d: WorkerDispatch): WorkerFailureReason | null {
  if (d.failureReason) return d.failureReason
  if (d.status === 'interrupted') return 'interrupted'
  if (d.status === 'failed') return 'execution_error'
  return null
}

async function readGitChangedFiles(cwd: string): Promise<string[] | undefined> {
  if (!cwd || !cwd.trim()) return undefined
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', cwd, 'status', '--porcelain', '-uall', '--ignore-submodules=none'],
      { timeout: 1500, maxBuffer: 256 * 1024 }
    )
    const seen = new Set<string>()
    for (const rawLine of stdout.split('\n')) {
      if (rawLine.length < 4) continue
      let filePath = rawLine.slice(3).trim()
      const renameIdx = filePath.indexOf(' -> ')
      if (renameIdx !== -1 && /^(R|C)/.test(rawLine)) {
        filePath = filePath.slice(renameIdx + 4).trim()
      }
      if (filePath.startsWith('"') && filePath.endsWith('"') && filePath.length >= 2) {
        filePath = filePath.slice(1, -1)
      }
      if (filePath) {
        seen.add(filePath)
        if (seen.size >= MAX_CHANGED_FILES) break
      }
    }
    return [...seen]
  } catch {
    return undefined
  }
}

function formatRemoteSummaryText(
  reply: string,
  dispatchId: string,
  offset?: number,
  limit?: number
): {
  readonly assistantReply: string
  readonly totalChars: number
  readonly truncated: boolean
  readonly offset?: number
  readonly limit?: number
  readonly nextOffset?: number | null
} {
  const minLimit = offset !== undefined ? 1 : 256
  const maxChars = Math.min(
    MAX_DISPATCH_PAGE_LIMIT,
    Math.max(minLimit, limit ?? DEFAULT_DISPATCH_READ_LIMIT)
  )
  const totalChars = reply.length
  if (offset !== undefined) {
    const start = Math.min(offset, totalChars)
    return dispatchTextPage(reply.slice(start, start + maxChars + 2), start, maxChars, totalChars)
  }
  if (totalChars <= maxChars) {
    return { assistantReply: reply, totalChars, truncated: false }
  }
  const headBudget = Math.max(64, Math.floor((maxChars * 12) / 32) - 120)
  const head = sliceUtf16Safe(reply, headBudget)
  const placeholder = `\n\n...[Truncated ${totalChars} chars total. Read segments with: harbor worker read --dispatch ${dispatchId} --offset ${head.length} --limit ${DEFAULT_DISPATCH_READ_LIMIT} --json]...\n\n`
  const tailBudget = Math.max(64, maxChars - head.length - placeholder.length - 16)
  let tailStart = Math.max(head.length, totalChars - tailBudget)
  const code = reply.charCodeAt(tailStart)
  if (tailStart > 0 && code >= 0xdc00 && code <= 0xdfff) tailStart += 1
  const tail = reply.slice(tailStart)
  const omitted = Math.max(0, totalChars - head.length - tail.length)
  const banner = `\n\n...[Truncated ${omitted} of ${totalChars} chars. Read middle segments with: harbor worker read --dispatch ${dispatchId} --offset ${head.length} --limit ${DEFAULT_DISPATCH_READ_LIMIT} --json]...\n\n`
  return {
    assistantReply: `${head}${banner}${tail}`,
    totalChars,
    truncated: true,
    nextOffset: head.length
  }
}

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

    const latestLocal = session && !session.botId ? workers.latest(session.sessionId) : undefined
    const currentParent = latestLocal?.parentSessionId ?? session?.createdBySessionId
    const work = projectWork(ctx.deps, parent ?? '', params.taskId)
    if (params.independentReview !== undefined && (typeof params.independentReview !== 'boolean' ||
        method !== RPC_METHOD.WORKER_START || params.targetBotId || params.bot)) return invalid('Expected a project review')
    if (params.taskId !== undefined && (!parent || !asNonEmptyString(params.taskId))) return invalid('Expected taskId and parent')
    if (method === RPC_METHOD.WORKER_START || method === RPC_METHOD.WORKER_SEND || params.taskId !== undefined) {
      const reason = work.conflict()
      if (reason) return conflict(reason)
      const prior = parent && workers.prior(parent, asNonEmptyString(params.requestId) ?? id)
      if (prior && (prior.taskId ?? undefined) !== work.taskId) return conflict('请求编号已用于另一任务')
    }
    if (method === RPC_METHOD.WORKER_STOP && latestLocal &&
        ((parent && currentParent !== parent) || (params.dispatchId && latestLocal.dispatchId !== params.dispatchId))) {
      return conflict('委派已变化，无法中断')
    }
    const childOnly = params.relation === 'child'
    if (childOnly && (!parent || params.all || params.scope === 'bot' ||
        (worker && (!session || session.botId || currentParent !== parent)))) {
      return invalid('Expected a project child of this conversation')
    }
    if (method === RPC_METHOD.WORKER_SEND && params.relation === 'dispatch' &&
        !resourceHost(worker ?? '') && (!session?.delegatedFrom || session.delegatedFrom.sessionId !== parent)) {
      return invalid('Expected an existing Bot exchange with this conversation')
    }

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
      if (!childOnly) await ctx.deps.reconcileRemote?.()
      const scopeParam = asOptionalString(params.scope)?.trim()
      if (scopeParam !== undefined && scopeParam !== '' && scopeParam !== 'session' && scopeParam !== 'bot') {
        return invalid('Invalid scope; expected "session" or "bot"')
      }
      const botScope = scopeParam === 'bot' || params.all === true
      const requestedWorkspace = asNonEmptyString(params.workspaceId)
      const parentBotId = parent ? sessionService.getSession(parent)?.botId ?? undefined : undefined
      const requestedBotId =
        asNonEmptyString(params.botId) ?? (botScope ? parentBotId : undefined)
      const filterParent = botScope ? undefined : parent
      const localItems = sessionService
        .listSessions(requestedWorkspace)
        .filter(
          (s) =>
            s.createdByBotId && (!childOnly || !s.botId) &&
            (!filterParent || (workers.latest(s.sessionId)?.parentSessionId ?? s.createdBySessionId) === filterParent) &&
            (!requestedBotId || s.createdByBotId === requestedBotId) &&
            s.management !== 'archived'
        )
        .map((s) => ({
          session: withApprovals(s),
          latest: workers.latest(s.sessionId)
        }))
      const remoteItems = childOnly || requestedWorkspace
        ? []
        : await Promise.all(
            workers.remoteByParent(filterParent, requestedBotId).map(async (d) => ({
              session: await projectRemoteDelegatedSession(d),
              latest: d
            }))
          )
      return rpcOk(id, [...remoteItems, ...localItems])
    }

    if (method === RPC_METHOD.WORKER_STOP) {
      const hasTarget = params.sessionId !== undefined || params.remoteSessionId !== undefined
      if ((params.all === true && hasTarget) || (params.all !== true && !worker)) {
        return invalid('worker.stop requires either a sessionId or explicit all: true')
      }
    }
    if (method === RPC_METHOD.WORKER_STOP && params.all === true) {
      if (!parent) return invalid('parentSessionId is required to stop active subtasks')
      const parentSession = sessionService.getSession(parent)
      if (!parentSession) {
        return rpcErr(id, createHarborError('NOT_FOUND', `Session not found: ${parent}`))
      }
      if (source && parent !== source) {
        return conflict('Only the originating Bot conversation may stop its subtasks')
      }
      if (!source && ctx.deps.queues && ctx.deps.queueTurn) {
        const pending = ctx.deps.queues.get(parent)
        pending.stopSeq = ctx.deps.queueTurn(parent).seq
        ctx.deps.queues.put(parent, pending)
      }
      const affected = workers.interruptByParent(parent)
      await ctx.waitForRemoteStops?.(affected.map(d => d.dispatchId))
      const stoppedDispatches = affected.filter(d => workers.get(d.dispatchId)?.status === 'interrupted')
      const refreshedParent = sessionService.getSession(parent)
      if (refreshedParent) {
        ctx.deps.eventBus.publish({
          kind: 'session',
          payload: { type: 'session.updated', session: refreshedParent }
        })
      }
      const pending = affected.filter(d => workers.get(d.dispatchId)?.finishedAtMs === null)
      if (pending.length) {
        return rpcErr(id, createHarborError('OUTCOME_UNKNOWN',
          `已停止 ${stoppedDispatches.length} 个子任务，另有 ${pending.length} 个远端停止待确认，请核实或重试`))
      }
      return rpcOk(id, {
        parentSessionId: parent,
        stoppedCount: stoppedDispatches.length,
        dispatchIds: stoppedDispatches.map((item) => item.dispatchId)
      })
    }

    if (method === RPC_METHOD.WORKER_READ || method === RPC_METHOD.WORKER_WAIT) {
      const consume =
        source || (params.acknowledge === true && conn.clientKind === 'frontend' && !call.remote)
      const rawOffset = params.offset !== undefined ? asOptionalInt(params.offset) : undefined
      const rawLimit = params.limit !== undefined ? asOptionalInt(params.limit) : undefined
      if (params.offset !== undefined && (rawOffset === undefined || rawOffset < 0)) {
        return invalid('offset must be a non-negative integer')
      }
      if (params.limit !== undefined && (rawLimit === undefined || rawLimit < 1)) {
        return invalid('limit must be a positive integer')
      }

      const readOneDispatch = async (
        d: WorkerDispatch
      ): Promise<
        | { readonly ok: true; readonly value: Record<string, unknown> }
        | { readonly ok: false; readonly error: import('@harbor/contracts').HarborError }
      > => {
        const remoteHost = resourceHost(d.workerSessionId)
        const failureReason = resolveFailureReason(d)
        const projectedDispatch: WorkerDispatch =
          d.failureReason !== undefined ? d : { ...d, failureReason }

        if (remoteHost) {
          const parsedSummary = d.resultSummary
            ? (JSON.parse(d.resultSummary) as Record<string, unknown>)
            : undefined
          const summary =
            parsedSummary && typeof parsedSummary.assistantReply === 'string'
              ? {
                  ...parsedSummary,
                  ...formatRemoteSummaryText(
                    parsedSummary.assistantReply,
                    d.dispatchId,
                    rawOffset,
                    rawLimit
                  )
                }
              : parsedSummary
          const ackSeq = d.finishedAtMs
            ? Number.MAX_SAFE_INTEGER
            : (d.endSeq ??
              (typeof summary?.lastSeq === 'number' ? summary.lastSeq : undefined) ??
              (d.status === 'waiting_input' ? d.startSeq : null))
          if (consume && (!parent || d.parentSessionId === parent) && ackSeq) workers.outbox.consume(d.dispatchId, ackSeq)
          return {
            ok: true,
            value: {
              dispatch: projectedDispatch,
              failureReason,
              ...(summary ? { summary } : {})
            }
          }
        }

        const localSession = sessionService.getSession(d.workerSessionId)
        const changedFiles =
          method === RPC_METHOD.WORKER_READ &&
          localSession?.cwd &&
          localSession.workspaceId !== '__harbor_bots__'
            ? await readGitChangedFiles(localSession.cwd)
            : undefined

        if (!d.startSeq) {
          if (consume && (!parent || d.parentSessionId === parent) && d.endSeq) workers.outbox.consume(d.dispatchId, d.endSeq)
          return {
            ok: true,
            value: {
              dispatch: projectedDispatch,
              failureReason,
              ...(changedFiles !== undefined ? { changedFiles } : {})
            }
          }
        }
        const result = agentSupervisor.readDispatchSummary
          ? agentSupervisor.readDispatchSummary(d.workerSessionId, {
              fromSeq: d.startSeq,
              throughSeq: d.endSeq ?? undefined,
              dispatchId: d.dispatchId,
              ...(rawOffset !== undefined ? { offset: rawOffset } : {}),
              ...(rawLimit !== undefined ? { limit: rawLimit } : {})
            })
          : agentSupervisor.readLatestSummary(d.workerSessionId, d.endSeq ?? undefined)
        if (!result.ok) return { ok: false, error: result.error }
        if (consume && (!parent || d.parentSessionId === parent)) workers.outbox.consume(d.dispatchId, result.value.lastSeq)
        return {
          ok: true,
          value: {
            dispatch: projectedDispatch,
            failureReason,
            summary: result.value,
            ...(changedFiles !== undefined ? { changedFiles } : {})
          }
        }
      }

      const waitOneDispatch = async (
        initial: WorkerDispatch,
        deadline: number
      ): Promise<
        | { readonly ok: true; readonly value: Record<string, unknown> }
        | { readonly ok: false; readonly error: import('@harbor/contracts').HarborError }
      > => {
        let d: WorkerDispatch | undefined = initial
        const remoteHost = resourceHost(d.workerSessionId)
        if (remoteHost) {
          await ctx.deps.reconcileRemote?.(d.dispatchId)
          d = workers.get(d.dispatchId)
          if (!d) return { ok: false, error: createHarborError('INVALID_ARGUMENT', 'Worker removed') }
          while (!d.finishedAtMs && d.status !== 'uncertain' && d.status !== 'waiting_input' && d.status !== 'waiting_approval') {
            if (Date.now() >= deadline) {
              return {
                ok: false,
                error: createHarborError('TIMEOUT', 'Timed out waiting for delegated Bot')
              }
            }
            await new Promise((r) =>
              setTimeout(r, Math.min(400, Math.max(50, deadline - Date.now())))
            )
            await ctx.deps.reconcileRemote?.(d.dispatchId)
            d = workers.get(d.dispatchId)
            if (!d) return { ok: false, error: createHarborError('INVALID_ARGUMENT', 'Worker removed') }
          }
          return readOneDispatch(d)
        }

        if (!d.finishedAtMs && d.status !== 'uncertain') {
          const remaining = Math.max(1, deadline - Date.now())
          const wait = await agentSupervisor.waitForIdle(d.workerSessionId, {
            afterSeq: d.beforeSeq,
            timeoutMs: remaining
          })
          if (!wait.ok && wait.error.code !== 'BACKPRESSURE') {
            return { ok: false, error: wait.error }
          }
          d = workers.get(d.dispatchId)
          if (!d) return { ok: false, error: createHarborError('INVALID_ARGUMENT', 'Worker removed') }
        }
        return readOneDispatch(d)
      }

      const rawDispatchStr = asNonEmptyString(params.dispatchId)
      const explicitList = asOptionalStringArray(params.dispatchIds)
        ?.map((s) => s.trim())
        .filter(Boolean)
      const commaList =
        !explicitList && rawDispatchStr && rawDispatchStr.includes(',')
          ? rawDispatchStr
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
      const multiIds = explicitList ?? commaList
      const waitAll = method === RPC_METHOD.WORKER_WAIT && params.all === true

      if (waitAll || (method === RPC_METHOD.WORKER_WAIT && multiIds && multiIds.length > 0)) {
        const timeout = Number(params.timeoutMs ?? 180000)
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 180000) {
          return invalid('timeoutMs must be 1..180000')
        }
        let targets: WorkerDispatch[] = []
        if (waitAll) {
          if (!parent) return invalid('parentSessionId is required for worker.wait --all')
          targets = workers.unconsumedByParent(parent)
        } else if (multiIds) {
          const deduped = [...new Set(multiIds)]
          const callerBotId = parent ? sessionService.getSession(parent)?.botId : undefined
          for (const did of deduped) {
            const found = workers.get(did)
            if (
              !found ||
              (parent &&
                found.parentSessionId !== parent &&
                (!callerBotId || found.botId !== callerBotId))
            ) {
              return invalid(`Unknown dispatch: ${did}`)
            }
            targets.push(found)
          }
        }
        if (targets.length === 0) {
          return rpcOk(id, { items: [], allSettled: true })
        }
        const deadline = Date.now() + timeout
        const settled = await Promise.all(targets.map((target) => waitOneDispatch(target, deadline)))
        const firstError = settled.find((r) => !r.ok)
        if (firstError && !firstError.ok) {
          return rpcErr(id, firstError.error)
        }
        return rpcOk(id, {
          items: settled.filter((r): r is { ok: true; value: Record<string, unknown> } => r.ok).map((r) => r.value),
          allSettled: true
        })
      }

      let d = workers.get(rawDispatchStr ?? '')
      if (!d) return invalid('Unknown dispatch')
      if (worker && d.workerSessionId !== worker) return invalid('Unknown dispatch')
      if (parent && d.parentSessionId !== parent) {
        const callerBotId = sessionService.getSession(parent)?.botId
        if (!callerBotId || d.botId !== callerBotId) {
          return invalid('Unknown dispatch')
        }
      }
      if (method === RPC_METHOD.WORKER_WAIT) {
        const timeout = Number(params.timeoutMs ?? 180000)
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 180000) {
          return invalid('timeoutMs must be 1..180000')
        }
        const waited = await waitOneDispatch(d, Date.now() + timeout)
        return waited.ok ? rpcOk(id, waited.value) : rpcErr(id, waited.error)
      }
      if (resourceHost(d.workerSessionId)) {
        await ctx.deps.reconcileRemote?.(d.dispatchId)
        d = workers.get(d.dispatchId)
        if (!d) return invalid('Worker removed')
      }
      const readRes = await readOneDispatch(d)
      return readRes.ok ? rpcOk(id, readRes.value) : rpcErr(id, readRes.error)
    }

    if (method === RPC_METHOD.WORKER_START) {
      if (params.safetyMode !== undefined || params.defaultSafetyMode !== undefined) {
        return invalid('worker.start does not accept safetyMode parameters; permissions use target defaults and can be switched in the workbench')
      }
      const initialPrompt = asNonEmptyString(params.initialPrompt)
      if (!parent || !initialPrompt) return invalid('Parent and prompt required')
      if (params.managedWorktree !== undefined || params.temporaryDirectory !== undefined) {
        return invalid('项目委派必须使用已登记项目或由服务端创建的工作树')
      }
      if (params.reuseSessionId !== undefined && (!asNonEmptyString(params.reuseSessionId) ||
          params.independentReview || params.newSession || params.worktree || params.targetBotId || params.bot ||
          params.agentKind || params.agent || params.kind || params.model || params.speed || params.effort)) {
        return invalid('指定项目会话不能同时新建、委派 Bot 或覆盖启动配置')
      }
      const targetBotRaw = asNonEmptyString(params.targetBotId) ?? asNonEmptyString(params.bot)
      const workspaceId = asNonEmptyString(params.workspaceId)
      if (targetBotRaw && workspaceId) {
        return invalid('Specify either workspaceId (same-host project Worker) or targetBotId (Bot delegation), not both')
      }
      if (!targetBotRaw) {
        if (workspaceId && resourceHost(workspaceId)) {
          return invalid('项目 Worker 仅限在当前 Bot 所在主机启动；跨主机协作请委派给目标主机上的 Bot')
        }
        const useWorktree = asOptionalBoolean(params.worktree) === true
        const requestedBranch = asOptionalString(params.branch)?.trim()
        if (!useWorktree && requestedBranch) {
          return invalid('--branch requires --worktree')
        }
        let effectiveCwd = params.cwd
        let managedWorktree: import('@harbor/contracts').ManagedWorkerWorktree | undefined
        if (useWorktree) {
          if (!workspaceId || workspaceId === '__harbor_bots__') {
            return invalid('Managed worktree requires a registered project workspaceId')
          }
          const baseProject = ctx.deps.workspaceService.get(workspaceId)
          if (!baseProject) {
            return rpcErr(id, createHarborError('NOT_FOUND', 'Workspace not found: ' + workspaceId))
          }
          if (!await validWorkerDirectory(ctx.deps, workspaceId, baseProject.path)) {
            return rpcErr(id, createHarborError('UNAUTHORIZED', '项目工作目录已不可用'))
          }
          if (!ctx.deps.workspaceService.createManagedWorkerWorktree) {
            return rpcErr(
              id,
              createHarborError('UNAVAILABLE', 'Managed worktree service unavailable')
            )
          }
          const requestId = asNonEmptyString(params.requestId) ?? id
          const prior = workers.prior(parent, requestId)
          if (prior) {
            const existingSession = sessionService.getSession(prior.workerSessionId)
            return rpcOk(id, {
              ...(existingSession ? withApprovals(existingSession) : {}),
              sessionId: prior.workerSessionId,
              workerId: prior.workerSessionId,
              dispatchId: prior.dispatchId,
              dispatchStatus: prior.status
            })
          }
          const parentSession = sessionService.getSession(parent)
          if (
            !parentSession?.botId ||
            parentSession.management !== 'active' ||
            !sessionService.acceptsRuntimeInput(parent)
          ) {
            return conflict('Worker requires an active Bot conversation')
          }
          try {
            workers.checkCapacity(parentSession.botId, parent)
          } catch (e) {
            return conflict(e instanceof Error ? e.message : 'Cannot dispatch')
          }
          const wtRes = await ctx.deps.workspaceService.createManagedWorkerWorktree({
            repoPath: baseProject.repoPath || baseProject.path,
            ...(requestedBranch ? { branch: requestedBranch } : {}),
            title: asOptionalString(params.title) ?? initialPrompt
          })
          if (!wtRes.ok) return rpcErr(id, wtRes.error)
          managedWorktree = wtRes.value
          if (params.cwd !== undefined && params.cwd !== baseProject.path) {
            const subdir = asNonEmptyString(params.cwd)
            if (!subdir) {
              await ctx.deps.workspaceService
                .cleanupManagedWorkerWorktree?.(managedWorktree)
                .catch(() => {})
              return invalid('Expected a valid relative working directory inside worktree')
            }
            try {
              effectiveCwd = await workerDirectory(managedWorktree.path, subdir)
            } catch {
              await ctx.deps.workspaceService
                .cleanupManagedWorkerWorktree?.(managedWorktree)
                .catch(() => {})
              return invalid('Invalid project working directory inside worktree')
            }
          } else {
            effectiveCwd = managedWorktree.path
          }
        }
        const hasExplicitAgent =
          params.useDefaultAgent !== true &&
          Boolean(
            asNonEmptyString(params.agentKind) ??
              asNonEmptyString(params.agent) ??
              asNonEmptyString(params.kind)
          )
        const createRes = await agents[RPC_METHOD.AGENT_CREATE]!({
          ...call,
          params: {
            ...params,
            ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
            ...(managedWorktree ? { managedWorktree } : {}),
            ...(!hasExplicitAgent ? { useDefaultAgent: true } : {}),
            createdBySessionId: parent,
            mode: 'structured'
          }
        })
        if (managedWorktree && createRes.error) {
          await ctx.deps.workspaceService
            .cleanupManagedWorkerWorktree?.(managedWorktree)
            .catch(() => {})
        }
        return createRes
      }

      if (params.worktree !== undefined || params.branch !== undefined) {
        return invalid('委派给其他 Bot 时运行在目标 Bot 目录，不接受 --worktree 或 --branch 参数')
      }

      if (
        params.agent !== undefined ||
        params.agentKind !== undefined ||
        params.kind !== undefined ||
        params.model !== undefined ||
        params.speed !== undefined || params.effort !== undefined
      ) {
        return invalid('委派给其他 Bot 时使用目标 Bot 自身配置，不接受 --agent / --model / --effort / --speed 参数')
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
            taskId: work.taskId, cycleRunId: work.cycleRunId,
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
            speed: config.speed,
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
          taskId: work.taskId, cycleRunId: work.cycleRunId,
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
        const active = workers.open(worker)
        if (!active || active.parentSessionId !== ownerParent || !workers.requestRemoteStop(active.dispatchId)) {
          return conflict('没有可停止的在途委派')
        }
        try {
          const result = await ctx.deps.delegatePeer(remoteWorkerHost, {
            action: 'stop',
            sessionId: remoteSessionId,
            origin
          })
          if (result.sessionId !== remoteSessionId || result.status !== 'interrupted') {
            return rpcErr(id, createHarborError('OUTCOME_UNKNOWN', '远端停止待确认，请核实或重试'))
          }
        } catch {
          return rpcErr(id, createHarborError('OUTCOME_UNKNOWN', '远端停止待确认，重连后核实'))
        }
        if (workers.open(worker)?.dispatchId === active.dispatchId) {
          if (!source) {
            workers.syncRemote(active.dispatchId, { status: 'interrupted' })
          } else {
            workers.resolve(active.dispatchId, true)
          }
        }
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
        const current = projectWork(ctx.deps, ownerParent, params.taskId)
        if (current.conflict() || current.taskId !== work.taskId || current.cycleRunId !== work.cycleRunId) {
          return conflict('任务负责范围已变化')
        }
        const beforeSeq = snapshot.beforeSeq > 0
          ? snapshot.beforeSeq
          : Math.max(snapshot.endSeq ?? 0, latest.endSeq ?? 0, latest.beforeSeq)
        dispatch = workers.start({
          taskId: work.taskId, cycleRunId: work.cycleRunId,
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

    if (!worker || (!session?.createdByBotId && !session?.delegatedFrom)) {
      return invalid('Unknown Worker')
    }
    if (parent && currentParent !== parent) {
      const parentBotId = sessionService.getSession(parent)?.botId
      if (!parentBotId || session.createdByBotId !== parentBotId) {
        return invalid('Unknown Worker')
      }
      if (
        (method === RPC_METHOD.WORKER_SEND || method === RPC_METHOD.WORKER_STOP) &&
        (workers.open(worker) || (session.activity && session.activity !== 'idle'))
      ) {
        return conflict('Worker currently has an unfinished dispatch in another conversation')
      }
    }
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
      params: {
        ...params,
        ...(parent && conn.clientKind === 'cli' ? { fromBotSession: parent } : {}),
        ...(method === RPC_METHOD.WORKER_STOP ? { interrupt: true, content: '' } : {})
      }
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
