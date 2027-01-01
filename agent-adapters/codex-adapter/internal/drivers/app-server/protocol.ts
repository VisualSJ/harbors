import { collaborationUpdates, activityUpdate, activityEvents, trackChild } from './subagents.js'
import type { AgentEvent, PermissionTier, RequestId, TurnId } from '@harbor/contracts'
import {
  asNumber,
  asRecord,
  asString,
  formatUserQuestionsMarkdown,
  parseCodexUserInputQuestions,
  summarizeOutput,
  summarizeUserQuestionsReason,
  type NormalizedUserQuestionItem
} from '../../../../event-normalizer/index.js'
import { parseCodexRateLimitsResult } from '../../quota.js'

export type JsonRpcId = string | number

export type CodexThreadSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type CodexApprovalPolicy = 'untrusted' | 'on-request' | 'never'
export type CodexTurnSandboxPolicy =
  | { readonly type: 'readOnly' }
  | { readonly type: 'workspaceWrite'; readonly networkAccess?: boolean }
  | { readonly type: 'dangerFullAccess' }

export function encodeAppServerRequest(
  id: JsonRpcId,
  method: string,
  params?: Record<string, unknown>
): string {
  return `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`
}

export function encodeAppServerNotification(
  method: string,
  params?: Record<string, unknown>
): string {
  return `${JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })}\n`
}

export function encodeAppServerResponse(id: JsonRpcId, result: unknown): string {
  return `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`
}

export function encodeAppServerError(id: JsonRpcId, code: number, message: string): string {
  return `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`
}

export function mapCodexThreadSafetyPolicy(
  mode: PermissionTier | undefined,
  replyOnly = false
): {
  readonly sandbox?: CodexThreadSandboxMode
  readonly approvalPolicy?: CodexApprovalPolicy
} {
  if (replyOnly) {
    return { sandbox: 'read-only', approvalPolicy: 'never' }
  }
  switch (mode) {
    case 'plan':
      return { sandbox: 'read-only', approvalPolicy: 'on-request' }
    case 'default':
      return { approvalPolicy: 'on-request' }
    case 'accept-edits':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request' }
    case 'auto':
      return { sandbox: 'workspace-write', approvalPolicy: 'never' }
    case 'bypass':
      return { sandbox: 'danger-full-access', approvalPolicy: 'never' }
    case undefined:
      return {}
  }
}

export function mapCodexTurnSafetyPolicy(
  mode: PermissionTier | undefined,
  options?: { readonly readOnly?: boolean; readonly replyOnly?: boolean; readonly networkAccess?: boolean }
): {
  readonly sandboxPolicy?: CodexTurnSandboxPolicy
  readonly approvalPolicy?: CodexApprovalPolicy
} {
  if (options?.replyOnly || options?.readOnly) {
    return {
      sandboxPolicy: { type: 'readOnly' },
      approvalPolicy: 'never'
    }
  }
  switch (mode) {
    case 'plan':
      return {
        sandboxPolicy: { type: 'readOnly' },
        approvalPolicy: 'on-request'
      }
    case 'default':
      return {
        approvalPolicy: 'on-request'
      }
    case 'accept-edits':
      return {
        sandboxPolicy: { type: 'workspaceWrite', ...(options?.networkAccess !== undefined ? { networkAccess: options.networkAccess } : {}) },
        approvalPolicy: 'on-request'
      }
    case 'auto':
      return {
        sandboxPolicy: { type: 'workspaceWrite', ...(options?.networkAccess !== undefined ? { networkAccess: options.networkAccess } : {}) },
        approvalPolicy: 'never'
      }
    case 'bypass':
      return {
        sandboxPolicy: { type: 'dangerFullAccess' },
        approvalPolicy: 'never'
      }
    case undefined:
      return {}
  }
}

export type CodexApprovalMethod =
  | 'item/commandExecution/requestApproval'
  | 'item/fileChange/requestApproval'
  | 'item/permissions/requestApproval'
  | 'execCommandApproval'
  | 'applyPatchApproval'

export interface PendingCodexApproval {
  readonly rpcId: JsonRpcId
  readonly method: CodexApprovalMethod
  readonly turnId: TurnId
  readonly requestedPermissions?: Record<string, unknown>
}

