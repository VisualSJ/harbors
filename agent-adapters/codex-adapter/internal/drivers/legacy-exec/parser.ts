import type { AgentEvent, TurnId } from '@harbor/contracts'
import { asNumber, asRecord, asString, summarizeOutput } from '../../../../event-normalizer/index.js'

export interface CodexParserState {
  turnId: TurnId
  turnCounter: number
  messageCounter: number
  readonly startedToolIds: Set<string>
  readonly toolStartTimes: Map<string, number>
}

export function createCodexParserState(initialTurnId: TurnId = 'codex-turn-1'): CodexParserState {
  return {
    turnId: initialTurnId,
    turnCounter: 0,
    messageCounter: 0,
    startedToolIds: new Set<string>(),
    toolStartTimes: new Map<string, number>()
  }
}

function nextMessageId(state: CodexParserState, explicit?: string): string {
  if (explicit !== undefined && explicit.length > 0) {
    return explicit
  }
  state.messageCounter += 1
  return `codex-msg-${state.messageCounter}`
}

function parseCompletedItem(
  item: Record<string, unknown>,
  state: CodexParserState
): readonly AgentEvent[] {
  const itemType = asString(item.type) ?? ''
  const itemId = asString(item.id) ?? nextMessageId(state)

  if (
    itemType === 'agent_message' ||
    itemType === 'assistant_message' ||
    itemType === 'message'
  ) {
    const text = asString(item.text) ?? summarizeOutput(item.content)
    if (text.length === 0) return []
    return [
      {
        type: 'message.delta',
        turnId: state.turnId,
        messageId: itemId,
        role: 'assistant',
        delta: text
      }
    ]
  }

  if (itemType === 'reasoning' || itemType === 'thinking') {
    const text = asString(item.text) ?? summarizeOutput(item.summary ?? item.content)
    if (text.length === 0) return []
    return [
      {
        type: 'message.delta',
        turnId: state.turnId,
        messageId: itemId,
        role: 'thinking',
        delta: text
      }
    ]
  }

  if (
    itemType === 'command_execution' ||
    itemType === 'mcp_tool_call' ||
    itemType === 'tool_call' ||
    itemType === 'function_call' ||
    itemType === 'file_change'
  ) {
    const events: AgentEvent[] = []
    const toolName =
      asString(item.tool) ??
      asString(item.name) ??
      (itemType === 'command_execution' ? 'shell' : itemType)

    if (!state.startedToolIds.has(itemId)) {
      state.startedToolIds.add(itemId)
      events.push({
        type: 'tool.started',
        turnId: state.turnId,
        toolCallId: itemId,
        toolName,
        input:
          item.arguments ??
          item.input ??
          (item.command !== undefined ? { command: item.command } : {})
      })
    }

    const exitCode = asNumber(item.exit_code)
    const status = asString(item.status)
    const ok =
      status === 'failed' || status === 'error'
        ? false
        : exitCode !== undefined
          ? exitCode === 0
          : item.error === undefined

    const startedAt = state.toolStartTimes.get(itemId)
    state.toolStartTimes.delete(itemId)
    const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined

    events.push({
      type: 'tool.finished',
      turnId: state.turnId,
      toolCallId: itemId,
      ok,
      outputSummary: summarizeOutput(
        item.aggregated_output ?? item.output ?? item.result ?? item.changes ?? item.error
      ),
      ...(durationMs !== undefined ? { durationMs } : {})
    })
    return events
  }

  return []
}

