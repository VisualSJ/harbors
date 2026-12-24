import {
  sanitizeComposerCommands,
  type AgentComposerCommand,
  type AgentEvent,
  type AgentQuotaWindow,
  type TurnId
} from '@harbor/contracts'
import {
  asNumber,
  asRecord,
  asString,
  clampPercent,
  deriveQuotaWindowState,
  extractSuggestedPrompt,
  normalizeUnixTimestampMs,
  summarizeOutput
} from '../../event-normalizer/index.js'

export interface ClaudeParserState {
  turnId: TurnId
  messageCounter: number
  readonly toolStartTimes: Map<string, number>
}

export function createClaudeParserState(initialTurnId: TurnId = 'turn-1'): ClaudeParserState {
  return {
    turnId: initialTurnId,
    messageCounter: 0,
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
  } else if (normalizedType === 'seven_day' || normalizedType === '7d' || normalizedType === 'weekly') {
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
    // Claude emits utilization as a [0, 1] fraction; guard against [0, 100] values too.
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
      const title =
        asString(req.title) ??
        asString(req.message) ??
        `Claude requests permission: ${action}`
      const detail = req.input ?? req.tool_input ?? req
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
      const subtype = asString(msg.subtype) ?? 'success'
      const isError = msg.is_error === true || subtype.startsWith('error')
      const outcome: 'completed' | 'interrupted' | 'failed' = isError
        ? 'failed'
        : subtype === 'interrupted'
          ? 'interrupted'
          : 'completed'

      const usageRec = asRecord(msg.usage)
      const inputTokens = asNumber(usageRec?.input_tokens)
      const outputTokens = asNumber(usageRec?.output_tokens)
      const cacheReadTokens = asNumber(usageRec?.cache_read_input_tokens)
      const usage =
        inputTokens !== undefined && outputTokens !== undefined
          ? {
              inputTokens,
              outputTokens,
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {})
            }
          : undefined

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