export interface PendingCodexQuestion {
  readonly rpcId: JsonRpcId
  readonly turnId: TurnId
  readonly questions: readonly NormalizedUserQuestionItem[]
}

export interface CodexTurnUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
}

export interface CodexAppServerProtocolState {
  turnId: TurnId
  turnClosed: boolean
  activeCodexTurnId: string | null
  threadId: string | null
  messageCounter: number
  lastTurnUsage: CodexTurnUsage | undefined
  lastTurnError: string | undefined
  pendingQuestion: PendingCodexQuestion | null
  readonly turnIdByCodexTurnId: Map<string, TurnId>
  readonly asyncQuestions: Map<string, number>
  readonly streamedTextItemIds: Set<string>
  readonly streamedThoughtItemIds: Set<string>
  readonly childThreads: Set<string>
  readonly startedToolIds: Set<string>
  readonly toolStartTimes: Map<string, number>
  readonly pendingApprovals: Map<RequestId, PendingCodexApproval>
}

export function createCodexAppServerProtocolState(
  initialTurnId: TurnId = 'codex-turn-1',
  threadId: string | null = null
): CodexAppServerProtocolState {
  return {
    turnId: initialTurnId,
    turnClosed: false,
    activeCodexTurnId: null,
    threadId,
    messageCounter: 0,
    lastTurnUsage: undefined,
    lastTurnError: undefined,
    pendingQuestion: null,
    turnIdByCodexTurnId: new Map(),
    asyncQuestions: new Map(),
    streamedTextItemIds: new Set(),
    streamedThoughtItemIds: new Set(),
    childThreads: new Set(),
    startedToolIds: new Set(),
    toolStartTimes: new Map(),
    pendingApprovals: new Map()
  }
}

export function resetCodexTurnStreamState(
  state: CodexAppServerProtocolState,
  nextTurnId: TurnId
): void {
  state.turnId = nextTurnId
  state.turnClosed = false
  state.activeCodexTurnId = null
  state.lastTurnUsage = undefined
  state.lastTurnError = undefined
  state.childThreads.clear()
  state.asyncQuestions.clear()
  state.streamedTextItemIds.clear()
  state.streamedThoughtItemIds.clear()
}

export function buildCodexApprovalResponsePayload(
  pending: PendingCodexApproval,
  decision: 'allow' | 'deny'
): Record<string, unknown> {
  switch (pending.method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: decision === 'allow' ? 'accept' : 'decline' }
    case 'item/permissions/requestApproval':
      return {
        permissions: decision === 'allow' ? (pending.requestedPermissions ?? {}) : {},
        scope: 'turn'
      }
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: decision === 'allow' ? 'approved' : 'denied' }
  }
}

function resolveHarborTurnId(
  state: CodexAppServerProtocolState,
  rawCodexTurnId: string | undefined
): TurnId {
  if (!rawCodexTurnId) return state.turnId
  return state.turnIdByCodexTurnId.get(rawCodexTurnId) ?? state.turnId
}

function nextMessageId(state: CodexAppServerProtocolState, explicit?: string): string {
  if (explicit && explicit.length > 0) return explicit
  state.messageCounter += 1
  return `codex-msg-${state.messageCounter}`
}

function isToolItemType(itemType: string): boolean {
  return (
    itemType === 'commandExecution' ||
    itemType === 'command_execution' ||
    itemType === 'fileChange' ||
    itemType === 'file_change' ||
    itemType === 'mcpToolCall' ||
    itemType === 'mcp_tool_call' ||
    itemType === 'dynamicToolCall' ||
    itemType === 'collabAgentToolCall' ||
    itemType === 'webSearch' ||
    itemType === 'imageView' ||
    itemType === 'imageGeneration'
  )
}

