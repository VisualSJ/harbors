import {
  CHAT_ATTACHMENT_LIMITS as limits,
  CHAT_IMAGE_TYPES,
  CHAT_TEXT_TYPES,
  type ChatAttachmentMeta
} from '../../primitives/index.js'
import type { AgentEvent, SubagentUpdate, WorkerNotice } from './agent-events.js'

const encoder = new TextEncoder()

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const text = (value: unknown) => typeof value === 'string'
const optionalText = (value: unknown) => value === undefined || text(value)
const id = (value: unknown) => typeof value === 'string' && !!value.trim()
const oneOf = (value: unknown, ...allowed: string[]) => typeof value === 'string' && allowed.includes(value)

export function isSubagentUpdates(value: unknown): value is readonly SubagentUpdate[] {
  return Array.isArray(value) && value.every(item =>
    object(item) && id(item.id) && optionalText(item.name) && optionalText(item.task) &&
    optionalText(item.message) && (item.status === undefined || oneOf(item.status,
      'starting', 'running', 'waiting_input', 'waiting_approval', 'completed', 'failed', 'interrupted', 'unknown')))
}

function parseAttachmentMeta(item: unknown): ChatAttachmentMeta | undefined {
  if (!object(item)) return undefined
  const attId = item.id
  const name = item.name
  const mimeType = item.mimeType
  const size = item.size
  const kind = item.kind
  if (
    typeof attId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(attId) ||
    typeof name !== 'string' ||
    !name.trim() ||
    encoder.encode(name).byteLength > 255 ||
    /[\x00-\x1f\x7f/\\]/.test(name) ||
    !id(mimeType) ||
    typeof mimeType !== 'string' ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size <= 0
  ) {
    return undefined
  }
  if (kind === 'image') {
    if (size > limits.image || !oneOf(mimeType, ...CHAT_IMAGE_TYPES)) return undefined
    return { id: attId, name, mimeType, size, kind: 'image' }
  }
  if (kind === 'file') {
    if (size > limits.file || !oneOf(mimeType, 'application/pdf', ...CHAT_TEXT_TYPES)) {
      return undefined
    }
    return { id: attId, name, mimeType, size, kind: 'file' }
  }
  return undefined
}

function validAttachments(value: unknown) {
  if (value === undefined) return true
  let total = 0
  return Array.isArray(value) && value.length <= limits.count && value.every(item => {
    if (!object(item) || Object.keys(item).length !== 5) return false
    const parsed = parseAttachmentMeta(item)
    return !!parsed && (total += parsed.size) <= limits.total
  })
}

export function sanitizeTurnStartedAttachments(value: unknown): ChatAttachmentMeta[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const out: ChatAttachmentMeta[] = []
  let total = 0
  for (const item of value) {
    if (out.length >= limits.count) break
    const parsed = parseAttachmentMeta(item)
    if (!parsed || total + parsed.size > limits.total) continue
    total += parsed.size
    out.push(parsed)
  }
  return out.length > 0 ? out : undefined
}

function isValidWorkerNoticeItem(value: unknown): value is import('./agent-events.js').WorkerNoticeItem {
  return (
    object(value) &&
    id(value.worker) &&
    text(value.title) &&
    Number.isSafeInteger(value.seq) &&
    oneOf(value.outcome, 'completed', 'failed', 'waiting_input', 'interrupted') &&
    optionalText(value.dispatchId)
  )
}

export const MAX_WORKER_NOTICE_BATCH = 32

export function isValidWorkerNotice(value: unknown): value is WorkerNotice {
  return (
    isValidWorkerNoticeItem(value) &&
    (!('batch' in value) ||
      value.batch === undefined ||
      (Array.isArray(value.batch) && value.batch.length <= MAX_WORKER_NOTICE_BATCH && value.batch.every(isValidWorkerNoticeItem)))
  )
}

export interface SalvageTurnEnvelopeContext {
  readonly maxEnvelopeBytes: number
  readonly sessionId: string
  readonly workspaceId: string
  readonly seq: number
  readonly timestampMs: number
}

const TRUNCATED_PROMPT_SUFFIX = '\n\n…[内容过长已截断]'

function safeUtf16Prefix(input: string, end: number): string {
  if (end <= 0) return ''
  if (end >= input.length) return input
  const code = input.charCodeAt(end - 1)
  const safeEnd = code >= 0xd800 && code <= 0xdbff ? end - 1 : end
  return safeEnd > 0 ? input.slice(0, safeEnd) : ''
}

