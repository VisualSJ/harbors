import type {
  SubagentUpdate,
  ChatAttachmentMeta,
  SessionAttachmentCapabilities,
  AgentComposerCommand,
  AgentConfigOption,
  AgentEventEnvelope,
  AgentTurnRetryInfo,
  WorkerNotice,
  AgentKind,
  AgentMode,
  AgentStatus,
  RequestId,
  SessionId,
  TurnId,
  WorkspaceId
} from '@harbor/contracts'

export interface AgentMessageModel {
  readonly card?: import('@harbor/contracts').AgentQuestionCard
  readonly answered?: string
  readonly startSeq?: number
  readonly messageId: string
  readonly role: 'assistant' | 'thinking' | 'system'
  readonly text: string
  readonly startedAtMs?: number
  readonly updatedAtMs: number
}

export interface AgentToolCallModel {
  readonly startSeq?: number
  readonly toolKind?: string
  readonly toolCallId: string
  readonly toolName: string
  readonly input: unknown
  readonly status: 'running' | 'completed' | 'failed' | 'interrupted'
  readonly outputSummary?: string
  readonly durationMs?: number
  readonly startedAtMs: number
  readonly finishedAtMs?: number
}

export interface AgentApprovalModel {
  readonly requestId: RequestId
  readonly turnId?: TurnId
  readonly action: string
  readonly title: string
  readonly detail: unknown
  readonly status: 'pending' | 'allowed' | 'denied'
  readonly resolvedBy?: 'user' | 'policy' | 'timeout'
  readonly requestedAtMs: number
  readonly resolvedAtMs?: number
}

export interface AgentTurnUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
}

interface SubagentModel extends SubagentUpdate {
  readonly startedAtMs: number
  readonly finishedAtMs?: number
}

function mergeSubagents(
  previous: readonly SubagentModel[] = [],
  updates: readonly SubagentUpdate[],
  startedAtMs: number,
  now: number
): SubagentModel[] {
  const rows = new Map(previous.map(row => [row.id, row]))
  for (const update of updates) {
    const old = rows.get(update.id)
    const active = update.status === 'starting' || update.status === 'running' ||
      update.status === 'waiting_input' || update.status === 'waiting_approval'
    // A wait started before the final report can return a stale running snapshot.
    const stale = old?.finishedAtMs !== undefined && startedAtMs < old.finishedAtMs && active
    if (stale) continue
    const restarted = active && old?.finishedAtMs !== undefined
    const terminal = update.status === 'completed' || update.status === 'failed' || update.status === 'interrupted'
    // Generic activity completion and cleanup must not erase a more specific outcome.
    const preserve = old?.finishedAtMs !== undefined && !active && update.status !== 'failed'
    rows.set(update.id, {
      ...old,
      ...(restarted ? { message: undefined } : {}),
      ...update,
      ...(preserve ? { status: old.status, message: old.message ?? update.message } : {}),
      startedAtMs: restarted ? startedAtMs : old?.startedAtMs ?? startedAtMs,
      finishedAtMs: active ? undefined : old?.finishedAtMs ?? (terminal ? now : undefined)
    })
  }
  return [...rows.values()]
}

export interface AgentTurnModel {
  readonly subagents?: readonly SubagentModel[]
  readonly agentSwitch?: { readonly from: string; readonly to: string }
  readonly turnId: TurnId
  readonly clientMessageId?: string
  readonly attachments?: readonly ChatAttachmentMeta[]
  readonly userPrompt?: string
  readonly workerNotice?: WorkerNotice
  readonly messages: readonly AgentMessageModel[]
  // Only needed when a logical message resumes after another activity.
  readonly messageSegments?: readonly AgentMessageModel[]
  readonly tools: readonly AgentToolCallModel[]
  readonly status: 'running' | 'completed' | 'interrupted' | 'failed'
  readonly retry?: AgentTurnRetryInfo
  readonly interruptedByRestart?: boolean
  readonly errorMessage?: string
  readonly usage?: AgentTurnUsage
  readonly startedAtMs: number
  readonly finishedAtMs?: number
  readonly thinkingStartedAtMs?: number
  readonly thinkingDurationMs?: number
}