function resolveToolNameAndInput(
  itemType: string,
  item: Record<string, unknown>
): { readonly toolName: string; readonly toolKind?: string; readonly input: unknown } {
  switch (itemType) {
    case 'commandExecution':
    case 'command_execution':
      return {
        toolName: 'shell',
        toolKind: 'execute',
        input: {
          command: item.command ?? '',
          ...(asString(item.cwd) ? { cwd: asString(item.cwd) } : {})
        }
      }
    case 'fileChange':
    case 'file_change':
      return {
        toolName: 'file_change',
        toolKind: 'edit',
        input: item.changes ?? {}
      }
    case 'mcpToolCall':
    case 'mcp_tool_call': {
      const server = asString(item.server)
      const tool = asString(item.tool) ?? 'mcp_tool'
      return {
        toolName: server ? `${server}/${tool}` : tool,
        toolKind: 'mcp',
        input: item.arguments ?? {}
      }
    }
    case 'dynamicToolCall':
      return {
        toolName: asString(item.tool) ?? 'dynamic_tool',
        input: item.arguments ?? {}
      }
    case 'collabAgentToolCall':
      return {
        toolName: asString(item.tool) ?? 'subagent',
        input: {
          ...(asString(item.prompt) ? { prompt: asString(item.prompt) } : {}),
          ...(asString(item.model) ? { model: asString(item.model) } : {})
        }
      }
    case 'webSearch':
      return {
        toolName: 'web_search',
        input: { query: item.query ?? '' }
      }
    case 'imageView':
      return {
        toolName: 'image_view',
        input: { path: item.path ?? '' }
      }
    case 'imageGeneration':
      return {
        toolName: 'image_generation',
        input: { prompt: item.revisedPrompt ?? '' }
      }
    default:
      return {
        toolName: asString(item.tool) ?? asString(item.name) ?? itemType,
        input: item.arguments ?? item.input ?? {}
      }
  }
}

function extractReasoningText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text.length > 0) return item.text
  const parts: string[] = []
  for (const field of [item.summary, item.content]) {
    if (typeof field === 'string' && field.length > 0) {
      parts.push(field)
    } else if (Array.isArray(field)) {
      for (const elem of field) {
        if (typeof elem === 'string' && elem.length > 0) {
          parts.push(elem)
        } else {
          const rec = asRecord(elem)
          const t = asString(rec?.text)
          if (t) parts.push(t)
        }
      }
    }
  }
  return parts.join('\n')
}

export function isApprovalMethod(method: string | undefined): method is CodexApprovalMethod {
  return (
    method === 'item/commandExecution/requestApproval' ||
    method === 'item/fileChange/requestApproval' ||
    method === 'item/permissions/requestApproval' ||
    method === 'execCommandApproval' ||
    method === 'applyPatchApproval'
  )
}

