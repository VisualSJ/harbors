import { RPC_METHOD, RPC_POLICIES, hostKey, onHostId, resourceHost } from '@harbor/contracts'

// Same UUID format as the tab layout key. Legacy protocol clients may omit it.
export function validWorkbenchBootId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
}

const references = [
  'workspaceId',
  'sessionId',
  'botId',
  'assigneeBotId',
  'launchSessionId',
  'mainSessionId',
  'createdBySessionId',
  'createdByBotId',
  'sideOfSessionId',
  'workerSessionId',
  'parentSessionId'
]

const localLedgerMethods = new Set(['task.list', 'task.change'])

function paramOnHost(host: string, id: string, allowCrossHost: boolean) {
  return allowCrossHost && Boolean(resourceHost(id)) && resourceHost(id) !== host
    ? id
    : onHostId(host, id)
}

function qualifyOnHost(host: string, id: string) {
  return resourceHost(id) ? id : hostKey(host, id)
}

export function targetHost(params: unknown, method = '') {
  if (localLedgerMethods.has(method) || !params || typeof params !== 'object') return ''
  for (const field of references) {
    const id = (params as Record<string, unknown>)[field]
    if (typeof id === 'string' && resourceHost(id)) return resourceHost(id)
  }
  return ''
}

// Only called on the normalized inner parameters from callHost. Keep the
// cursor and size constraints aligned with the server's agent-history parser.
export function isRoutedHistoryRead(host: string, method: string, params: Record<string, unknown>) {
  if (method !== RPC_METHOD.AGENT_HISTORY && method !== RPC_METHOD.AGENT_SUBSCRIBE) return false
  if (!RPC_POLICIES[method].readonly || !/^[a-f0-9]{64}$/.test(host)) return false
  const { sessionId, beforeSeq, afterSeq, throughSeq } = params
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId === 'all' || sessionId.startsWith('@')) return false
  if (beforeSeq !== undefined && afterSeq !== undefined) return false
  if (method === RPC_METHOD.AGENT_SUBSCRIBE && (beforeSeq !== undefined || throughSeq !== undefined)) return false
  return Object.entries(params).every(([key, value]) => {
    if (key === 'sessionId') return true
    if (key === 'paged') return typeof value === 'boolean'
    if (!['beforeSeq', 'afterSeq', 'throughSeq', 'limit', 'maxBytes'].includes(key)) return false
    const min = key === 'limit' || key === 'maxBytes' ? 1 : 0
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
  })
}

export function hostParams(host: string, params: unknown, method = '') {
  const allowCrossHost = method === 'task.change'
  const result = { ...(params as Record<string, unknown>) }
  for (const field of references) {
    const id = result[field]
    if (typeof id === 'string') result[field] = paramOnHost(host, id, allowCrossHost)
  }
  if (result.fields && typeof result.fields === 'object') {
    const fields = { ...(result.fields as Record<string, unknown>) }
    for (const field of references) {
      const id = fields[field]
      if (typeof id === 'string') fields[field] = paramOnHost(host, id, allowCrossHost)
    }
    if (Array.isArray(fields.sessionIds)) {
      fields.sessionIds = fields.sessionIds.map((id) => paramOnHost(host, String(id), allowCrossHost))
    }
    if (fields.sessionRefs && typeof fields.sessionRefs === 'object') {
      fields.sessionRefs = Object.fromEntries(
        Object.entries(fields.sessionRefs as Record<string, unknown>).map(([k, v]) => [
          paramOnHost(host, k, allowCrossHost),
          v
        ])
      )
    }
    result.fields = fields
  }
  return result
}

// Only qualify resource references. Message bodies, tool arguments, and user text stay opaque.
export function hostReply(host: string, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((row) => hostReply(host, row))
  if (!value || typeof value !== 'object') return value
  const row = { ...(value as Record<string, unknown>) }
  for (const field of references) {
    const id = row[field]
    if (typeof id === 'string') row[field] = qualifyOnHost(host, id)
  }
  if (Array.isArray(row.sessionIds)) {
    row.sessionIds = row.sessionIds.map((id) => qualifyOnHost(host, String(id)))
  }
  for (const mapField of ['sessionMirrors', 'sessionRefs'] as const) {
    if (row[mapField] && typeof row[mapField] === 'object') {
      row[mapField] = Object.fromEntries(
        Object.entries(row[mapField] as Record<string, unknown>).map(([k, v]) => [qualifyOnHost(host, k), v])
      )
    }
  }
  for (const field of [
    'execution',
    'dispatch',
    'session',
    'bot',
    'workspace',
    'events',
    'pendingApprovals',
    'runs',
    'snapshot',
    'control',
    'page',
    'queue'
  ]) {
    if (row[field] && typeof row[field] === 'object') row[field] = hostReply(host, row[field])
  }
  return row
}

export function ptyBase64(data: Uint8Array | string) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  let value = ''
  for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(value)
}