export interface AgentSessionModel {
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly attachmentCapabilities?: SessionAttachmentCapabilities
  readonly agentKind: AgentKind | null
  readonly mode: AgentMode
  readonly status: AgentStatus
  readonly statusReason?: string
  readonly externalSessionId: string | null
  readonly resumable: boolean
  readonly lastSeq: number
  readonly turns: readonly AgentTurnModel[]
  readonly approvals: readonly AgentApprovalModel[]
  readonly configOptions: readonly AgentConfigOption[]
  readonly availableCommands?: readonly AgentComposerCommand[]
  readonly suggestedPrompt?: string
}

export function createEmptyAgentSession(
  sessionId: SessionId,
  workspaceId: WorkspaceId,
  options?: {
    readonly attachmentCapabilities?: SessionAttachmentCapabilities
    readonly agentKind?: AgentKind | null
    readonly mode?: AgentMode
    readonly status?: AgentStatus
    readonly externalSessionId?: string | null
    readonly resumable?: boolean
  }
): AgentSessionModel {
  return {
    sessionId,
    workspaceId,
    attachmentCapabilities: options?.attachmentCapabilities,
    agentKind: options?.agentKind ?? null,
    mode: options?.mode ?? 'none',
    status: options?.status ?? 'idle',
    externalSessionId: options?.externalSessionId ?? null,
    resumable: options?.resumable ?? false,
    lastSeq: 0,
    turns: [],
    approvals: [],
    configOptions: []
  }
}

function finalizeThinking(turn: AgentTurnModel, timestampMs: number): AgentTurnModel {
  if (turn.thinkingStartedAtMs === undefined || turn.thinkingDurationMs !== undefined) {
    return turn
  }
  return {
    ...turn,
    thinkingDurationMs: Math.max(0, timestampMs - turn.thinkingStartedAtMs)
  }
}

function finalizeRunningTools(
  tools: readonly AgentToolCallModel[],
  timestampMs: number,
  status: 'failed' | 'interrupted' = 'interrupted'
): readonly AgentToolCallModel[] {
  let changed = false
  const next = tools.map((tool) => {
    if (tool.status !== 'running') return tool
    changed = true
    return {
      ...tool,
      status,
      finishedAtMs: tool.finishedAtMs ?? timestampMs
    }
  })
  return changed ? next : tools
}

function clearTurnRetry(turn: AgentTurnModel): AgentTurnModel {
  if (turn.retry === undefined) return turn
  const { retry: _cleared, ...rest } = turn
  return rest
}

function clearAllTurnRetries(turns: readonly AgentTurnModel[]): readonly AgentTurnModel[] {
  if (!turns.some((t) => t.retry !== undefined)) return turns
  return turns.map(clearTurnRetry)
}

function updateTurn(
  turns: readonly AgentTurnModel[],
  turnId: TurnId,
  timestampMs: number,
  updater: (turn: AgentTurnModel) => AgentTurnModel
): readonly AgentTurnModel[] {
  const index = turns.findIndex((t) => t.turnId === turnId)
  if (index === -1) {
    const created: AgentTurnModel = {
      turnId,
      messages: [],
      tools: [],
      status: 'running',
      startedAtMs: timestampMs
    }
    return [...turns, updater(created)]
  }
  return turns.map((turn, idx) => (idx === index ? updater(turn) : turn))
}