export function parseCodexAppServerMessage(
  raw: unknown,
  state: CodexAppServerProtocolState
): readonly AgentEvent[] {
  const msg = asRecord(raw)
  if (!msg) return []

  const method = asString(msg.method)
  const rpcId = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : undefined
  const params = asRecord(msg.params) ?? {}

  if (!method) return []

  // 1. Server-to-client interactive permission approval requests
  if (isApprovalMethod(method)) {
    const turnId = resolveHarborTurnId(state, asString(params.turnId))
    const baseItemId =
      asString(params.itemId) ??
      asString(params.callId) ??
      asString(params.approvalId) ??
      (rpcId !== undefined ? `codex-perm-${rpcId}` : `codex-perm-${Date.now()}`)
    const requestId = state.pendingApprovals.has(baseItemId)
      ? `${baseItemId}-${rpcId ?? Date.now()}`
      : baseItemId

    if (rpcId !== undefined) {
      state.pendingApprovals.set(requestId, {
        rpcId,
        method,
        turnId,
        ...(method === 'item/permissions/requestApproval'
          ? { requestedPermissions: asRecord(params.permissions) ?? {} }
          : {})
      })
    }

    let action = 'permission'
    let title = 'Codex permission request'
    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      action = 'command'
      const cmd =
        asString(params.command) ??
        (Array.isArray(params.command) ? params.command.join(' ') : undefined)
      title = asString(params.reason)?.trim() || (cmd ? `Approve command: ${cmd}` : 'Approve command execution')
    } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      action = 'file_change'
      title = asString(params.reason)?.trim() || 'Approve file changes'
    } else if (method === 'item/permissions/requestApproval') {
      action = 'permissions'
      title = asString(params.reason)?.trim() || 'Approve additional permissions'
    }

    return [
      { type: 'session.status', status: 'waiting_approval', reason: title },
      {
        type: 'approval.requested',
        requestId,
        turnId,
        action,
        title,
        detail: params
      }
    ]
  }

  // 2. Server-to-client native structured user question (`item/tool/requestUserInput`)
  if (method === 'item/tool/requestUserInput') {
    const turnId = resolveHarborTurnId(state, asString(params.turnId))
    const questions = parseCodexUserInputQuestions(params)
    const reason = summarizeUserQuestionsReason(questions, 'Codex is waiting for user input')
    if (rpcId !== undefined) {
      state.pendingQuestion = {
        rpcId,
        turnId,
        questions
      }
    }
    const markdown = formatUserQuestionsMarkdown(questions)
    const events: AgentEvent[] = []
    if (markdown) {
      events.push({
        type: 'message.delta',
        turnId,
        messageId: nextMessageId(state, asString(params.itemId) ? `${asString(params.itemId)}:question` : undefined),
        role: 'assistant',
        delta: markdown,
        ...(rpcId !== undefined ? {
          card: { requestId: String(rpcId), delivery: 'sync' as const, questions }
        } : {})
      })
    }
    events.push({
      type: 'session.status',
      status: 'waiting_input',
      reason
    })
    return events
  }

  // A child thread must not rebind the session or mutate its turn state.
  const threadId = asString(params.threadId) ??
    (method === 'thread/started' ? asString(asRecord(params.thread)?.id) : undefined)
  if (threadId && state.threadId && threadId !== state.threadId) {
    // Only project explicit active flags for children identified by this parent turn.
    if (method === 'thread/status/changed' && !state.turnClosed && state.childThreads.has(threadId)) {
      const status = asRecord(params.status)
      const flags = status?.activeFlags
      if (status?.type === 'active' && Array.isArray(flags)) {
        return activityEvents(state.turnId, `flags-${++state.messageCounter}`, {
          id: threadId,
          status: flags.includes('waitingOnUserInput') ? 'waiting_input'
            : flags.includes('waitingOnApproval') ? 'waiting_approval' : 'running'
        })
      }
    }
    return []
  }

  if (method === 'thread/tokenUsage/updated' || method === 'error') {
    const id = asString(params.turnId)
    if (state.turnClosed || (id && id !== state.activeCodexTurnId)) return []
  }

  // 3. Notifications
  switch (method) {
    case 'thread/started': {
      const threadRec = asRecord(params.thread)
      const tid = asString(threadRec?.id) ?? asString(params.threadId)
      if (!tid) return []
      state.threadId = tid
      return [
        {
          type: 'agent.session_bound',
          externalSessionId: tid,
          resumable: true
        }
      ]
    }

    case 'thread/name/updated': {
      const tid = asString(params.threadId) ?? state.threadId
      const title = (asString(params.threadName) ?? asString(params.name))?.trim()
      if (!tid || !title) return []
      return [
        {
          type: 'agent.session_bound',
          externalSessionId: tid,
          resumable: true,
          title
        }
      ]
    }

    case 'turn/started': {
      const turnRec = asRecord(params.turn)
      const codexTurnId = asString(turnRec?.id) ?? asString(params.turnId)
      if (codexTurnId) {
        if (state.turnClosed || (state.activeCodexTurnId && state.activeCodexTurnId !== codexTurnId) ||
            resolveHarborTurnId(state, codexTurnId) !== state.turnId) return []
        state.activeCodexTurnId = codexTurnId
        if (!state.turnIdByCodexTurnId.has(codexTurnId)) {
          state.turnIdByCodexTurnId.set(codexTurnId, state.turnId)
        }
      }
      return []
    }

    case 'item/agentMessage/delta':
    case 'item/plan/delta': {
      const delta = asString(params.delta)
      if (!delta) return []
      const turnId = resolveHarborTurnId(state, asString(params.turnId))
      const itemId = asString(params.itemId)
      if (itemId) state.streamedTextItemIds.add(itemId)
      return [
        {
          type: 'message.delta',
          turnId,
          messageId: nextMessageId(state, itemId),
          role: 'assistant',
          delta
        }
      ]
    }

    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta': {
      const delta = asString(params.delta)
      if (!delta) return []
      const turnId = resolveHarborTurnId(state, asString(params.turnId))
      const itemId = asString(params.itemId)
      if (itemId) state.streamedThoughtItemIds.add(itemId)
      const messageId = itemId ? `${itemId}:thought` : `${nextMessageId(state)}:thought`
      return [
        {
          type: 'message.delta',
          turnId,
          messageId,
          role: 'thinking',
          delta
        }
      ]
    }

    case 'item/started': {
      const item = asRecord(params.item)
      if (!item) return []
      const itemType = asString(item.type) ?? ''
      if (!isToolItemType(itemType)) return []
      const turnId = resolveHarborTurnId(state, asString(params.turnId))
      const toolCallId = asString(item.id) ?? `codex-tool-${Date.now()}`
      const { toolName, toolKind, input } = resolveToolNameAndInput(itemType, item)
      state.startedToolIds.add(toolCallId)
      state.toolStartTimes.set(
        toolCallId,
        asNumber(params.startedAtMs) ?? Date.now()
      )
      return [
        {
          type: 'tool.started',
          turnId,
          toolCallId,
          toolName,
          ...(toolKind ? { toolKind } : {}),
          input
        }
      ]
    }

    case 'item/completed': {
      const item = asRecord(params.item)
      if (!item) return []
      const itemType = asString(item.type) ?? ''
      const itemId = asString(item.id)
      const turnId = resolveHarborTurnId(state, asString(params.turnId))

      if (itemType === 'subAgentActivity') {
        const update = activityUpdate(item)
        if (!update || !itemId) return []
        if (turnId === state.turnId) trackChild(state.childThreads, update)
        return activityEvents(turnId, itemId, update)
      }

      if (itemType === 'agentMessage' || itemType === 'agent_message' || itemType === 'plan') {
        if (item.delivery === 'async' && itemId && turnId === state.turnId && !state.turnClosed &&
            (!params.turnId || params.turnId === state.activeCodexTurnId)) {
          const questions = parseCodexUserInputQuestions(item)
          if (questions.length) {
            if (state.asyncQuestions.has(itemId)) return []
            state.asyncQuestions.set(itemId, questions.length)
            return [{
              type: 'message.delta', turnId, messageId: itemId, role: 'assistant',
              delta: state.streamedTextItemIds.has(itemId) ? '' :
                asString(item.text) || formatUserQuestionsMarkdown(questions),
              card: { requestId: itemId, delivery: 'async', questions }
            }]
          }
        }
        if (itemId && state.streamedTextItemIds.has(itemId)) {
          return []
        }
        const text = asString(item.text) ?? ''
        if (!text) return []
        return [
          {
            type: 'message.delta',
            turnId,
            messageId: nextMessageId(state, itemId),
            role: 'assistant',
            delta: text
          }
        ]
      }

      if (itemType === 'reasoning') {
        if (itemId && state.streamedThoughtItemIds.has(itemId)) {
          return []
        }
        const text = extractReasoningText(item)
        if (!text) return []
        const messageId = itemId ? `${itemId}:thought` : `${nextMessageId(state)}:thought`
        return [
          {
            type: 'message.delta',
            turnId,
            messageId,
            role: 'thinking',
            delta: text
          }
        ]
      }

      if (isToolItemType(itemType)) {
        const toolCallId = itemId ?? `codex-tool-${Date.now()}`
        const events: AgentEvent[] = []
        if (!state.startedToolIds.has(toolCallId)) {
          const { toolName, toolKind, input } = resolveToolNameAndInput(itemType, item)
          state.startedToolIds.add(toolCallId)
          events.push({
            type: 'tool.started',
            turnId,
            toolCallId,
            toolName,
            ...(toolKind ? { toolKind } : {}),
            input
          })
        }

        const exitCode = asNumber(item.exitCode) ?? asNumber(item.exit_code)
        const status = asString(item.status)
        const isOk =
          status === 'failed' ||
          status === 'errored' ||
          status === 'declined' ||
          item.success === false
            ? false
            : exitCode !== undefined
              ? exitCode === 0
              : item.error === undefined || item.error === null

        const startedAt = state.toolStartTimes.get(toolCallId)
        state.toolStartTimes.delete(toolCallId)
        const explicitDuration = asNumber(item.durationMs)
        const completedAt = asNumber(params.completedAtMs) ?? Date.now()
        const durationMs =
          explicitDuration ??
          (startedAt !== undefined ? Math.max(0, completedAt - startedAt) : undefined)

        const rawOutput =
          item.aggregatedOutput ??
          item.aggregated_output ??
          item.output ??
          item.result ??
          item.contentItems ??
          item.changes ??
          item.savedPath ??
          item.failure ??
          item.error

        const subagents = itemType === 'collabAgentToolCall' ? collaborationUpdates(item) : []
        if (turnId === state.turnId) {
          for (const child of subagents) trackChild(state.childThreads, child)
        }
        events.push({
          type: 'tool.finished',
          ...(subagents.length ? { subagents } : {}),
          turnId,
          toolCallId,
          ok: isOk,
          outputSummary: summarizeOutput(rawOutput),
          ...(durationMs !== undefined ? { durationMs } : {})
        })
        return events
      }

      return []
    }

    case 'thread/tokenUsage/updated': {
      const tokenUsage = asRecord(params.tokenUsage)
      const last = asRecord(tokenUsage?.last) ?? asRecord(tokenUsage?.total)
      if (!last) return []
      const inputTokens = asNumber(last.inputTokens)
      const outputTokens = asNumber(last.outputTokens)
      const cachedInputTokens = asNumber(last.cachedInputTokens)
      if (inputTokens !== undefined && outputTokens !== undefined) {
        state.lastTurnUsage = {
          inputTokens,
          outputTokens,
          ...(cachedInputTokens !== undefined ? { cacheReadTokens: cachedInputTokens } : {})
        }
      }
      return []
    }

    case 'account/rateLimits/updated': {
      const rateLimits = asRecord(params.rateLimits)
      if (!rateLimits) return []
      const snapshot = parseCodexRateLimitsResult({ rateLimits })
      if (snapshot.status !== 'available') return []
      return [
        {
          type: 'quota.updated',
          mergeWindows: true,
          snapshot: {
            ...snapshot,
            source: 'passive'
          }
        }
      ]
    }

    case 'error': {
      const errRec = asRecord(params.error)
      const message = asString(errRec?.message) ?? asString(params.message)
      if (!message) return []
      if (params.willRetry === true) {
        const turnId = resolveHarborTurnId(state, asString(params.turnId))
        return [
          {
            type: 'message.delta',
            turnId,
            messageId: nextMessageId(state),
            role: 'system',
            delta: message
          }
        ]
      }
      state.lastTurnError = message
      return []
    }

    case 'turn/completed': {
      const turnRec = asRecord(params.turn)
      const codexTurnId = asString(turnRec?.id) ?? asString(params.turnId)
      // Never attribute an unknown completion to the current Harbor turn.
      if (state.turnClosed || !codexTurnId || codexTurnId !== state.activeCodexTurnId) return []
      const turnId = state.turnId
      state.turnClosed = true
      state.activeCodexTurnId = null
      const rawStatus = asString(turnRec?.status) ?? 'completed'
      const outcome: 'completed' | 'interrupted' | 'failed' =
        rawStatus === 'interrupted'
          ? 'interrupted'
          : rawStatus === 'failed'
            ? 'failed'
            : 'completed'
      const turnErrRec = asRecord(turnRec?.error)
      const errorMessage =
        outcome === 'failed'
          ? asString(turnErrRec?.message) ?? state.lastTurnError ?? 'Codex turn failed'
          : undefined
      const usage = state.lastTurnUsage
      state.lastTurnUsage = undefined
      state.lastTurnError = undefined

      return [
        {
          type: 'turn.finished',
          turnId,
          outcome,
          ...(errorMessage ? { errorMessage } : {}),
          ...(usage ? { usage } : {})
        },
        outcome === 'failed'
          ? {
              type: 'session.status',
              status: 'error',
              ...(errorMessage ? { reason: errorMessage } : {})
            }
          : { type: 'session.status', status: 'idle' }
      ]
    }

    default:
      return []
  }
}
