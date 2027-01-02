import { DelegateStartRejected } from '../../nodes/index.js'
import {
  NodeDelegateResult,
  NodeSnapshot,
  resolveBotDelegation,
  TaskSyncDeltaSchema,
  type NodeOperation,
  type SessionDelegationOrigin
} from '@harbor/contracts'
import type { RpcDispatcherDeps } from '../../rpc-dispatcher/index.js'

export interface NodeResourceCaller {
  readonly nodeId: string
  readonly name?: string
  readonly trusted?: boolean
  readonly syncTasks?: boolean
  readonly isLocalSelf?: boolean
}

export function nodeResources({
  admit,
  available = () => true,
  defaults,
  tasks: suppliedTasks,
  getTasks,
  onTaskClockDrift,
  onTaskSynced,
  workspaceService,
  botService,
  sessionService,
  agentSupervisor,
  workers
}: Required<Pick<RpcDispatcherDeps, 'workspaceService' | 'botService' | 'sessionService' | 'agentSupervisor'>> &
  Pick<RpcDispatcherDeps, 'tasks' | 'workers' | 'defaults'> & {
    getTasks?: () => RpcDispatcherDeps['tasks']
    admit?: RpcDispatcherDeps['admitBusiness']
    available?: (id: 'task' | 'bot') => boolean
    onTaskClockDrift?: (peerNodeId: string, driftMs?: number) => void
    onTaskSynced?: (peerNodeId: string) => void
  }) {
  const starting = new Set<string>()
  function statusOf(
    delegated: ReturnType<typeof sessionService.getSession>,
    sessionId: string,
    afterSeq: number,
    mode: 'followUp' | 'status' | 'reservation'
  ) {
    if (!delegated || delegated.management === 'archived') {
      return NodeDelegateResult.parse({
        sessionId,
        botId: delegated?.botId ?? 'unknown',
        title: delegated?.title ?? sessionId,
        beforeSeq: afterSeq,
        status: 'failed',
        sessionState: delegated ? 'archived' : 'missing',
        errorMessage: delegated ? '远端子 Bot 会话已归档' : '未找到远端子 Bot 会话'
      })
    }
    // A status probe without a cursor prepares a follow-up. Report fatal
    // session states instead of masking them as running.
    if (mode === 'followUp') {
      const failed = delegated.status === 'error' || delegated.status === 'exited'
      return NodeDelegateResult.parse({
        sessionId,
        sessionState: 'present',
        botId: delegated.botId ?? 'unknown',
        title: delegated.title,
        beforeSeq: agentSupervisor.lastAgentSeq(sessionId),
        status: failed ? 'failed' : 'running',
        ...(failed ? { errorMessage: '远端子 Bot 会话异常结束' } : {})
      })
    }
    const exec = workers
      ? workers.execution(delegated, (sid) => agentSupervisor.pendingApprovalCount(sid))
      : undefined
    const latestSummary = agentSupervisor.readLatestSummary(delegated.sessionId)
    const hasNewTurn = afterSeq === 0 || !workers || workers.hasTurnAfter(delegated.sessionId, afterSeq)
    let status: NodeDelegateResult['status'] = 'running'
    let errorMessage: string | undefined
    let endSeq: number | undefined
    let summary: NodeDelegateResult['summary']
    if (exec?.status === 'waiting_approval' || delegated.status === 'waiting_approval') {
      status = 'waiting_approval'
    } else if (exec?.status === 'waiting_input' || delegated.status === 'waiting_input') {
      status = 'waiting_input'
    } else if (delegated.status === 'running' || exec?.pendingWork) {
      status = 'running'
    } else if (hasNewTurn && latestSummary.ok && latestSummary.value.lastSeq > afterSeq) {
      summary = {
        sessionId: latestSummary.value.sessionId,
        title: latestSummary.value.title,
        agentKind: latestSummary.value.agentKind,
        status: latestSummary.value.status,
        turnId: latestSummary.value.turnId,
        lastSeq: latestSummary.value.lastSeq,
        ...(latestSummary.value.userPrompt ? { userPrompt: latestSummary.value.userPrompt } : {}),
        assistantReply: latestSummary.value.assistantReply,
        toolCount: latestSummary.value.toolCount,
        ...(latestSummary.value.errorMessage ? { errorMessage: latestSummary.value.errorMessage } : {})
      }
      endSeq = latestSummary.value.lastSeq
      if (latestSummary.value.outcome === 'interrupted') {
        status = 'interrupted'
      } else if (
        delegated.status === 'error' ||
        latestSummary.value.outcome === 'failed' ||
        latestSummary.value.errorMessage
      ) {
        status = 'failed'
        errorMessage = latestSummary.value.errorMessage ?? '远端子 Bot 执行失败'
      } else {
        status = 'completed'
      }
    } else if (delegated.status === 'error' || delegated.status === 'exited') {
      status = 'failed'
      errorMessage = '远端子 Bot 会话异常结束'
    }
    return NodeDelegateResult.parse({
      sessionState: 'present',
      sessionId: delegated.sessionId,
      botId: delegated.botId ?? 'unknown',
      title: delegated.title,
      beforeSeq: afterSeq,
      ...(endSeq !== undefined ? { endSeq } : {}),
      status,
      ...(errorMessage ? { errorMessage } : {}),
      ...(summary && mode === 'status' ? { summary } : {})
    })
  }

  async function execute(
    input: NodeOperation,
    caller: NodeResourceCaller | undefined,
    markAttempted: () => void
  ) {
    if (input.op === 'workbench') throw Error('需要独立授权')

    if (caller && !caller.isLocalSelf) {
      if (caller.trusted === false) {
        throw Error('未授权访问')
      }
      if (input.op === 'taskSync' && caller.syncTasks !== true) {
        throw Error('未开启任务账本共享')
      }
    }

    const tasks = available('task') ? suppliedTasks ?? getTasks?.() : undefined
    if (input.op === 'list') {
      const workspaces = workspaceService.list().filter((w) => w.workspaceId !== '__harbor_bots__')
      const shared = new Set(workspaces.map((w) => w.workspaceId))
      const canReadTasks = !caller || caller.isLocalSelf || caller.syncTasks === true
      return NodeSnapshot.parse({
        workspaces,
        tasks: canReadTasks ? (tasks?.list() ?? []) : [],
        bots: available('bot') ? botService.list() : [],
        sessions: (available('bot') ? sessionService.listSessions() : []).flatMap((s) => {
          const botId = s.botId || s.createdByBotId
          if (!botId || s.management === 'archived' || s.agentMode !== 'structured') return []
          return [
            {
              sessionId: s.sessionId,
              botId,
              title: s.title,
              status: s.status,
              worker: !!s.createdByBotId || !!s.delegatedFrom,
              workspaceId: shared.has(s.workspaceId) ? s.workspaceId : undefined,
              writable: !s.createdByBotId && !s.delegatedFrom && !!s.capabilities?.includes('send')
            }
          ]
        })
      })
    }
    if (input.op === 'taskSync') {
      if (!tasks || !available('task')) throw Error('Task management is disabled')
      const callerId = caller?.nodeId
      if (!callerId) throw Error('缺少账本同步来源节点身份')
      const release = admit?.('task.change', {})
      try {
        let clockDriftMs: number | undefined
        if (input.mutations?.length) {
          const applied = tasks.applySyncBatch(
            callerId,
            caller?.name || callerId.slice(0, 8),
            input.mutations
          )
          clockDriftMs = applied.clockDriftMs
          if (clockDriftMs) onTaskClockDrift?.(callerId, clockDriftMs)
          if (applied.applied) onTaskSynced?.(callerId)
        }
        const delta = tasks.exportSyncDelta(input.versionVector, 500)
        return TaskSyncDeltaSchema.parse({
          versionVector: delta.versionVector,
          mutations: delta.mutations,
          ...(delta.hasMore ? { hasMore: true } : {}),
          ...(clockDriftMs ? { clockDriftMs } : {})
        })
      } finally {
        release?.()
      }
    }
    if (input.op === 'task') {
      if (!tasks) throw Error('Task management is disabled')
      const command = input.command
      if (command.action === 'create' ? command.id !== undefined : !command.id) throw Error('任务编号无效')
      const release = admit?.('task.change', command)
      try {
        tasks.command(command, { kind: 'user' })
      } finally {
        release?.()
      }
      return true
    }
    if (!available('bot')) throw Error('Orchestration unavailable')
    if (input.op === 'delegate') {
      const callerHostId = caller?.nodeId
      if (!callerHostId) throw Error('缺少委派来源主机身份')
      if (input.action === 'start') {
        if (!input.botId || !input.prompt || !input.origin) throw Error('缺少委派目标 Bot 或任务指令')
        const targetBot =
          botService.get(input.botId) ??
          botService.list().find((b) => b.name === input.botId)
        if (!targetBot) throw Error('目标主机未找到指定 Bot: ' + input.botId)
        const delegatedFrom: SessionDelegationOrigin = {
          hostId: callerHostId,
          ...(caller?.name || input.origin.hostName ? { hostName: caller?.name || input.origin.hostName } : {}),
          botId: input.origin.botId,
          ...(input.origin.botName ? { botName: input.origin.botName } : {}),
          sessionId: input.origin.sessionId
        }
        const config = resolveBotDelegation(defaults?.list() ?? [], targetBot)
        const taskLaunch = input.origin.botId === 'harbor-task'
        if (input.nativeLaunchMode || (taskLaunch && input.safetyMode)) {
          throw Error('跨主机委派继承目标 Bot 权限，请清除旧任务的权限覆盖后重试')
        }
        if (input.automated && !taskLaunch) throw Error('自动化标记仅适用于任务派发')
        const effectiveSafetyMode = config.explicitTier ? config.tier : undefined
        const effectiveNativeMode = config.nativeLaunchMode
        const reserved = input.reservedSessionId
        if (reserved) {
          if (starting.has(reserved)) {
            markAttempted()
            throw Error('委派正在启动')
          }
          const prior = sessionService.getSession(reserved)
          if (prior) {
            markAttempted()
            if (
              prior.botId !== targetBot.botId ||
              prior.delegatedFrom?.hostId !== callerHostId ||
              prior.delegatedFrom.sessionId !== input.origin.sessionId
            )
              throw Error('委派会话编号已占用')
            return statusOf(prior, reserved, 0, 'reservation')
          }
        }
        const release = admit?.('agent.create', { botId: targetBot.botId })
        if (reserved) starting.add(reserved)
        try {
          markAttempted()
          const created = await agentSupervisor.createStructuredAgent({
            reservedSessionId: reserved,
            workspaceId: '__harbor_bots__',
            cwd: targetBot.homePath,
            kind: config.kind,
            title: input.title,
            model: config.model,
            effort: config.effort,
            speed: config.speed,
            initialPrompt: input.prompt,
            botId: targetBot.botId,
            createdByBotId: null,
            ...(input.automated ? { automated: true } : {}),
            createdBySessionId: null,
            ...(effectiveNativeMode
              ? { nativeLaunchMode: effectiveNativeMode }
              : { defaultSafetyMode: effectiveSafetyMode }),
            delegatedFrom
          })
          if (!created.ok) {
            // Creation can also fail after publishing a session or sending the first turn.
            if (
              reserved &&
              ['INVALID_ARGUMENT', 'NOT_FOUND', 'CONFLICT', 'UNAVAILABLE'].includes(created.error.code) &&
              !sessionService.getSession(reserved)
            ) {
              throw new DelegateStartRejected(created.error.message)
            }
            throw Error(created.error.message)
          }
          return NodeDelegateResult.parse({
            sessionId: created.value.sessionId,
            botId: targetBot.botId,
            title: created.value.title,
            beforeSeq: 0,
            sessionState: 'present',
            status: 'running'
          })
        } finally {
          if (reserved) starting.delete(reserved)
          release?.()
        }
      }
      if (!input.sessionId) throw Error('缺少目标会话 ID')
      const delegated = sessionService.getSession(input.sessionId)
      if (input.action === 'status') {
        const afterSeq = input.afterSeq ?? 0
        if (delegated?.delegatedFrom?.hostId && delegated.delegatedFrom.hostId !== callerHostId) {
          throw Error('无权读取该委派会话')
        }
        if (
          delegated &&
          input.origin?.botId === 'harbor-task' &&
          (delegated.delegatedFrom?.hostId !== callerHostId ||
            delegated.delegatedFrom.sessionId !== input.origin.sessionId ||
            (input.botId && delegated.botId !== input.botId))
        ) {
          throw Error('无权读取该委派会话')
        }
        const mode =
          input.origin?.botId === 'harbor-task'
            ? 'reservation'
            : input.origin && input.afterSeq === undefined
              ? 'followUp'
              : 'status'
        return statusOf(delegated, input.sessionId, afterSeq, mode)
      }
      if (
        !delegated ||
        delegated.management !== 'active' ||
        !delegated.botId ||
        delegated.delegatedFrom?.hostId !== callerHostId ||
        delegated.delegatedFrom?.sessionId !== input.origin?.sessionId
      ) {
        throw Error('仅原发起会话可继续委派或停止该子 Bot 会话')
      }
      if (input.action === 'stop') {
        if (starting.has(input.sessionId)) throw Error('正在启动，停止待确认')
        workers?.interruptByParent(delegated.sessionId)
        const beforeSeq = agentSupervisor.lastAgentSeq(delegated.sessionId)
        const interrupted = await agentSupervisor.sendTurn(delegated.sessionId, '', { interrupt: true })
        if (!interrupted.ok) {
          const stopped = await sessionService.stopSession(delegated.sessionId)
          if (!stopped.ok) throw Error(stopped.error.message)
        }
        return NodeDelegateResult.parse({
          sessionId: delegated.sessionId,
          botId: delegated.botId,
          title: delegated.title,
          beforeSeq,
          status: 'interrupted'
        })
      }
      if (!input.prompt) throw Error('缺少追加指令内容')
      const beforeSeq = agentSupervisor.lastAgentSeq(delegated.sessionId)
      const release = admit?.('agent.sendTurn', { sessionId: delegated.sessionId })
      try {
        const sent = await agentSupervisor.sendTurn(delegated.sessionId, input.prompt, {
          workerContext: workers?.context(delegated.sessionId, true)
        })
        if (!sent.ok) throw Error(sent.error.message)
      } finally {
        release?.()
      }
      return NodeDelegateResult.parse({
        sessionId: delegated.sessionId,
        botId: delegated.botId,
        title: delegated.title,
        beforeSeq,
        status: 'running'
      })
    }
    const session = sessionService.getSession(input.sessionId)
    if (
      !session ||
      session.management === 'archived' ||
      session.agentMode !== 'structured' ||
      (!session.botId && !session.createdByBotId)
    )
      throw Error('会话不可用')
    if (input.op === 'progress') {
      const summary = agentSupervisor.readLatestSummary(session.sessionId)
      if (!summary.ok) throw Error('进度不可用')
      const { userPrompt, assistantReply, toolCount, status } = summary.value
      return { prompt: userPrompt ?? '', reply: assistantReply, tools: toolCount, status }
    }
    if (!session.botId || session.createdByBotId || session.delegatedFrom || !session.capabilities?.includes('send'))
      throw Error('无法发送')
    const release = admit?.('agent.sendTurn', { sessionId: input.sessionId })
    try {
      const sent = await agentSupervisor.sendTurn(session.sessionId, input.text, {
        workerContext: workers?.context(session.sessionId, true)
      })
      if (!sent.ok) throw Error(sent.error.message)
    } finally {
      release?.()
    }
    return true
  }
  return async (input: NodeOperation, caller?: NodeResourceCaller) => {
    let attempted = false
    try {
      return await execute(input, caller, () => {
        attempted = true
      })
    } catch (error) {
      if (input.op === 'delegate' && input.action === 'start' && !attempted && error instanceof Error) {
        throw new DelegateStartRejected(error.message)
      }
      throw error
    }
  }
}
