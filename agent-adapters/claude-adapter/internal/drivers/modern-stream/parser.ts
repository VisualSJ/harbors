import {
  sanitizeComposerCommands,
  type AgentComposerCommand,
  type AgentEvent,
  type AgentQuotaWindow,
  type RequestId,
  type TurnId
} from '@harbor/contracts'
import {
  asNumber,
  asRecord,
  asString,
  clampPercent,
  deriveQuotaWindowState,
  extractSuggestedPrompt,
  formatUserQuestionsMarkdown,
  normalizeUnixTimestampMs,
  parseClaudeAskUserQuestions,
  summarizeOutput,
  summarizeUserQuestionsReason,
  type NormalizedUserQuestionItem
} from '../../../../event-normalizer/index.js'
import type { ClaudeUsageBaseline } from '../../discovery.js'

export interface PendingClaudeQuestionRequest {
  readonly requestId: RequestId
  readonly turnId: TurnId
  readonly originalInput: unknown
  readonly questions: readonly NormalizedUserQuestionItem[]
}

export interface ClaudeParserState {
  turnId: TurnId
  messageCounter: number
  isResumedSession: boolean
  usageBaseline: ClaudeUsageBaseline
  pendingQuestion: PendingClaudeQuestionRequest | null
  readonly toolStartTimes: Map<string, number>
}

export function createClaudeParserState(
  initialTurnId: TurnId = 'turn-1',
  options?: {
    readonly isResumedSession?: boolean
    readonly usageBaseline?: ClaudeUsageBaseline
  }
): ClaudeParserState {
  return {
    turnId: initialTurnId,
    messageCounter: 0,
    isResumedSession: options?.isResumedSession === true,
    usageBaseline: options?.usageBaseline ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0
    },
    pendingQuestion: null,
    toolStartTimes: new Map<string, number>()
  }
}

function nextMessageId(state: ClaudeParserState, explicit?: string): string {
  if (explicit !== undefined && explicit.length > 0) {
    return explicit
  }
  state.messageCounter += 1
  return `claude-msg-${state.messageCounter}`
}

function parseContentBlocks(
  blocks: readonly unknown[],
  messageId: string,
  state: ClaudeParserState
): AgentEvent[] {
  const events: AgentEvent[] = []
  for (const rawBlock of blocks) {
    const block = asRecord(rawBlock)
    if (block === null) continue
    const blockType = asString(block.type)

    if (blockType === 'text') {
      const text = asString(block.text)
      if (text !== undefined && text.length > 0) {
        events.push({
          type: 'message.delta',
          turnId: state.turnId,
          messageId,
          role: 'assistant',
          delta: text
        })
      }
    } else if (blockType === 'thinking') {
      const thinking = asString(block.thinking) ?? asString(block.text)
      if (thinking !== undefined && thinking.length > 0) {
        events.push({
          type: 'message.delta',
          turnId: state.turnId,
          messageId: `${messageId}:thought`,
          role: 'thinking',
          delta: thinking
        })
      }
    } else if (blockType === 'tool_use') {
      const toolCallId = asString(block.id) ?? `tool-${Date.now()}`
      const toolName = asString(block.name) ?? 'unknown'
      state.toolStartTimes.set(toolCallId, Date.now())
      events.push({
        type: 'tool.started',
        turnId: state.turnId,
        toolCallId,
        toolName,
        input: block.input ?? {}
      })
    } else if (blockType === 'tool_result') {
      const toolCallId = asString(block.tool_use_id) ?? asString(block.id) ?? 'unknown'
      const startedAt = state.toolStartTimes.get(toolCallId)
      state.toolStartTimes.delete(toolCallId)
      const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined
      events.push({
        type: 'tool.finished',
        turnId: state.turnId,
        toolCallId,
        ok: block.is_error !== true,
        outputSummary: summarizeOutput(block.content ?? block.output ?? block.result),
        ...(durationMs !== undefined ? { durationMs } : {})
      })
    }
  }
  return events
}

