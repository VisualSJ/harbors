import { DelegateStartRejected } from '../../nodes/index.js'
import {
  arbitrateTaskSafetyMode,
  computeEffectiveCapabilities,
  NodeDelegateResult,
  NodeSnapshot,
  PEER_SOURCE_FORWARD_POLICY,
  PEER_TARGET_RESOURCE_POLICY_DIRECT,
  PEER_TARGET_RESOURCE_POLICY_VIA_PHONE,
  peerGrantToCapabilities,
  resolveBotDelegation,
  TaskSyncDeltaSchema,
  type DeviceCapability,
  type NodeOperation,
  type PeerEffectiveGrant,
  type SessionDelegationOrigin
} from '@harbor/contracts'
import type { RpcDispatcherDeps } from '../../rpc-dispatcher/index.js'

export interface NodeResourceCaller {
  readonly nodeId: string
  readonly name?: string
  readonly taskRead?: boolean
  readonly fullTrust?: boolean
  readonly peerGrant?: Partial<PeerEffectiveGrant> | null
  readonly delegatedCapabilities?: Partial<Record<DeviceCapability, boolean>> | null
  readonly sourceForwardPolicy?: Partial<Record<DeviceCapability, boolean>> | null
  readonly targetResourcePolicy?: Partial<Record<DeviceCapability, boolean>> | null
  readonly pairingVersion?: 2 | 3
  readonly viaPhone?: boolean
  readonly isLocalSelf?: boolean
}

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
    } else if (
      exec?.status === 'waiting_input' ||
      delegated.status === 'waiting_input'
    ) {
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

    // Four-layer intersection enforcement for inbound peer requests.
    let canReadTasksByAuthz = caller?.taskRead !== false
    let canExecuteTasks = false
    if (caller && !caller.isLocalSelf && caller.peerGrant !== undefined) {
      const peerGrant = caller.peerGrant
      const viaPhone = caller.viaPhone === true || (input.op !== 'taskSync' && input.viaPhone === true)
      if (!peerGrant || (peerGrant.grant !== 'read' && peerGrant.grant !== 'write')) {
        throw Error('未授权访问')
      }
      if (input.op === 'taskSync') {
        if (peerGrant.grant !== 'write' || peerGrant.syncTasks !== true) {
          throw Error('未开启任务账本共享')
        }
      } else {
        const delegatedCaps = input.delegatedCapabilities ?? caller.delegatedCapabilities
        if (!delegatedCaps) {
          // Strict conservative ceiling for missing delegatedCapabilities (v2 peers):
          // NEVER allow write, execute, task, or sync; allow only read-only workspace list/progress with tasks hidden.
          if (input.op !== 'list' && input.op !== 'progress') {
            throw Error('未授权：缺少 delegatedCapabilities，已拒绝写操作或特权请求')
          }
          if (peerGrant.workbench !== true) {
            throw Error('未授权访问')
          }
          canReadTasksByAuthz = false
        } else {
          const targetPeerCaps = peerGrantToCapabilities(peerGrant)
          const effectiveCaps = computeEffectiveCapabilities({
            deviceGrant: delegatedCaps,
            sourceForwardPolicy: caller.sourceForwardPolicy ?? PEER_SOURCE_FORWARD_POLICY,
            targetPeerGrant: targetPeerCaps,
            targetResourcePolicy:
              caller.targetResourcePolicy ??
              (viaPhone ? PEER_TARGET_RESOURCE_POLICY_VIA_PHONE : PEER_TARGET_RESOURCE_POLICY_DIRECT)
          })
          canExecuteTasks = effectiveCaps.taskExecute === true
          if (input.op === 'list' || input.op === 'progress') {
            if (!effectiveCaps.workspaceRead) throw Error('未授权访问工作区')
            canReadTasksByAuthz = canReadTasksByAuthz && effectiveCaps.taskRead === true
          } else if (input.op === 'send') {
            if (peerGrant.grant !== 'write' || !effectiveCaps.agentChat) {
              throw Error('未授权发送会话消息')
            }
          } else if (input.op === 'task') {
            if (peerGrant.grant !== 'write' || !effectiveCaps.taskWrite) {
              throw Error('未授权修改任务')
            }
          } else if (input.op === 'delegate') {
            const canDelegate =
              peerGrant.grant === 'write' &&
              (input.action === 'status'
                ? effectiveCaps.workspaceRead || effectiveCaps.taskExecute
                : effectiveCaps.taskExecute)
            if (!canDelegate) {
              throw Error('未授权跨机委派执行')
            }
          }
        }
      }
    }

    if (input.op === 'list') {
      const workspaces = workspaceService.list().filter(w => w.workspaceId !== '__harbor_bots__')
      const shared = new Set(workspaces.map(w => w.workspaceId))
      const canReadTasks = available('task') && canReadTasksByAuthz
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
        const actor = caller && !caller.isLocalSelf && !caller.fullTrust
          ? { kind: 'remote_device' as const, deviceId: `peer:${caller.nodeId}`, canExecute: canExecuteTasks }
          : { kind: 'local_admin' as const }
        tasks.command(command, actor)
      } finally { release?.() }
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
        // Ordinary Bot delegation uses the target Bot's own default. Explicit
        // task launch modes retain their existing task authorization checks.
        let effectiveSafetyMode = config.tier
        const effectiveNativeMode = input.nativeLaunchMode ?? (input.safetyMode ? undefined : config.nativeLaunchMode)
        if (input.nativeLaunchMode && (input.origin.botId !== 'harbor-task' || caller?.fullTrust !== true)) {
          throw Error('该目标不支持此原厂任务模式或尚未确认完整信任')
        }
        if (input.origin.botId === 'harbor-task' && caller?.fullTrust === true) {
          effectiveSafetyMode = input.safetyMode ?? config.tier
        } else if (input.origin.botId === 'harbor-task') {
          const arbitration = arbitrateTaskSafetyMode({
            requestedMode: input.safetyMode,
            targetCeilingMode: config.tier,
            isRemoteOrCrossHost: true
          })
          if (!arbitration.ok) throw Error(arbitration.reason)
          effectiveSafetyMode = arbitration.effectiveMode
        }
        const reserved = input.reservedSessionId
        if (reserved) {
          if (starting.has(reserved)) {
            markAttempted()
            throw Error('委派正在启动')
          }
          const prior = sessionService.getSession(reserved)
          if (prior) {
            markAttempted()
            if (prior.botId !== targetBot.botId || prior.delegatedFrom?.hostId !== callerHostId ||
                prior.delegatedFrom.sessionId !== input.origin.sessionId) throw Error('委派会话编号已占用')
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
            initialPrompt: input.prompt,
            botId: targetBot.botId,
            createdByBotId: null,
            createdBySessionId: null,
            ...(effectiveNativeMode ? { nativeLaunchMode: effectiveNativeMode } : { defaultSafetyMode: effectiveSafetyMode }),
            delegatedFrom
          })
          if (!created.ok) {
            // Creation can also fail after publishing a session or sending the first turn.
            if (reserved && ['INVALID_ARGUMENT', 'NOT_FOUND', 'CONFLICT', 'UNAVAILABLE'].includes(created.error.code) &&
                !sessionService.getSession(reserved)) {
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
        if (delegated && input.origin?.botId === 'harbor-task' &&
            (delegated.delegatedFrom?.hostId !== callerHostId ||
             delegated.delegatedFrom.sessionId !== input.origin.sessionId ||
             (input.botId && delegated.botId !== input.botId))) {
          throw Error('无权读取该委派会话')
        }
        const mode = input.origin?.botId === 'harbor-task' ? 'reservation'
          : input.origin && input.afterSeq === undefined ? 'followUp' : 'status'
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
  return async (input: NodeOperation, caller?: NodeResourceCaller) => {
    let attempted = false
    try {
      return await execute(input, caller, () => { attempted = true })
    } catch (error) {
      if (input.op === 'delegate' && input.action === 'start' && !attempted && error instanceof Error) {
        throw new DelegateStartRejected(error.message)
      }
      throw error
    }
  }
}
