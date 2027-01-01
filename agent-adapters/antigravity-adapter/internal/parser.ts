import type { AgentEvent, RequestId, TurnId } from '@harbor/contracts'
import {
  asNumber,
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

export interface PendingPermissionRequest {
  readonly rpcId: JsonRpcId
  readonly allowOptionId: string
}

export interface PendingAntigravityQuestionRequest {
  readonly rpcId: JsonRpcId
  readonly turnId: TurnId
  readonly questions: readonly NormalizedUserQuestionItem[]
}

export interface AntigravityAcpState {
  turnId: TurnId
  acpSessionId: string | null
  messageCounter: number
  loadTurnCounter: number
  activeLoadedTurnId: TurnId | null
  activeAssistantMessageId: string | null
  activeThoughtMessageId: string | null
  pendingQuestion: PendingAntigravityQuestionRequest | null
  pendingChatQuestionTurnId: TurnId | null
  readonly pendingPromptTurns: Map<JsonRpcId, TurnId>
  readonly pendingPermissions: Map<RequestId, PendingPermissionRequest>
  readonly toolStartTimes: Map<string, number>
}

export function createAntigravityAcpState(
  initialTurnId: TurnId = 'turn-1',
  acpSessionId: string | null = null
): AntigravityAcpState {
  return {
    turnId: initialTurnId,
    acpSessionId,
    messageCounter: 0,
    loadTurnCounter: 0,
    activeLoadedTurnId: null,
    activeAssistantMessageId: null,
    activeThoughtMessageId: null,
    pendingQuestion: null,
    pendingChatQuestionTurnId: null,
    pendingPromptTurns: new Map<JsonRpcId, TurnId>(),
    pendingPermissions: new Map<RequestId, PendingPermissionRequest>(),
    toolStartTimes: new Map<string, number>()
  }
}

export function finalizeLoadedTurns(state: AntigravityAcpState): readonly AgentEvent[] {
  if (state.activeLoadedTurnId === null) {
    return []
  }
  const finishedTurnId = state.activeLoadedTurnId
  state.activeLoadedTurnId = null
  resetActiveMessageStreams(state)
  return [
    {
      type: 'turn.finished',
      turnId: finishedTurnId,
      outcome: 'completed'
    },
    {
      type: 'session.status',
      status: 'idle'
    }
  ]
}

function hasNonZeroExitCode(output: unknown): boolean {
  const record = asRecord(output)
  if (!record) return false
  const code = asNumber(record.exit_code) ?? asNumber(record.exitCode)
  return code !== undefined && code !== 0
}

export function resetActiveMessageStreams(state: AntigravityAcpState): void {
  state.activeAssistantMessageId = null
  state.activeThoughtMessageId = null
}

export function encodeAntigravityJsonRpcRequest(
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

export function encodeAntigravityJsonRpcNotification(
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

export function encodeAntigravityJsonRpcResponse(id: JsonRpcId, result: unknown): string {
  return `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`
}

export function encodeAntigravityJsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string
): string {
  return `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`
}

function nextMessageId(state: AntigravityAcpState, prefix: string): string {
  state.messageCounter += 1
  return `${prefix}-${state.messageCounter}`
}

function resolveStreamMessageId(
  state: AntigravityAcpState,
  role: 'assistant' | 'thinking',
  explicit?: string
): string {
  if (explicit !== undefined && explicit.length > 0) {
    if (role === 'assistant') {
      state.activeAssistantMessageId = explicit
      state.activeThoughtMessageId = null
      return explicit
    }
    const thoughtId = `${explicit}:thought`
    state.activeThoughtMessageId = thoughtId
    state.activeAssistantMessageId = null
    return thoughtId
  }

  if (role === 'assistant') {
    state.activeThoughtMessageId = null
    if (state.activeAssistantMessageId === null) {
      state.activeAssistantMessageId = nextMessageId(state, 'agy-msg')
    }
    return state.activeAssistantMessageId
  }

  state.activeAssistantMessageId = null
  if (state.activeThoughtMessageId === null) {
    state.activeThoughtMessageId = nextMessageId(state, 'agy-thought')
  }
  return state.activeThoughtMessageId
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const item of content) {
      const piece = extractTextFromContent(item)
      if (piece.length > 0) {
        parts.push(piece)
      }
    }
    return parts.join('')
  }
  const rec = asRecord(content)
  if (rec !== null) {
    const directText = asString(rec.text) ?? asString(rec.thinking) ?? asString(rec.delta)
    if (directText !== undefined) {
      return directText
    }
    if (rec.content !== undefined) {
      return extractTextFromContent(rec.content)
    }
  }
  return ''
}