function parseStreamDelta(
  deltaRecord: Record<string, unknown>,
  messageId: string,
  state: ClaudeParserState
): AgentEvent[] {
  const deltaType = asString(deltaRecord.type)
  if (deltaType === 'text_delta') {
    const text = asString(deltaRecord.text)
    if (text !== undefined && text.length > 0) {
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
  } else if (deltaType === 'thinking_delta') {
    const thinking = asString(deltaRecord.thinking) ?? asString(deltaRecord.text)
    if (thinking !== undefined && thinking.length > 0) {
      return [
        {
          type: 'message.delta',
          turnId: state.turnId,
          messageId: `${messageId}:thought`,
          role: 'thinking',
          delta: thinking
        }
      ]
    }
  }
  return []
}

function parseClaudeRateLimitWindow(
  info: Record<string, unknown>
): { readonly window: AgentQuotaWindow; readonly overageDetail?: string } {
  const rawType = asString(info.rateLimitType) ?? asString(info.rate_limit_type) ?? 'default'
  const normalizedType = rawType.trim().toLowerCase()

  let label = rawType.trim()
  let windowMinutes: number | undefined
  if (normalizedType === 'five_hour' || normalizedType === '5h') {
    label = '5h'
    windowMinutes = 300
  } else if (
    normalizedType === 'seven_day' ||
    normalizedType === '7d' ||
    normalizedType === 'weekly'
  ) {
    label = '7d'
    windowMinutes = 10080
  } else if (normalizedType.startsWith('seven_day_')) {
    const suffix = rawType.trim().slice('seven_day_'.length).replace(/_/g, ' ')
    label = `7d (${suffix})`
    windowMinutes = 10080
  } else if (normalizedType === 'daily' || normalizedType === '24h') {
    label = '24h'
    windowMinutes = 1440
  }

  const rawUtil = asNumber(info.utilization)
  let usedPercent: number | undefined
  let remainingPercent: number | undefined
  if (rawUtil !== undefined) {
    usedPercent = clampPercent(rawUtil <= 1 ? rawUtil * 100 : rawUtil)
    remainingPercent = clampPercent(100 - usedPercent)
  }

  const statusText = (asString(info.status) ?? '').trim().toLowerCase()
  const resetsAtMs = normalizeUnixTimestampMs(info.resetsAt ?? info.resets_at)
  const isUsingOverage = info.isUsingOverage === true || info.is_using_overage === true
  const overageStatus = asString(info.overageStatus) ?? asString(info.overage_status)
  const overageDetail = isUsingOverage
    ? 'Using overage'
    : overageStatus === 'rejected' && statusText === 'rejected'
      ? 'Overage unavailable'
      : undefined

  return {
    window: {
      id: normalizedType || 'default',
      label,
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      ...(usedPercent !== undefined ? { usedPercent } : {}),
      ...(windowMinutes !== undefined ? { windowMinutes } : {}),
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
      state: deriveQuotaWindowState({
        remainingPercent,
        exhausted: statusText === 'rejected',
        warning: statusText === 'allowed_warning' || statusText === 'warning'
      }),
      ...(overageDetail ? { detail: overageDetail } : {})
    },
    ...(overageDetail ? { overageDetail } : {})
  }
}

function computeNormalizedTurnUsage(
  msg: Record<string, unknown>,
  state: ClaudeParserState
):
  | {
      readonly inputTokens: number
      readonly outputTokens: number
      readonly cacheReadTokens?: number
    }
  | undefined {
  const resultUuid = asString(msg.uuid)?.trim()
  if (resultUuid && state.usageBaseline.lastResultUuid === resultUuid) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      ...(state.usageBaseline.cacheReadTokens > 0 ? { cacheReadTokens: 0 } : {})
    }
  }

  const usageRec = asRecord(msg.usage)
  const rawInput = asNumber(usageRec?.input_tokens)
  const rawOutput = asNumber(usageRec?.output_tokens)
  const rawCacheRead = asNumber(usageRec?.cache_read_input_tokens)
  if (rawInput === undefined || rawOutput === undefined) {
    return undefined
  }

  const totalCostUsd = asNumber(msg.total_cost_usd) ?? asNumber(msg.totalCostUsd)
  const base = state.usageBaseline
  const hasPriorBaseline =
    base.inputTokens > 0 ||
    base.outputTokens > 0 ||
    base.cacheReadTokens > 0 ||
    base.totalCostUsd !== undefined

  const isCumulativePayload =
    msg.usage_is_cumulative === true ||
    totalCostUsd !== undefined ||
    state.isResumedSession

  const monotonicWithBaseline =
    rawInput >= base.inputTokens &&
    rawOutput >= base.outputTokens &&
    (rawCacheRead === undefined || rawCacheRead >= base.cacheReadTokens) &&
    (totalCostUsd === undefined ||
      base.totalCostUsd === undefined ||
      totalCostUsd >= base.totalCostUsd)

  if (isCumulativePayload && hasPriorBaseline && monotonicWithBaseline) {
    const deltaInput = Math.max(0, rawInput - base.inputTokens)
    const deltaOutput = Math.max(0, rawOutput - base.outputTokens)
    const deltaCache =
      rawCacheRead !== undefined ? Math.max(0, rawCacheRead - base.cacheReadTokens) : undefined

    state.usageBaseline = {
      inputTokens: rawInput,
      outputTokens: rawOutput,
      cacheReadTokens: rawCacheRead ?? base.cacheReadTokens,
      ...(totalCostUsd !== undefined
        ? { totalCostUsd }
        : base.totalCostUsd !== undefined
          ? { totalCostUsd: base.totalCostUsd }
          : {}),
      ...(resultUuid ? { lastResultUuid: resultUuid } : {})
    }

    return {
      inputTokens: deltaInput,
      outputTokens: deltaOutput,
      ...(deltaCache !== undefined ? { cacheReadTokens: deltaCache } : {})
    }
  }

  if (isCumulativePayload) {
    state.usageBaseline = {
      inputTokens: rawInput,
      outputTokens: rawOutput,
      cacheReadTokens: rawCacheRead ?? 0,
      ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
      ...(resultUuid ? { lastResultUuid: resultUuid } : {})
    }
  } else if (resultUuid) {
    state.usageBaseline = {
      ...base,
      lastResultUuid: resultUuid
    }
  }

  return {
    inputTokens: rawInput,
    outputTokens: rawOutput,
    ...(rawCacheRead !== undefined ? { cacheReadTokens: rawCacheRead } : {})
  }
}

