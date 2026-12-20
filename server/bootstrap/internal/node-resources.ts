import {
  arbitrateTaskSafetyMode,
  NodeDelegateResult,
  NodeSnapshot,
  normalizePermissionTier,
  resolveDefaults,
  TaskSyncDeltaSchema,
  type NodeOperation,
  type PermissionTier,
  type SessionDelegationOrigin
} from '@harbor/contracts'
import type { RpcDispatcherDeps } from '../../rpc-dispatcher/index.js'

export function nodeResources({
  admit,
  available = () => true,
  defaults,
  tasks,
  onTaskClockDrift,
  onTaskSynced,
  workspaceService,
  botService,
  sessionService,
  agentSupervisor,
  workers
}: Required<Pick<RpcDispatcherDeps, 'workspaceService' | 'botService' | 'sessionService' | 'agentSupervisor'>> &
  Pick<RpcDispatcherDeps, 'tasks' | 'workers' | 'defaults'> & {
    admit?: RpcDispatcherDeps['admitBusiness']
    available?: (id: 'task' | 'bot') => boolean
    onTaskClockDrift?: (peerNodeId: string, driftMs?: number) => void
    onTaskSynced?: (peerNodeId: string) => void
  }) {
  const starting = new Set<string>()
  return async (
    input: NodeOperation,
    caller?: { readonly nodeId: string; readonly name?: string; readonly taskRead?: boolean }
  ) => {
    if (input.op === 'workbench') throw Error('需要独立授权')
    if (input.op === 'list') {
      const workspaces = workspaceService.list().filter(w => w.workspaceId !== '__harbor_bots__')
      const shared = new Set(workspaces.map(w => w.workspaceId))
      const canReadTasks = available('task') && caller?.taskRead !== false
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
      try { tasks.command(command) } finally { release?.() }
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
        const resolved = resolveDefaults(defaults?.list() ?? [], {
          botId: targetBot.botId,
          botAgent: targetBot.agentKind,
          botSafetyMode: targetBot.safetyMode
        })
        const effectiveKind = resolved.agent ?? targetBot.agentKind
        const targetOwnTier: PermissionTier =
          resolved.safetyMode ??
          normalizePermissionTier(targetBot.safetyMode, effectiveKind) ??
          'default'
        const arbitration = arbitrateTaskSafetyMode({
          requestedMode: input.safetyMode,
          targetCeilingMode: targetOwnTier,
          isRemoteOrCrossHost: true
        })
        if (!arbitration.ok) {
          throw Error(arbitration.reason)
        }
        const effectiveSafetyMode = arbitration.effectiveMode
        const reserved = input.reservedSessionId
        if (reserved) {
          if (starting.has(reserved)) throw Error('委派正在启动')
          const prior = sessionService.getSession(reserved)
          if (prior) {
            if (prior.botId !== targetBot.botId || prior.delegatedFrom?.hostId !== callerHostId ||
                prior.delegatedFrom.sessionId !== input.origin.sessionId) throw Error('委派会话编号已占用')
            return NodeDelegateResult.parse({
              sessionId: reserved, botId: prior.botId, title: prior.title, beforeSeq: 0, status: 'running'
            })
          }
        }
        const release = admit?.('agent.create', { botId: targetBot.botId })
        if (reserved) starting.add(reserved)
        try {
          const created = await agentSupervisor.createStructuredAgent({
            reservedSessionId: reserved,
            workspaceId: '__harbor_bots__',
            cwd: targetBot.homePath,
            kind: effectiveKind,
            title: input.title,
            model: resolved.model,
            effort: resolved.effort,
            initialPrompt: input.prompt,
            botId: targetBot.botId,
            createdByBotId: null,
            createdBySessionId: null,
            defaultSafetyMode: effectiveSafetyMode,
            delegatedFrom
          })
          if (!created.ok) throw Error(created.error.message)
          return NodeDelegateResult.parse({
            sessionId: created.value.sessionId,
            botId: targetBot.botId,
            title: created.value.title,
            beforeSeq: 0,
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
        if (!delegated || delegated.management === 'archived') {
          return NodeDelegateResult.parse({
            sessionId: input.sessionId,
            botId: delegated?.botId ?? 'unknown',
            title: delegated?.title ?? input.sessionId,
            beforeSeq: afterSeq,
            status: 'failed',
            errorMessage: '远端子 Bot 会话已结束或已归档'
          })
        }
        if (delegated.delegatedFrom?.hostId && delegated.delegatedFrom.hostId !== callerHostId) {
          throw Error('无权读取该委派会话')
        }
        const exec = workers
          ? workers.execution(delegated, (sid) => agentSupervisor.pendingApprovalCount(sid))
          : undefined
        const latestSummary = agentSupervisor.readLatestSummary(delegated.sessionId)
        let status: NodeDelegateResult['status'] = 'running'
        let errorMessage: string | undefined
        let endSeq: number | undefined
        let summary: NodeDelegateResult['summary']
        if (exec?.status === 'waiting_approval' || delegated.status === 'waiting_approval') {
          status = 'waiting_approval'
        } else if (
          exec?.status === 'waiting_input' ||
          delegated.status === 'waiting_input'
        ) {
          status = 'waiting_input'
        } else if (delegated.status === 'running' || exec?.pendingWork) {
          status = 'running'
        } else if (latestSummary.ok && latestSummary.value.lastSeq > afterSeq) {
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
          if (delegated.status === 'error' || latestSummary.value.errorMessage) {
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
          sessionId: delegated.sessionId,
          botId: delegated.botId ?? 'unknown',
          title: delegated.title,
          beforeSeq: afterSeq,
          ...(endSeq !== undefined ? { endSeq } : {}),
          status,
          ...(errorMessage ? { errorMessage } : {}),
          ...(summary ? { summary } : {})
        })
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
        const beforeSeq = agentSupervisor.lastAgentSeq(delegated.sessionId)
        const interrupted = await agentSupervisor.sendTurn(delegated.sessionId, '', { interrupt: true })
        if (!interrupted.ok) {
          await sessionService.stopSession(delegated.sessionId)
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
          workerContext: workers?.context(delegated.sessionId)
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
      const sent = await agentSupervisor.sendTurn(
        session.sessionId,
        input.text,
        {
          workerContext: workers?.context(session.sessionId)
        }
      )
      if (!sent.ok) throw Error(sent.error.message)
    } finally { release?.() }
    return true
  }
}
