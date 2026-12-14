/** Normalizes a configured Origin entry; returns null when the entry is malformed or carries a path/slash/query/hash. */
export function normalizeAllowedOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed === 'file://' || trimmed === 'file:///') return 'file://'

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null

  if (parsed.protocol === 'file:') {
    return parsed.pathname === '/' && !parsed.host ? 'file://' : null
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if ((parsed.pathname !== '/' && parsed.pathname !== '') || trimmed.endsWith('/')) {
      return null
    }
    return parsed.origin
  }
  // Custom schemes (e.g. app://harbors) produce URL.origin === 'null' per WHATWG URL.
  if (!parsed.host || (parsed.pathname !== '' && parsed.pathname !== '/') || trimmed.endsWith('/')) {
    return null
  }
  return `${parsed.protocol}//${parsed.host.toLowerCase()}`
}

export function parseAllowedOrigins(raw: string | readonly string[]): {
  readonly origins: readonly string[]
  readonly invalid: readonly string[]
} {
  const items = typeof raw === 'string' ? raw.split(',') : raw
  const valid = new Set<string>()
  const invalid: string[] = []
  for (const item of items) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const normalized = normalizeAllowedOrigin(trimmed)
    if (!normalized) {
      invalid.push(trimmed)
      continue
    }
    valid.add(normalized)
  }
  return { origins: [...valid], invalid }
}
