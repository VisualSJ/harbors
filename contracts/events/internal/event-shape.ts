import { CHAT_ATTACHMENT_LIMITS as limits, CHAT_IMAGE_TYPES, CHAT_TEXT_TYPES } from '../../primitives/index.js'
import type { AgentEvent } from './agent-events.js'

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const text = (value: unknown) => typeof value === 'string'
const optionalText = (value: unknown) => value === undefined || text(value)
const id = (value: unknown) => typeof value === 'string' && !!value.trim()
const oneOf = (value: unknown, ...allowed: string[]) => typeof value === 'string' && allowed.includes(value)

function validAttachments(value: unknown) {
  if (value === undefined) return true
  let total = 0
  return Array.isArray(value) && value.length <= limits.count && value.every(item => {
    if (!object(item) || Object.keys(item).length !== 5 || typeof item.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(item.id) || typeof item.name !== 'string' || !item.name.trim() ||
        new TextEncoder().encode(item.name).byteLength > 255 || /[\x00-\x1f\x7f/\\]/.test(item.name) ||
        !id(item.mimeType) || typeof item.size !== 'number' || !Number.isSafeInteger(item.size) ||
        item.size <= 0 || (total += item.size) > limits.total) return false
    return item.kind === 'image' ? item.size <= limits.image && oneOf(item.mimeType, ...CHAT_IMAGE_TYPES)
      : item.kind === 'file' && item.size <= limits.file && oneOf(item.mimeType, 'application/pdf', ...CHAT_TEXT_TYPES)
  })
}

// Older SQLite databases contain arbitrary JSON. Validate discriminants and the
// fields consumed by reducers before letting a row reach the supervisor or UI.
export function isSessionAgentEvent(event: unknown): event is AgentEvent {
  if (!object(event)) return false
  switch (event.type) {
    case 'agent.detected':
      if (event.attachmentCapabilities !== undefined &&
          (!object(event.attachmentCapabilities) || typeof event.attachmentCapabilities.images !== 'boolean' ||
           typeof event.attachmentCapabilities.files !== 'boolean')) return false
      return id(event.agentKind) && oneOf(event.mode, 'structured', 'pty') &&
        Number.isFinite(event.confidence) && oneOf(event.detectedBy, 'adapter', 'process', 'hook')
    case 'agent.exited':
      return id(event.agentKind) && (event.exitCode === null || Number.isInteger(event.exitCode)) &&
        typeof event.confirmed === 'boolean'
    case 'agent.session_bound':
      return id(event.externalSessionId) && typeof event.resumable === 'boolean' && optionalText(event.title)
    case 'session.status': {
      const retry = event.retry
      const retryOk = retry === undefined || (
        object(retry) &&
        id(retry.turnId) &&
        typeof retry.attempt === 'number' && Number.isSafeInteger(retry.attempt) && retry.attempt >= 1 &&
        typeof retry.maxAttempts === 'number' && Number.isSafeInteger(retry.maxAttempts) && retry.maxAttempts >= 1 &&
        typeof retry.delayMs === 'number' && Number.isFinite(retry.delayMs) && retry.delayMs >= 0 &&
        typeof retry.retryAtMs === 'number' && Number.isFinite(retry.retryAtMs) && retry.retryAtMs >= 0 &&
        optionalText(retry.reason)
      )
      return oneOf(event.status, 'idle', 'running', 'dormant', 'waiting_approval', 'waiting_input', 'error', 'exited') &&
        optionalText(event.reason) && retryOk
    }
    case 'turn.started': {
      const notice = event.workerNotice
      return id(event.turnId) && optionalText(event.clientMessageId) && optionalText(event.userPrompt) && validAttachments(event.attachments) &&
        (notice === undefined || (object(notice) && id(notice.worker) && text(notice.title) &&
          Number.isSafeInteger(notice.seq) && oneOf(notice.outcome, 'completed', 'failed', 'waiting_input', 'interrupted')))
    }
    case 'message.delta':
      return id(event.turnId) && id(event.messageId) && text(event.delta) &&
        oneOf(event.role, 'assistant', 'thinking', 'system')
    case 'tool.started':
      return id(event.turnId) && id(event.toolCallId) && text(event.toolName) &&
        (event.toolKind === undefined || text(event.toolKind)) && 'input' in event
    case 'tool.finished':
      return id(event.turnId) && id(event.toolCallId) && typeof event.ok === 'boolean' &&
        text(event.outputSummary) && (event.durationMs === undefined || Number.isFinite(event.durationMs))
    case 'approval.requested':
      return id(event.requestId) && (event.turnId === undefined || id(event.turnId)) &&
        text(event.action) && text(event.title) && 'detail' in event &&
        (event.riskLevel === undefined || oneOf(event.riskLevel, 'low', 'medium', 'high', 'unknown'))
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
    case 'commands.updated':
      return Array.isArray(event.commands) && event.commands.every(command =>
        object(command) && id(command.name) && oneOf(command.trigger, '/', '$') &&
        oneOf(command.kind, 'command', 'skill', 'prompt') &&
        optionalText(command.description) && optionalText(command.argumentHint) &&
        optionalText(command.template) &&
        (command.source === undefined || oneOf(command.source, 'protocol', 'workspace', 'user')))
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
