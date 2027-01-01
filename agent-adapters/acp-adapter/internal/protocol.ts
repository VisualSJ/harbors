import type { AgentEvent, RequestId, TurnId } from '@harbor/contracts'
import {
  asRecord,
  asString,
  extractSuggestedPrompt,
  formatUserQuestionsMarkdown,
  normalizeAcpAvailableCommands,
  normalizeAcpConfigOptions,
  parseAcpElicitationQuestions,
  summarizeOutput,
  summarizeUserQuestionsReason,
  type NormalizedUserQuestionItem
} from '../../event-normalizer/index.js'

export type JsonRpcId = string | number

export interface PendingAcpQuestionRequest {
  readonly rpcId: JsonRpcId
  readonly turnId: TurnId
  readonly questions: readonly NormalizedUserQuestionItem[]
}

export interface AcpProtocolState {
  turnId: TurnId
  messageCounter: number
  pendingQuestion: PendingAcpQuestionRequest | null
  pendingChatQuestionTurnId: TurnId | null
  readonly pendingPromptTurns: Map<JsonRpcId, TurnId>
  readonly pendingPermissions: Map<RequestId, JsonRpcId>
  readonly toolStartTimes: Map<string, number>
}

export function createAcpProtocolState(initialTurnId: TurnId = 'acp-turn-1'): AcpProtocolState {
  return {
    turnId: initialTurnId,
    messageCounter: 0,
    pendingQuestion: null,
    pendingChatQuestionTurnId: null,
    pendingPromptTurns: new Map<JsonRpcId, TurnId>(),
    pendingPermissions: new Map<RequestId, JsonRpcId>(),
    toolStartTimes: new Map<string, number>()
  }
}

export function encodeJsonRpcRequest(
  id: JsonRpcId,
  method: string,
  params?: Record<string, unknown>
): string {
  const frame: Record<string, unknown> = {
    jsonrpc: '2.0',
    id,
    method
  }
  if (params !== undefined) {
    frame.params = params
  }
  return `${JSON.stringify(frame)}\n`
}

export function encodeJsonRpcNotification(
  method: string,
  params?: Record<string, unknown>
): string {
  const frame: Record<string, unknown> = {
    jsonrpc: '2.0',
    method
  }
  if (params !== undefined) {
    frame.params = params
  }
  return `${JSON.stringify(frame)}\n`
}

export function encodeJsonRpcResponse(id: JsonRpcId, result: unknown): string {
  return `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`
}

function nextMessageId(
  state: AcpProtocolState,
  role: 'assistant' | 'thinking',
  explicit?: string
): string {
  if (explicit !== undefined && explicit.length > 0) {
    return role === 'thinking' ? `${explicit}:thought` : explicit
  }
  state.messageCounter += 1
  return role === 'thinking'
    ? `acp-thought-${state.messageCounter}`
    : `acp-msg-${state.messageCounter}`
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  const rec = asRecord(content)
  if (rec !== null) {
    const directText = asString(rec.text)
    if (directText !== undefined) return directText
    const nested = asRecord(rec.content)
    if (nested !== null) {
      const nestedText = asString(nested.text)
      if (nestedText !== undefined) return nestedText
    }
  }
  return summarizeOutput(content)
}

function handleSessionUpdate(
  params: Record<string, unknown>,
  state: AcpProtocolState
): readonly AgentEvent[] {
  const update = asRecord(params.update) ?? params
  const kind = asString(update.sessionUpdate) ?? asString(update.type) ?? ''

  switch (kind) {
    case 'agent_message_chunk': {
      const text = extractTextFromContent(update.content ?? update.text)
      if (text.length === 0) return []
      return [
        {
          type: 'message.delta',
          turnId: state.turnId,
          messageId: nextMessageId(state, 'assistant', asString(update.messageId)),
          role: 'assistant',
          delta: text
        }
      ]
    }

    case 'agent_thought_chunk': {
      const text = extractTextFromContent(update.content ?? update.text)
      if (text.length === 0) return []
      return [
        {
          type: 'message.delta',
          turnId: state.turnId,
          messageId: nextMessageId(state, 'thinking', asString(update.messageId)),
          role: 'thinking',
          delta: text
        }
      ]
    }

    case 'tool_call': {
      const toolCallId = asString(update.toolCallId) ?? asString(update.id) ?? `acp-tool-${Date.now()}`
      const toolName = asString(update.title) ?? asString(update.name) ?? asString(update.kind) ?? 'tool'
      state.toolStartTimes.set(toolCallId, Date.now())
      return [
        {
          type: 'tool.started',
          turnId: state.turnId,
          toolCallId,
          toolName,
          ...(asString(update.kind) ? { toolKind: asString(update.kind) } : {}),
          input: update.rawInput ?? update.input ?? {}
        }
      ]
    }

    case 'tool_call_update': {
      const toolCallId = asString(update.toolCallId) ?? asString(update.id) ?? 'unknown'
      const status = asString(update.status)
      if (status !== 'completed' && status !== 'failed' && status !== 'error') {
        return []
      }
      const startedAt = state.toolStartTimes.get(toolCallId)
      state.toolStartTimes.delete(toolCallId)
      const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined
      return [
        {
          type: 'tool.finished',
          turnId: state.turnId,
          toolCallId,
          ok: status === 'completed',
          outputSummary: summarizeOutput(update.rawOutput ?? update.content ?? update.output),
          ...(durationMs !== undefined ? { durationMs } : {})
        }
      ]
    }

    case 'config_option_update':
    case 'config_options_update': {
      const options = normalizeAcpConfigOptions(update)
      if (options.length === 0) return []
      return [{ type: 'config.updated', options }]
    }

    case 'available_commands_update': {
      const commands = normalizeAcpAvailableCommands(update)
      return [{ type: 'commands.updated', commands }]
    }

    default:
      return []
  }
}

