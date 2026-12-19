import { hostKey, onHostId, resourceHost } from '@harbor/contracts'

const references = [
  'workspaceId',
  'sessionId',
  'botId',
  'assigneeBotId',
  'mainSessionId',
  'createdBySessionId',
  'createdByBotId',
  'sideOfSessionId',
  'workerSessionId',
  'parentSessionId'
]

export function targetHost(params: unknown) {
  if (!params || typeof params !== 'object') return ''
  for (const field of references) {
    const id = (params as Record<string, unknown>)[field]
    if (typeof id === 'string' && resourceHost(id)) return resourceHost(id)
  }
  return ''
}

export function hostParams(host: string, params: unknown) {
  const result = { ...(params as Record<string, unknown>) }
  for (const field of references) {
    const id = result[field]
    if (typeof id === 'string') result[field] = onHostId(host, id)
  }
  if (result.fields && typeof result.fields === 'object') {
    const fields = { ...(result.fields as Record<string, unknown>) }
    for (const field of references) {
      const id = fields[field]
      if (typeof id === 'string') fields[field] = onHostId(host, id)
    }
    if (Array.isArray(fields.sessionIds)) {
      fields.sessionIds = fields.sessionIds.map((id) => onHostId(host, String(id)))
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
    if (typeof id === 'string') row[field] = hostKey(host, id)
  }
  if (Array.isArray(row.sessionIds)) {
    row.sessionIds = row.sessionIds.map((id) => hostKey(host, String(id)))
  }
  if (row.sessionMirrors && typeof row.sessionMirrors === 'object') {
    row.sessionMirrors = Object.fromEntries(
      Object.entries(row.sessionMirrors as Record<string, unknown>).map(([k, v]) => [hostKey(host, k), v])
    )
  }
  for (const field of [
    'execution',
    'dispatch',
    'session',
    'bot',
    'workspace',
    'events',
    'pendingApprovals',
    'snapshot',
    'control',
    'page'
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
