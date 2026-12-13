import type { AgentEvent } from '@harbor/contracts'

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const text = (value: unknown) => typeof value === 'string'
const optionalText = (value: unknown) => value === undefined || text(value)
const id = (value: unknown) => typeof value === 'string' && !!value.trim()
const oneOf = (value: unknown, ...allowed: string[]) => typeof value === 'string' && allowed.includes(value)

// Older SQLite databases contain arbitrary JSON. Validate discriminants and the
// fields consumed by reducers before letting a row reach the supervisor or UI.
export function isAgentEvent(event: unknown): event is AgentEvent {
  if (!object(event)) return false
  switch (event.type) {
    case 'agent.detected':
      return id(event.agentKind) && oneOf(event.mode, 'structured', 'pty') &&
        Number.isFinite(event.confidence) && oneOf(event.detectedBy, 'adapter', 'process', 'hook')
    case 'agent.exited':
      return id(event.agentKind) && (event.exitCode === null || Number.isInteger(event.exitCode)) &&
        typeof event.confirmed === 'boolean'
    case 'agent.session_bound':
      return id(event.externalSessionId) && typeof event.resumable === 'boolean' && optionalText(event.title)
    case 'session.status':
      return oneOf(event.status, 'idle', 'running', 'dormant', 'waiting_approval', 'waiting_input', 'error', 'exited') &&
        optionalText(event.reason)
    case 'turn.started': {
      const notice = event.workerNotice
      return id(event.turnId) && optionalText(event.userPrompt) &&
        (notice === undefined || (object(notice) && id(notice.worker) && text(notice.title) &&
          Number.isSafeInteger(notice.seq) && oneOf(notice.outcome, 'completed', 'failed', 'waiting_input')))
    }
    case 'message.delta':
      return id(event.turnId) && id(event.messageId) && text(event.delta) &&
        oneOf(event.role, 'assistant', 'thinking', 'system')
    case 'tool.started':
      return id(event.turnId) && id(event.toolCallId) && text(event.toolName) && 'input' in event
    case 'tool.finished':
      return id(event.turnId) && id(event.toolCallId) && typeof event.ok === 'boolean' &&
        text(event.outputSummary) && (event.durationMs === undefined || Number.isFinite(event.durationMs))
    case 'approval.requested':
      return id(event.requestId) && (event.turnId === undefined || id(event.turnId)) &&
        text(event.action) && text(event.title) && 'detail' in event
    case 'approval.resolved':
      return id(event.requestId) && oneOf(event.decision, 'allow', 'deny') &&
        oneOf(event.resolvedBy, 'user', 'policy', 'timeout')
    case 'turn.finished': {
      const usage = event.usage
      return id(event.turnId) && oneOf(event.outcome, 'completed', 'interrupted', 'failed') &&
        optionalText(event.errorMessage) && (usage === undefined || (object(usage) &&
          Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens) &&
          (usage.cacheReadTokens === undefined || Number.isFinite(usage.cacheReadTokens))))
    }
    case 'config.updated':
      return Array.isArray(event.options) && event.options.every(option =>
        object(option) && id(option.id) && text(option.name) && option.type === 'select' &&
        optionalText(option.category) && optionalText(option.description) && text(option.currentValue) &&
        Array.isArray(option.options) && option.options.every(choice => object(choice) &&
          text(choice.value) && text(choice.name) && optionalText(choice.description)))
    default:
      return false
  }
}