export function parseAcpJsonRpcMessage(
  raw: unknown,
  state: AcpProtocolState
): readonly AgentEvent[] {
  const msg = asRecord(raw)
  if (msg === null) {
    return []
  }

  const method = asString(msg.method)
  const rpcId =
    typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : undefined

  if (method === 'session/update') {
    const params = asRecord(msg.params)
    if (params === null) return []
    return handleSessionUpdate(params, state)
  }

  if (method === 'session/request_permission') {
    const params = asRecord(msg.params) ?? {}
    const toolCall = asRecord(params.toolCall)
    const requestId =
      asString(params.requestId) ??
      asString(toolCall?.toolCallId) ??
      (rpcId !== undefined ? `acp-perm-${rpcId}` : `acp-perm-${Date.now()}`)
    if (rpcId !== undefined) {
      state.pendingPermissions.set(requestId, rpcId)
    }
    const action = asString(toolCall?.kind) ?? asString(params.action) ?? 'permission'
    const title =
      asString(toolCall?.title) ?? asString(params.title) ?? `ACP permission request: ${action}`
    return [
      { type: 'session.status', status: 'waiting_approval', reason: title },
      {
        type: 'approval.requested',
        requestId,
        turnId: state.turnId,
        action,
        title,
        detail: params
      }
    ]
  }

  if (
    method === 'elicitation/create' ||
    method === 'session/questions' ||
    method === 'session/request_input' ||
    method === 'session/ask_question'
  ) {
    const params = asRecord(msg.params) ?? {}
    const questions = parseAcpElicitationQuestions(params)
    const reason = summarizeUserQuestionsReason(questions, 'ACP agent is waiting for user input')
    if (rpcId !== undefined) {
      state.pendingQuestion = {
        rpcId,
        turnId: state.turnId,
        questions
      }
    }
    const markdown = formatUserQuestionsMarkdown(questions)
    const events: AgentEvent[] = []
    if (markdown) {
      events.push({
        type: 'message.delta',
        turnId: state.turnId,
        messageId: nextMessageId(state, 'assistant'),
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

  // Response to a previously sent session/prompt request
  if (method === undefined && rpcId !== undefined && state.pendingPromptTurns.has(rpcId)) {
    const turnId = state.pendingPromptTurns.get(rpcId) ?? state.turnId
    state.pendingPromptTurns.delete(rpcId)

    const errorRec = asRecord(msg.error)
    if (errorRec !== null) {
      const errorMessage = asString(errorRec.message) ?? 'ACP prompt failed'
      return [
        {
          type: 'turn.finished',
          turnId,
          outcome: 'failed',
          errorMessage
        },
        { type: 'session.status', status: 'error', reason: errorMessage }
      ]
    }

    const resultRec = asRecord(msg.result)
    const stopReason = asString(resultRec?.stopReason)
    if (
      stopReason === 'waiting_input' ||
      stopReason === 'input_required' ||
      stopReason === 'awaiting_input'
    ) {
      state.pendingChatQuestionTurnId = turnId
      return [
        {
          type: 'session.status',
          status: 'waiting_input',
          reason: asString(resultRec?.reason)?.trim() || 'ACP agent is waiting for user input'
        }
      ]
    }
    const suggestedPrompt = extractSuggestedPrompt(resultRec)
    const outcome: 'completed' | 'interrupted' =
      stopReason === 'cancelled' ? 'interrupted' : 'completed'
    return [
      {
        type: 'turn.finished',
        turnId,
        outcome,
        ...(suggestedPrompt !== undefined ? { suggestedPrompt } : {})
      },
      { type: 'session.status', status: 'idle' }
    ]
  }

  return []
}
