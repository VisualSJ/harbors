import { OFFICIAL_HUB_URL, OFFICIAL_HUB_WEB_URL, createHarborError, type RpcResponse } from '@harbor/contracts'

// Only management DTOs. Do not rewrite user files, terminal data or arbitrary
// node.call results. A forwarded workbench request is checked at its destination.
const omit = new Set([
  'lanInterfaces', 'lanWsUrl', 'lanPort', 'lanCanonicalHubKey', 'inviteHosts', 'lanSecret',
  'lanInviteUrl', 'officialInviteUrl', 'canonicalHubKey', 'officialCanonicalHubKey',
  'pairWebBaseUrl', 'pairWebWarning', 'pairWebUrlWarning', 'securityPersistenceWarning',
  'lastError', 'lanLastError', 'officialLastError', 'restoreError', 'warning',
  'hostAddress', 'networkId', 'networkCost', 'interfaceName', 'ip', 'address', 'relatedAddress', 'relatedPort', 'raddr', 'rport', 'sdp', 'interfaces'
])
const empty = new Set(['lanUrls', 'hosts', 'nearby'])
const endpoint = /(?:\b\d{1,3}(?:\.\d{1,3}){3}\b|::|(?:[\da-f]{1,4}:){3}|\.local\b|:\/\/)/i

export function remoteView(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(remoteView)
  if (!value || typeof value !== 'object')
    return typeof value === 'string' && endpoint.test(value) ? '' : value
  const output: Record<string, unknown> = Object.create(null)
  for (const [key, item] of Object.entries(value)) {
    if (omit.has(key)) continue
    if (key === 'port') output[key] = 0
    else if (empty.has(key)) output[key] = []
    else if (key === 'officialUrl') output[key] = item === OFFICIAL_HUB_URL ? item : ''
    else if (key === 'officialWebUrl') output[key] = item === OFFICIAL_HUB_WEB_URL || (typeof item === 'string' && /^https:\/\/[a-z2-7]{52}\.relay\.itharbors\.com$/.test(item)) ? item : ''
    else if (key === 'url' || key === 'link') {
      output[key] = typeof item === 'string' && /^https:\/\/[a-z2-7]{52}\.relay\.itharbors\.com\/?#pair=[a-f0-9]{64}\.inv_[a-f0-9]{24}\.[a-f0-9]{64}$/.test(item) ? item : ''
    } else output[key] = remoteView(item)
  }
  return output
}

export function managementView(reply: RpcResponse, local: boolean): RpcResponse {
  if (reply.error) return local ? reply : {
    id: reply.id, error: createHarborError(reply.error.code, 'Management request failed')
  }
  const result = local ? reply.result : remoteView(reply.result)
  if (result && typeof result === 'object' && 'directEnabled' in result)
    return { ...reply, result: { ...result, canEnableDirect: local } }
  return { ...reply, result }
}