export function salvageTurnStartedEvent(
  raw: unknown,
  budget?: SalvageTurnEnvelopeContext
): Extract<AgentEvent, { type: 'turn.started' }> | undefined {
  if (!object(raw) || raw.type !== 'turn.started' || !id(raw.turnId)) return undefined
  const turnId = String(raw.turnId).trim()
  const clientMessageId =
    typeof raw.clientMessageId === 'string' && raw.clientMessageId
      ? raw.clientMessageId
      : undefined
  const rawAttachments = Array.isArray(raw.attachments) ? raw.attachments : undefined
  const cleanAttachments = rawAttachments ? sanitizeTurnStartedAttachments(rawAttachments) : undefined
  const droppedAllAttachments = Boolean(rawAttachments && rawAttachments.length > 0 && !cleanAttachments)

  let userPrompt = typeof raw.userPrompt === 'string' ? raw.userPrompt : undefined
  if (droppedAllAttachments && (!userPrompt || !userPrompt.trim())) {
    const firstRaw = rawAttachments?.find(object)
    const rawName =
      firstRaw && typeof firstRaw.name === 'string' && firstRaw.name.trim()
        ? firstRaw.name.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120)
        : ''
    userPrompt = rawName ? `[附件: ${rawName}]` : '[附件]'
  }

  const notice = isValidWorkerNotice(raw.workerNotice)
    ? {
        ...(typeof raw.workerNotice.dispatchId === 'string' && raw.workerNotice.dispatchId
          ? { dispatchId: raw.workerNotice.dispatchId }
          : {}),
        worker: raw.workerNotice.worker,
        title: raw.workerNotice.title,
        seq: raw.workerNotice.seq,
        outcome: raw.workerNotice.outcome,
        ...(Array.isArray(raw.workerNotice.batch) && raw.workerNotice.batch.length > 0
          ? {
              batch: raw.workerNotice.batch.map((entry) => ({
                ...(typeof entry.dispatchId === 'string' && entry.dispatchId
                  ? { dispatchId: entry.dispatchId }
                  : {}),
                worker: entry.worker,
                title: entry.title,
                seq: entry.seq,
                outcome: entry.outcome
              }))
            }
          : {})
      }
    : undefined

  const candidate: Extract<AgentEvent, { type: 'turn.started' }> = {
    type: 'turn.started',
    turnId,
    ...(clientMessageId ? { clientMessageId } : {}),
    ...(userPrompt !== undefined ? { userPrompt } : {}),
    ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
    ...(notice ? { workerNotice: notice } : {})
  }

  if (!budget) return candidate

  const measure = (ev: Extract<AgentEvent, { type: 'turn.started' }>) =>
    encoder.encode(
      JSON.stringify({
        sessionId: budget.sessionId,
        workspaceId: budget.workspaceId,
        seq: budget.seq,
        timestampMs: budget.timestampMs,
        event: ev
      })
    ).byteLength

  if (measure(candidate) <= budget.maxEnvelopeBytes) {
    return candidate
  }

  if (candidate.userPrompt && candidate.userPrompt.length > 0) {
    const fullPrompt = candidate.userPrompt
    const minimalWithSuffix: Extract<AgentEvent, { type: 'turn.started' }> = {
      ...candidate,
      userPrompt: TRUNCATED_PROMPT_SUFFIX.trimStart()
    }
    if (measure(minimalWithSuffix) <= budget.maxEnvelopeBytes) {
      let lo = 0
      let hi = fullPrompt.length
      let best: Extract<AgentEvent, { type: 'turn.started' }> = minimalWithSuffix
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        const prefix = safeUtf16Prefix(fullPrompt, mid)
        const nextText =
          prefix.length > 0
            ? `${prefix}${TRUNCATED_PROMPT_SUFFIX}`
            : TRUNCATED_PROMPT_SUFFIX.trimStart()
        const trial: Extract<AgentEvent, { type: 'turn.started' }> = {
          ...candidate,
          userPrompt: nextText
        }
        if (measure(trial) <= budget.maxEnvelopeBytes) {
          best = trial
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      return best
    }
  }

  return undefined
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
      const change = event.agentSwitch
      if (change !== undefined && (!object(change) || !id(change.from) || !id(change.to) || event.status !== 'dormant')) return false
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
        (notice === undefined || isValidWorkerNotice(notice))
    }
    case 'message.delta':
      return (event.card === undefined || (event.role === 'assistant' && validCard(event.card))) &&
        optionalText(event.answered) && id(event.turnId) && id(event.messageId) && text(event.delta) &&
        oneOf(event.role, 'assistant', 'thinking', 'system')
    case 'tool.started':
      return id(event.turnId) && id(event.toolCallId) && text(event.toolName) &&
        (event.toolKind === undefined || text(event.toolKind)) && 'input' in event
    case 'tool.finished':
      return id(event.turnId) && id(event.toolCallId) && typeof event.ok === 'boolean' &&
        (event.subagents === undefined || isSubagentUpdates(event.subagents)) &&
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

function validCard(card: unknown): boolean {
  return object(card) && id(card.requestId) && oneOf(card.delivery, 'sync', 'async') &&
    Array.isArray(card.questions) && card.questions.length > 0 &&
    card.questions.every(q => object(q) && id(q.id) && id(q.question) && optionalText(q.header) &&
      (q.multiSelect === undefined || typeof q.multiSelect === 'boolean') &&
      (q.options === undefined || (Array.isArray(q.options) && q.options.every(
        (o: unknown) => object(o) && id(o.label) && optionalText(o.description)))))
}

export function isAgentQuestionReply(value: unknown): value is import('./agent-events.js').AgentQuestionReply {
  return object(value) && id(value.turnId) && id(value.requestId) &&
    oneOf(value.delivery, 'sync', 'async') && Array.isArray(value.answers) && value.answers.length > 0 &&
    value.answers.every(row => Array.isArray(row) && row.length > 0 && row.every(id))
}