export function isClaudeAskUserQuestionControlRequest(raw: unknown): boolean {
  const msg = asRecord(raw)
  if (!msg) return false
  const type = asString(msg.type)
  if (type !== 'control_request' && type !== 'permission_request') return false
  const req = asRecord(msg.request) ?? msg
  const toolName = (asString(req.tool_name) ?? asString(req.toolName) ?? '').trim()
  const subtype = (asString(req.subtype) ?? '').trim()
  return (
    toolName === 'AskUserQuestion' ||
    toolName === 'ask_user_question' ||
    subtype === 'ask_user_question'
  )
}

export function parseClaudeStreamMessage(
  raw: unknown,
  state: ClaudeParserState
): readonly AgentEvent[] {
  const msg = asRecord(raw)
  if (msg === null) {
    return []
  }

  const type = asString(msg.type)
  if (type === undefined) {
    return []
  }

  switch (type) {
    case 'system': {
      const subtype = asString(msg.subtype)
      const claudeSessionId = asString(msg.session_id)?.trim()
      const events: AgentEvent[] = []
      if (claudeSessionId && claudeSessionId.length > 0) {
        events.push({
          type: 'agent.session_bound',
          externalSessionId: claudeSessionId,
          resumable: true
        })
      }
      if (Array.isArray(msg.slash_commands) || Array.isArray(msg.skills)) {
        const discovered: AgentComposerCommand[] = []
        const pushList = (list: unknown, kind: 'command' | 'skill') => {
          if (!Array.isArray(list)) return
          for (const rawItem of list) {
            if (typeof rawItem === 'string') {
              discovered.push({ name: rawItem, trigger: '/', kind, source: 'protocol' })
              continue
            }
            const rec = asRecord(rawItem)
            const name = asString(rec?.name) ?? asString(rec?.command)
            if (!name) continue
            const description = asString(rec?.description)
            const argumentHint = asString(rec?.argumentHint) ?? asString(rec?.argument_hint)
            discovered.push({
              name,
              trigger: '/',
              kind,
              ...(description ? { description } : {}),
              ...(argumentHint ? { argumentHint } : {}),
              source: 'protocol'
            })
          }
        }
        pushList(msg.slash_commands, 'command')
        pushList(msg.skills, 'skill')
        events.push({
          type: 'commands.updated',
          commands: sanitizeComposerCommands(discovered)
        })
      }
      if (subtype === 'init') {
        events.push({ type: 'session.status', status: 'idle', reason: 'Claude initialized' })
        return events
      }
      const text = asString(msg.message)
      if (text !== undefined && text.length > 0) {
        events.push({
          type: 'message.delta',
          turnId: state.turnId,
          messageId: nextMessageId(state, asString(msg.id)),
          role: 'system',
          delta: text
        })
      }
      return events
    }

    case 'assistant': {
      const messageObj = asRecord(msg.message)
      const messageId = nextMessageId(
        state,
        asString(messageObj?.id) ?? asString(msg.uuid) ?? asString(msg.id)
      )
      const content = messageObj?.content ?? msg.content
      if (Array.isArray(content)) {
        return parseContentBlocks(content, messageId, state)
      }
      const text = asString(content) ?? asString(msg.text)
      if (text !== undefined && text.length > 0) {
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
      return []
    }

    case 'stream_event': {
      const inner = asRecord(msg.event)
      if (inner === null) return []
      const innerType = asString(inner.type)
      if (innerType === 'content_block_delta') {
        const delta = asRecord(inner.delta)
        if (delta === null) return []
        const messageId = nextMessageId(state, asString(msg.uuid) ?? asString(inner.id))
        return parseStreamDelta(delta, messageId, state)
      }
      return []
    }

    case 'content_block_delta': {
      const delta = asRecord(msg.delta)
      if (delta === null) return []
      const messageId = nextMessageId(state, asString(msg.id))
      return parseStreamDelta(delta, messageId, state)
    }

    case 'tool_use': {
      return parseContentBlocks([msg], nextMessageId(state), state)
    }

    case 'user': {
      const messageObj = asRecord(msg.message)
      const content = messageObj?.content ?? msg.content
      if (Array.isArray(content)) {
        const toolResults = content.filter((item) => asRecord(item)?.type === 'tool_result')
        if (toolResults.length > 0) {
          return parseContentBlocks(toolResults, nextMessageId(state), state)
        }
      }
      return []
    }

    case 'tool_result': {
      return parseContentBlocks([msg], nextMessageId(state), state)
    }

    case 'control_request':
    case 'permission_request': {
      const req = asRecord(msg.request) ?? msg
      const requestId =
        asString(msg.request_id) ??
        asString(req.request_id) ??
        asString(req.id) ??
        `claude-req-${Date.now()}`
      const action =
        asString(req.tool_name) ??
        asString(req.toolName) ??
        asString(req.subtype) ??
        'permission'
      const detail = req.input ?? req.tool_input ?? req

      // Native interactive user question (`AskUserQuestion` -> `waiting_input`, T-009 compliant)
      if (
        action === 'AskUserQuestion' ||
        action === 'ask_user_question' ||
        asString(req.subtype) === 'ask_user_question'
      ) {
        const questions = parseClaudeAskUserQuestions(detail)
        const reason = summarizeUserQuestionsReason(questions, 'Claude is waiting for user input')
        state.pendingQuestion = {
          requestId,
          turnId: state.turnId,
          originalInput: detail,
          questions
        }
        const markdown = formatUserQuestionsMarkdown(questions)
        const events: AgentEvent[] = []
        if (markdown) {
          events.push({
            type: 'message.delta',
            turnId: state.turnId,
            messageId: nextMessageId(state, `${requestId}:question`),
            role: 'assistant',
            delta: markdown,
            card: { requestId, delivery: 'sync', questions }
          })
        }
        events.push({
          type: 'session.status',
          status: 'waiting_input',
          reason
        })
        return events
      }

      const title =
        asString(req.title) ??
        asString(req.message) ??
        `Claude requests permission: ${action}`
      return [
        { type: 'session.status', status: 'waiting_approval', reason: title },
        {
          type: 'approval.requested',
          requestId,
          turnId: state.turnId,
          action,
          title,
          detail
        }
      ]
    }

    case 'rate_limit_event': {
      const info = asRecord(msg.rate_limit_info) ?? asRecord(msg.rateLimitInfo)
      if (info === null) return []
      const { window } = parseClaudeRateLimitWindow(info)
      return [
        {
          type: 'quota.updated',
          mergeWindows: true,
          snapshot: {
            agentKind: 'claude',
            source: 'passive',
            supportsActiveRefresh: false,
            status: 'available',
            windows: [window],
            updatedAtMs: Date.now()
          }
        }
      ]
    }

    case 'result': {
      const resultUuid = asString(msg.uuid)?.trim()
      if (resultUuid && state.usageBaseline.lastResultUuid === resultUuid) {
        return []
      }
      const subtype = asString(msg.subtype) ?? 'success'
      const isError = msg.is_error === true || subtype.startsWith('error')
      const outcome: 'completed' | 'interrupted' | 'failed' = isError
        ? 'failed'
        : subtype === 'interrupted'
          ? 'interrupted'
          : 'completed'

      const usage = computeNormalizedTurnUsage(msg, state)

      const errorMessage = isError
        ? asString(msg.error) ??
          asString(msg.result) ??
          (Array.isArray(msg.errors) ? summarizeOutput(msg.errors) : subtype)
        : undefined

      const suggestedPrompt = extractSuggestedPrompt(msg)

      return [
        {
          type: 'turn.finished',
          turnId: state.turnId,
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

    default:
      return []
  }
}