export function parseCodexJsonLine(
  raw: unknown,
  state: CodexParserState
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
    case 'thread.started':
    case 'session.configured':
    case 'session_meta': {
      const payload = asRecord(msg.payload)
      const threadId =
        asString(msg.thread_id) ??
        asString(msg.threadId) ??
        asString(msg.session_id) ??
        asString(payload?.id)
      const events: AgentEvent[] = []
      if (threadId && threadId.trim().length > 0) {
        events.push({
          type: 'agent.session_bound',
          externalSessionId: threadId.trim(),
          resumable: true
        })
      }
      if (type === 'thread.started') {
        events.push({ type: 'session.status', status: 'running', reason: 'Codex thread started' })
      }
      return events
    }

    case 'turn.started': {
      state.turnCounter += 1
      const explicitTurnId = asString(msg.turn_id) ?? asString(msg.turnId)
      state.turnId = explicitTurnId ?? `codex-turn-${state.turnCounter}`
      const prompt = asString(msg.prompt) ?? asString(msg.input)
      return [
        {
          type: 'turn.started',
          turnId: state.turnId,
          ...(prompt !== undefined ? { userPrompt: prompt } : {})
        },
        { type: 'session.status', status: 'running' }
      ]
    }

    case 'item.started': {
      const item = asRecord(msg.item)
      if (item === null) return []
      const itemType = asString(item.type) ?? ''
      if (
        itemType === 'command_execution' ||
        itemType === 'mcp_tool_call' ||
        itemType === 'tool_call' ||
        itemType === 'function_call' ||
        itemType === 'file_change'
      ) {
        const toolCallId = asString(item.id) ?? `codex-tool-${Date.now()}`
        const toolName =
          asString(item.tool) ??
          asString(item.name) ??
          (itemType === 'command_execution' ? 'shell' : itemType)
        state.startedToolIds.add(toolCallId)
        state.toolStartTimes.set(toolCallId, Date.now())
        return [
          {
            type: 'tool.started',
            turnId: state.turnId,
            toolCallId,
            toolName,
            input:
              item.arguments ??
              item.input ??
              (item.command !== undefined ? { command: item.command } : {})
          }
        ]
      }
      return []
    }

    case 'item.updated':
    case 'item.delta': {
      const item = asRecord(msg.item) ?? msg
      const delta = asString(msg.delta) ?? asString(item.delta) ?? asString(item.text)
      if (delta === undefined || delta.length === 0) return []
      const itemType = asString(item.type) ?? ''
      const role: 'assistant' | 'thinking' =
        itemType === 'reasoning' || itemType === 'thinking' ? 'thinking' : 'assistant'
      return [
        {
          type: 'message.delta',
          turnId: state.turnId,
          messageId: nextMessageId(state, asString(item.id)),
          role,
          delta
        }
      ]
    }

    case 'item.completed': {
      const item = asRecord(msg.item)
      if (item === null) return []
      return parseCompletedItem(item, state)
    }

    case 'tool_call': {
      const toolCallId = asString(msg.id) ?? asString(msg.call_id) ?? `codex-tool-${Date.now()}`
      const toolName = asString(msg.name) ?? asString(msg.tool) ?? 'unknown'
      state.startedToolIds.add(toolCallId)
      state.toolStartTimes.set(toolCallId, Date.now())
      const events: AgentEvent[] = [
        {
          type: 'tool.started',
          turnId: state.turnId,
          toolCallId,
          toolName,
          input: msg.arguments ?? msg.input ?? {}
        }
      ]
      if (msg.output !== undefined || msg.result !== undefined) {
        events.push({
          type: 'tool.finished',
          turnId: state.turnId,
          toolCallId,
          ok: msg.is_error !== true && msg.error === undefined,
          outputSummary: summarizeOutput(msg.output ?? msg.result)
        })
      }
      return events
    }

    case 'tool_result': {
      const toolCallId = asString(msg.call_id) ?? asString(msg.id) ?? 'unknown'
      const startedAt = state.toolStartTimes.get(toolCallId)
      state.toolStartTimes.delete(toolCallId)
      const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined
      return [
        {
          type: 'tool.finished',
          turnId: state.turnId,
          toolCallId,
          ok: msg.is_error !== true && msg.ok !== false,
          outputSummary: summarizeOutput(msg.output ?? msg.result ?? msg.error),
          ...(durationMs !== undefined ? { durationMs } : {})
        }
      ]
    }

    case 'approval.requested':
    case 'permission_request': {
      const requestId =
        asString(msg.request_id) ??
        asString(msg.requestId) ??
        asString(msg.id) ??
        `codex-perm-${Date.now()}`
      const action = asString(msg.action) ?? asString(msg.tool) ?? 'command'
      const title = asString(msg.title) ?? asString(msg.message) ?? `Codex approval: ${action}`
      return [
        { type: 'session.status', status: 'waiting_approval', reason: title },
        {
          type: 'approval.requested',
          requestId,
          turnId: state.turnId,
          action,
          title,
          detail: msg.detail ?? msg.command ?? msg
        }
      ]
    }

    case 'turn.completed': {
      const usageRec = asRecord(msg.usage)
      const inputTokens = asNumber(usageRec?.input_tokens)
      const outputTokens = asNumber(usageRec?.output_tokens)
      const cacheReadTokens =
        asNumber(usageRec?.cached_input_tokens) ?? asNumber(usageRec?.cache_read_input_tokens)
      const usage =
        inputTokens !== undefined && outputTokens !== undefined
          ? {
              inputTokens,
              outputTokens,
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {})
            }
          : undefined

      return [
        {
          type: 'turn.finished',
          turnId: state.turnId,
          outcome: 'completed',
          ...(usage !== undefined ? { usage } : {})
        },
        { type: 'session.status', status: 'idle' }
      ]
    }

    case 'turn.failed':
    case 'error': {
      const errorRec = asRecord(msg.error)
      const errorMessage =
        asString(msg.message) ?? asString(errorRec?.message) ?? asString(msg.error) ?? 'Codex error'
      return [
        {
          type: 'turn.finished',
          turnId: state.turnId,
          outcome: 'failed',
          errorMessage
        },
        { type: 'session.status', status: 'error', reason: errorMessage }
      ]
    }

    default:
      return []
  }
}