export function reduceAgentEvent(
  current: AgentSessionModel | undefined,
  envelope: AgentEventEnvelope
): AgentSessionModel {
  if (current && envelope.seq <= current.lastSeq) {
    return current
  }

  const base =
    current ?? createEmptyAgentSession(envelope.sessionId, envelope.workspaceId)
  const ev = envelope.event

  switch (ev.type) {
    case 'agent.detected':
      return {
        ...base,
        lastSeq: envelope.seq,
        attachmentCapabilities: ev.attachmentCapabilities ?? base.attachmentCapabilities,
        agentKind: ev.agentKind,
        mode: ev.mode
      }

    case 'agent.exited':
    case 'session.status': {
      if (ev.type === 'agent.exited' && !ev.confirmed) {
        return { ...base, lastSeq: envelope.seq, statusReason: 'Unverified disconnect' }
      }
      const status = ev.type === 'agent.exited' ? 'exited' : ev.status
      const statusReason = ev.type === 'agent.exited'
        ? `Exited${ev.exitCode !== null ? ` (code ${ev.exitCode})` : ''}`
        : ev.reason
      if (ev.type === 'session.status' && status === 'running' && ev.retry) {
        const retryInfo = ev.retry
        const turnsWithRetry = updateTurn(
          clearAllTurnRetries(base.turns),
          retryInfo.turnId,
          envelope.timestampMs,
          (turn) => ({
            ...turn,
            status: 'running',
            retry: retryInfo
          })
        )
        return {
          ...base,
          lastSeq: envelope.seq,
          status,
          statusReason,
          turns: turnsWithRetry
        }
      }
      const clearedTurns = clearAllTurnRetries(base.turns)
      const next = { ...base, lastSeq: envelope.seq, status, statusReason, turns: clearedTurns }
      if (status !== 'exited' && status !== 'dormant') return next

      const interruptedByRestart = Boolean(statusReason?.includes('Daemon restarted'))
      const nextTurns = clearedTurns.map((turn) =>
        turn.status === 'running'
          ? {
              ...finalizeThinking(turn, envelope.timestampMs),
              tools: finalizeRunningTools(turn.tools, envelope.timestampMs),
              status: 'interrupted' as const,
              ...(interruptedByRestart ? { interruptedByRestart: true } : {}),
              finishedAtMs: envelope.timestampMs
            }
          : turn
      )
      const nextApprovals = base.approvals.map((a) =>
        a.status === 'pending'
          ? {
              ...a,
              status: 'denied' as const,
              resolvedBy: 'timeout' as const,
              resolvedAtMs: envelope.timestampMs
            }
          : a
      )
      if (ev.type === 'session.status' && ev.agentSwitch) {
        const marker: AgentTurnModel = {
          turnId: 'harbors-switch/' + envelope.seq, agentSwitch: ev.agentSwitch,
          startedAtMs: envelope.timestampMs, finishedAtMs: envelope.timestampMs,
          messages: [], tools: [], status: 'completed'
        }
        return { ...next, agentKind: ev.agentSwitch.to, availableCommands: [], configOptions: [],
          suggestedPrompt: undefined, turns: [...nextTurns, marker], approvals: nextApprovals }
      }
      return { ...next, turns: nextTurns, approvals: nextApprovals }
    }

    case 'turn.started':
      return {
        ...base,
        lastSeq: envelope.seq,
        status: 'running',
        ...(base.statusReason !== undefined ? { statusReason: undefined } : {}),
        ...(base.suggestedPrompt !== undefined ? { suggestedPrompt: undefined } : {}),
        turns: updateTurn(clearAllTurnRetries(base.turns), ev.turnId, envelope.timestampMs, (turn) => ({
          ...clearTurnRetry(turn),
          ...(ev.clientMessageId ?? turn.clientMessageId
            ? { clientMessageId: ev.clientMessageId ?? turn.clientMessageId }
            : {}),
          attachments: ev.attachments ?? turn.attachments,
          userPrompt: ev.userPrompt ?? turn.userPrompt,
          workerNotice: ev.workerNotice ?? turn.workerNotice,
          status: 'running'
        }))
      }

    case 'message.delta': {
      const nextTurns = updateTurn(base.turns, ev.turnId, envelope.timestampMs, (rawTurn) => {
        let turn = clearTurnRetry(rawTurn)
        // CLI startup diagnostics can arrive before any user turn. They do
        // not indicate that an idle agent started a task.
        if (ev.role === 'system' && base.status === 'idle' &&
            !base.turns.some(t => t.turnId === ev.turnId)) {
          turn = { ...turn, status: 'completed', finishedAtMs: envelope.timestampMs }
        }
        const prepared =
          ev.role === 'thinking'
            ? {
                ...turn,
                thinkingStartedAtMs: turn.thinkingStartedAtMs ?? envelope.timestampMs
              }
            : finalizeThinking(turn, envelope.timestampMs)

        // A completion can enrich an already streamed message, even after tool output.
        if (!ev.delta && (ev.card || ev.answered)) {
          const enrich = (items: readonly AgentMessageModel[]) => items.map(msg =>
            msg.messageId === ev.messageId && msg.role === ev.role
              ? { ...msg, ...(ev.card ? { card: ev.card } : {}), ...(ev.answered ? { answered: ev.answered } : {}) }
              : msg)
          return { ...prepared, messages: enrich(prepared.messages),
            ...(prepared.messageSegments ? { messageSegments: enrich(prepared.messageSegments) } : {}) }
        }
        const part: AgentMessageModel = {
          ...(ev.card ? { card: ev.card } : {}),
          startSeq: envelope.seq,
          messageId: ev.messageId,
          role: ev.role,
          text: ev.delta,
          startedAtMs: envelope.timestampMs,
          updatedAtMs: envelope.timestampMs
        }
        const matches = (m: AgentMessageModel) => m.messageId === ev.messageId && m.role === ev.role
        const append = (items: readonly AgentMessageModel[], index: number) =>
          index < 0 ? [...items, part] : items.map((msg, i) => i === index
            ? { ...msg, text: msg.text + ev.delta, updatedAtMs: envelope.timestampMs }
            : msg)

        // Keep the original message intact for copying, quoting and history paging.
        const msgIdx = prepared.messages.findIndex(matches)
        const messages = append(prepared.messages, msgIdx)
        const segments = prepared.messageSegments ?? prepared.messages
        const last = segments.at(-1)
        const continues = last && matches(last) &&
          (last.startSeq ?? 0) > (prepared.tools.at(-1)?.startSeq ?? -1)
        if (!prepared.messageSegments && (msgIdx < 0 || continues)) {
          return { ...prepared, messages }
        }
        return {
          ...prepared,
          messages,
          messageSegments: append(segments, continues ? segments.length - 1 : -1)
        }
      })

      return {
        ...base,
        lastSeq: envelope.seq,
        turns: nextTurns
      }
    }

    case 'tool.started': {
      const nextTurns = updateTurn(base.turns, ev.turnId, envelope.timestampMs, (rawTurn) => {
        const turn = clearTurnRetry(rawTurn)
        const prepared = finalizeThinking(turn, envelope.timestampMs)
        const toolIdx = prepared.tools.findIndex((t) => t.toolCallId === ev.toolCallId)
        const nextTool: AgentToolCallModel = {
          toolCallId: ev.toolCallId,
          startSeq: prepared.tools[toolIdx]?.startSeq ?? envelope.seq,
          toolKind: ev.toolKind,
          toolName: ev.toolName,
          input: ev.input,
          status: 'running',
          startedAtMs: prepared.tools[toolIdx]?.startedAtMs ?? envelope.timestampMs
        }
        if (toolIdx === -1) {
          return { ...prepared, tools: [...prepared.tools, nextTool] }
        }
        return {
          ...prepared,
          tools: prepared.tools.map((tool, idx) => (idx === toolIdx ? nextTool : tool))
        }
      })

      return {
        ...base,
        lastSeq: envelope.seq,
        turns: nextTurns
      }
    }

    case 'tool.finished': {
      const nextTurns = updateTurn(base.turns, ev.turnId, envelope.timestampMs, (rawTurn) => {
        const prepared = clearTurnRetry(rawTurn)
        const toolIdx = prepared.tools.findIndex((t) => t.toolCallId === ev.toolCallId)
        const tool = prepared.tools[toolIdx]
        const turn = ev.subagents?.length ? {
          ...prepared,
          subagents: mergeSubagents(prepared.subagents, ev.subagents,
            tool?.startedAtMs ?? envelope.timestampMs, envelope.timestampMs)
        } : prepared
        if (toolIdx === -1) {
          return {
            ...turn,
            tools: [
              ...turn.tools,
              {
                toolCallId: ev.toolCallId,
                startSeq: envelope.seq,
                toolName: 'unknown',
                input: null,
                status: ev.ok ? 'completed' : 'failed',
                outputSummary: ev.outputSummary,
                durationMs: ev.durationMs,
                startedAtMs: envelope.timestampMs,
                finishedAtMs: envelope.timestampMs
              }
            ]
          }
        }
        return {
          ...turn,
          tools: turn.tools.map((tool, idx) =>
            idx === toolIdx
              ? {
                  ...tool,
                  status: ev.ok ? 'completed' : 'failed',
                  outputSummary: ev.outputSummary,
                  durationMs: ev.durationMs,
                  finishedAtMs: envelope.timestampMs
                }
              : tool
          )
        }
      })

      return {
        ...base,
        lastSeq: envelope.seq,
        turns: nextTurns
      }
    }

    case 'approval.requested': {
      const existingIdx = base.approvals.findIndex((a) => a.requestId === ev.requestId)
      const nextApproval: AgentApprovalModel = {
        requestId: ev.requestId,
        turnId: ev.turnId,
        action: ev.action,
        title: ev.title,
        detail: ev.detail,
        status: 'pending',
        requestedAtMs: envelope.timestampMs
      }
      const nextApprovals =
        existingIdx === -1
          ? [...base.approvals, nextApproval]
          : base.approvals.map((a, idx) => (idx === existingIdx ? nextApproval : a))

      return {
        ...base,
        lastSeq: envelope.seq,
        status: 'waiting_approval',
        approvals: nextApprovals
      }
    }

    case 'approval.resolved': {
      const nextApprovals = base.approvals.map((approval) =>
        approval.requestId === ev.requestId
          ? {
              ...approval,
              status: ev.decision === 'allow' ? ('allowed' as const) : ('denied' as const),
              resolvedBy: ev.resolvedBy,
              resolvedAtMs: envelope.timestampMs
            }
          : approval
      )

      const hasPendingApproval = nextApprovals.some((a) => a.status === 'pending')
      const hasRunningTurn = base.turns.some((t) => t.status === 'running')
      const nextStatus: AgentStatus = hasPendingApproval
        ? 'waiting_approval'
        : base.status === 'waiting_approval'
          ? hasRunningTurn
            ? 'running'
            : 'idle'
          : base.status

      return {
        ...base,
        lastSeq: envelope.seq,
        status: nextStatus,
        approvals: nextApprovals
      }
    }

    case 'turn.finished': {
      const nextTurns = updateTurn(base.turns, ev.turnId, envelope.timestampMs, (rawTurn) => {
        const turn = clearTurnRetry(rawTurn)
        return {
          ...finalizeThinking(turn, envelope.timestampMs),
          tools:
            ev.outcome === 'interrupted' || ev.outcome === 'failed'
              ? finalizeRunningTools(turn.tools, envelope.timestampMs, ev.outcome)
              : turn.tools,
          status: ev.outcome,
          errorMessage: ev.errorMessage,
          usage: ev.usage,
          finishedAtMs: envelope.timestampMs
        }
      })

      const hasPendingApproval = base.approvals.some((a) => a.status === 'pending')
      const nextStatus: AgentStatus = hasPendingApproval
        ? 'waiting_approval'
        : ev.outcome === 'failed'
          ? 'error'
          : 'idle'

      return {
        ...base,
        lastSeq: envelope.seq,
        status: nextStatus,
        ...(ev.outcome === 'failed'
          ? { statusReason: ev.errorMessage ?? base.statusReason }
          : base.statusReason !== undefined
            ? { statusReason: undefined }
            : {}),
        turns: nextTurns,
        ...(ev.suggestedPrompt !== undefined
          ? { suggestedPrompt: ev.suggestedPrompt }
          : base.suggestedPrompt !== undefined
            ? { suggestedPrompt: undefined }
            : {})
      }
    }

    case 'config.updated':
      return {
        ...base,
        lastSeq: envelope.seq,
        configOptions: ev.options
      }

    case 'commands.updated':
      return {
        ...base,
        lastSeq: envelope.seq,
        availableCommands: ev.commands
      }

    case 'agent.session_bound':
      return {
        ...base,
        lastSeq: envelope.seq,
        externalSessionId: ev.externalSessionId,
        resumable: ev.resumable
      }

    case 'quota.updated':
      return base

    default:
      // Defense in depth: never return undefined for unknown future event types.
      return current ?? base
  }
}