function pickAllowOptionId(options: unknown): string {
  if (!Array.isArray(options)) {
    return 'allow_once'
  }
  for (const raw of options) {
    const opt = asRecord(raw)
    if (!opt || opt.kind !== 'allow_once') continue
    const id = asString(opt.optionId) ?? asString(opt.option_id) ?? asString(opt.id)
    if (id) return id
  }
  return ''
}

function extractUsage(
  resultRec: Record<string, unknown> | null
): { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens?: number } | undefined {
  const usageRec = asRecord(resultRec?.usage)
  if (usageRec === null) {
    return undefined
  }
  const inputTokens = asNumber(usageRec.inputTokens) ?? asNumber(usageRec.input_tokens)
  const outputTokens = asNumber(usageRec.outputTokens) ?? asNumber(usageRec.output_tokens)
  if (inputTokens === undefined || outputTokens === undefined) {
    return undefined
  }
  const cacheReadTokens =
    asNumber(usageRec.cacheReadTokens) ?? asNumber(usageRec.cache_read_input_tokens)
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {})
  }
}

function handleSessionUpdate(
  params: Record<string, unknown>,
  state: AntigravityAcpState
): readonly AgentEvent[] {
  const update = asRecord(params.update) ?? params
  const kind =
    asString(update.sessionUpdate) ??
    asString(update.session_update) ??
    asString(update.type) ??
    ''

  switch (kind) {
    case 'user_message_chunk': {
      // Live prompts already emitted the original user text. Only replay history here.
      if (state.pendingPromptTurns.size > 0) return []
      const text = extractTextFromContent(update.content ?? update.text ?? update.delta)
      if (text.length === 0) return []
      const events: AgentEvent[] = []
      if (state.activeLoadedTurnId !== null) {
        events.push({
          type: 'turn.finished',
          turnId: state.activeLoadedTurnId,
          outcome: 'completed'
        })
      }
      state.loadTurnCounter += 1
      const loadedTurnId = `loaded-turn-${state.loadTurnCounter}`
      state.turnId = loadedTurnId
      state.activeLoadedTurnId = loadedTurnId
      resetActiveMessageStreams(state)
      events.push({
        type: 'turn.started',
        turnId: loadedTurnId,
        userPrompt: text
      })
      return events
    }

    case 'session_info_update': {
      const title = asString(update.title)?.trim()
      const sid = state.acpSessionId ?? asString(params.sessionId) ?? asString(params.session_id)
      if (!title || !sid) return []
      return [
        {
          type: 'agent.session_bound',
          externalSessionId: sid,
          resumable: true,
          title
        }
      ]
    }

    case 'agent_thought_chunk':
    case 'thought': {
      const text = extractTextFromContent(
        update.content ?? update.text ?? update.thinking ?? update.delta
      )
      if (text.length === 0) return []
      const messageId = resolveStreamMessageId(
        state,
        'thinking',
        asString(update.messageId) ?? asString(update.message_id)
      )
      return [
        {
          type: 'message.delta',
          turnId: state.turnId,
          messageId,
          role: 'thinking',
          delta: text
        }
      ]
    }

    case 'agent_message_chunk':
    case 'message': {
      const text = extractTextFromContent(update.content ?? update.text ?? update.delta)
      if (text.length === 0) return []
      const messageId = resolveStreamMessageId(
        state,
        'assistant',
        asString(update.messageId) ?? asString(update.message_id)
      )
      return [
        {
          type: 'message.delta',
          turnId: state.turnId,
          messageId,
          role: 'assistant',
          delta: text
        }
      ]
    }

    case 'tool_call':
    case 'tool_start': {
      resetActiveMessageStreams(state)
      const toolCallId =
        asString(update.toolCallId) ??
        asString(update.tool_call_id) ??
        asString(update.id) ??
        `agy-tool-${Date.now()}`
      const toolName =
        asString(update.title) ??
        asString(update.name) ??
        asString(update.toolName) ??
        asString(update.kind) ??
        'tool'
      const status = asString(update.status)
      const isAlreadySettled =
        status === 'completed' ||
        status === 'failed' ||
        status === 'error' ||
        status === 'cancelled'

      const startedEvent: AgentEvent = {
        type: 'tool.started',
        turnId: state.turnId,
        toolCallId,
        toolName,
        ...(asString(update.kind) ? { toolKind: asString(update.kind) } : {}),
        input: update.rawInput ?? update.raw_input ?? update.args ?? update.input ?? {}
      }

      if (isAlreadySettled) {
        const rawOutput =
          update.rawOutput ??
          update.raw_output ??
          update.content ??
          update.output ??
          update.result
        return [
          startedEvent,
          {
            type: 'tool.finished',
            turnId: state.turnId,
            toolCallId,
            ok: status === 'completed' && !hasNonZeroExitCode(rawOutput),
            outputSummary: summarizeOutput(rawOutput)
          }
        ]
      }

      state.toolStartTimes.set(toolCallId, Date.now())
      return [startedEvent]
    }

    case 'tool_call_update':
    case 'tool_end': {
      const toolCallId =
        asString(update.toolCallId) ??
        asString(update.tool_call_id) ??
        asString(update.id) ??
        'unknown'
      const status = asString(update.status)
      if (
        kind === 'tool_call_update' &&
        status !== 'completed' &&
        status !== 'failed' &&
        status !== 'error' &&
        status !== 'cancelled'
      ) {
        return []
      }
      resetActiveMessageStreams(state)
      const startedAt = state.toolStartTimes.get(toolCallId)
      state.toolStartTimes.delete(toolCallId)
      const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined
      const rawOutput =
        update.rawOutput ?? update.raw_output ?? update.content ?? update.output ?? update.result
      const isOk =
        (kind === 'tool_end'
          ? update.ok !== false &&
            update.is_error !== true &&
            status !== 'failed' &&
            status !== 'error' &&
            status !== 'cancelled'
          : status === 'completed') && !hasNonZeroExitCode(rawOutput)
      return [
        {
          type: 'tool.finished',
          turnId: state.turnId,
          toolCallId,
          ok: isOk,
          outputSummary: summarizeOutput(rawOutput),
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

export function parseAntigravityAcpMessage(
  raw: unknown,
  state: AntigravityAcpState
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
    resetActiveMessageStreams(state)
    const params = asRecord(msg.params) ?? {}
    const toolCall = asRecord(params.toolCall) ?? asRecord(params.tool_call)
    const requestId =
      asString(params.requestId) ??
      asString(params.request_id) ??
      asString(toolCall?.toolCallId) ??
      asString(toolCall?.tool_call_id) ??
      (rpcId !== undefined ? `agy-perm-${rpcId}` : `agy-perm-${Date.now()}`)

    if (rpcId !== undefined) {
      state.pendingPermissions.set(requestId, {
        rpcId,
        allowOptionId: pickAllowOptionId(params.options)
      })
    }

    const action =
      asString(toolCall?.kind) ??
      asString(toolCall?.name) ??
      asString(params.action) ??
      'permission'
    const title =
      asString(toolCall?.title) ??
      asString(params.title) ??
      `Antigravity permission request: ${action}`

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
    resetActiveMessageStreams(state)
    const params = asRecord(msg.params) ?? {}
    const questions = parseAcpElicitationQuestions(params)
    const reason = summarizeUserQuestionsReason(
      questions,
      'Antigravity is waiting for user input'
    )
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
        messageId: nextMessageId(state, 'agy-question'),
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
    resetActiveMessageStreams(state)

    const errorRec = asRecord(msg.error)
    if (errorRec !== null) {
      const errorMessage = asString(errorRec.message) ?? 'Antigravity prompt failed'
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
    const stopReason = asString(resultRec?.stopReason) ?? asString(resultRec?.stop_reason)
    if (
      stopReason === 'waiting_input' ||
      stopReason === 'user_input' ||
      stopReason === 'question' ||
      stopReason === 'elicitation'
    ) {
      state.pendingChatQuestionTurnId = turnId
      const reason =
        asString(resultRec?.stopMessage) ??
        asString(resultRec?.stop_message) ??
        'Antigravity is waiting for user input'
      return [
        {
          type: 'session.status',
          status: 'waiting_input',
          reason
        }
      ]
    }
    const outcome: 'completed' | 'interrupted' | 'failed' =
      stopReason === 'cancelled' || stopReason === 'interrupted'
        ? 'interrupted'
        : stopReason === 'error' || stopReason === 'failed'
          ? 'failed'
          : 'completed'
    const usage = extractUsage(resultRec)
    const suggestedPrompt = extractSuggestedPrompt(resultRec)
    const errorMessage =
      outcome === 'failed'
        ? asString(resultRec?.errorMessage) ?? asString(resultRec?.error) ?? stopReason
        : undefined

    return [
      {
        type: 'turn.finished',
        turnId,
        outcome,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...(suggestedPrompt !== undefined ? { suggestedPrompt } : {}),
        ...(usage !== undefined ? { usage } : {})
      },
      {
        type: 'session.status',
        status: outcome === 'failed' ? 'error' : 'idle',
        ...(errorMessage !== undefined ? { reason: errorMessage } : {})
      }
    ]
  }

  return []
}
