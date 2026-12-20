const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_ESC_SEQ_RE = /\x1b[@-Z\\-_]/g
const BIDI_CONTROL_RE = /[\u202a-\u202e\u2066-\u2069]/g

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const PAIR_FRAGMENT_RE = /#pair=[^\s"'`<>)}\]]+/gi
const AUTH_HEADER_RE =
  /(\bauthorization\s*[:=]\s*["']?)(?:(?:bearer|basic|token|digest)\s+)?[^\r\n"',;}\]]+/gi
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{16,}\b/g
const GH_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g

const PUBLIC_KEY_KV_RE =
  /((?:["']?)(?:publicKey|public_key|peerPublicKey|initiatorPublicKey|responderPublicKey)(?:["']?)\s*[:=]\s*)(["']?)([A-Za-z0-9+/=_-]{13,})\2/gi

const SENSITIVE_KV_RE =
  /((?:["']?)(?:access_?token|refresh_?token|bearer_?token|id_?token|lan_?secret|one_?time_?secret|hub_?secret|device_?secret|private_?key|secret_?key|api[_-]?key|invite_?proof|password|passwd|secret|token)(?:["']?)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}\]]+)/gi

const PROMPT_KV_RE =
  /((?:["']?)(?:user_?prompt|system_?prompt|prompt)(?:["']?)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi

const UNPREFIXED_HEX_TOKEN_RE = /\b[0-9a-fA-F]{32,}\b/g

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:authorization|bearer|password|passwd|secret|token|access_?token|refresh_?token|bearer_?token|id_?token|lan_?secret|one_?time_?secret|hub_?secret|device_?secret|private_?key|secret_?key|api[_-]?key|invite_?proof|signature|credential|credentials)$/i

const PUBLIC_KEY_OBJECT_KEY_RE =
  /^(?:public_?key|peer_?public_?key|initiator_?public_?key|responder_?public_?key)$/i

const PROMPT_OBJECT_KEY_RE = /^(?:prompt|user_?prompt|system_?prompt)$/i

const MAX_REDACT_DEPTH = 8

/**
 * Escapes control characters (\r, \n, \0, C0/C1, bidi overrides) and ANSI
 * escape sequences so untrusted fields cannot forge JSONL lines or inject
 * terminal escape sequences.
 */
export function escapeLogControlChars(input: string): string {
  if (!input) return ''
  return input
    .replace(ANSI_OSC_RE, '[ESC]')
    .replace(ANSI_CSI_RE, '[ESC]')
    .replace(ANSI_ESC_SEQ_RE, '[ESC]')
    .replace(/\x1b/g, '\\x1b')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\0/g, '\\0')
    .replace(BIDI_CONTROL_RE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, (ch) =>
      `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`
    )
}

/**
 * Keeps only the first 12 characters of a public key as a non-secret fingerprint prefix.
 */
export function redactPublicKey(publicKey: string): string {
  const clean = escapeLogControlChars(publicKey.trim())
  if (clean.length <= 12) return clean
  return `${clean.slice(0, 12)}...[REDACTED]`
}

/**
 * Redacts known credential formats, sensitive JSON/KV fields, URL #pair secrets,
 * JWTs, unprefixed >=32-char hex tokens, and prompt bodies while preserving
 * multiline structure for documents such as MEMORY.md.
 */
export function redactSensitiveText(input: string): string {
  if (!input) return ''
  let out = input
  out = out.replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
  out = out.replace(PAIR_FRAGMENT_RE, '#pair=[REDACTED]')
  out = out.replace(AUTH_HEADER_RE, '$1[REDACTED]')
  out = out.replace(BEARER_RE, 'Bearer [REDACTED]')
  out = out.replace(JWT_RE, '[REDACTED_JWT]')
  out = out.replace(SK_KEY_RE, '[REDACTED_KEY]')
  out = out.replace(GH_TOKEN_RE, '[REDACTED_GH_TOKEN]')
  out = out.replace(GOOGLE_KEY_RE, '[REDACTED_GOOGLE_KEY]')
  out = out.replace(AWS_KEY_RE, '[REDACTED_AWS_KEY]')
  out = out.replace(PUBLIC_KEY_KV_RE, (_match, prefix: string, quote: string, value: string) => {
    return `${prefix}${quote}${value.slice(0, 12)}...[REDACTED]${quote}`
  })
  out = out.replace(SENSITIVE_KV_RE, '$1[REDACTED]')
  out = out.replace(PROMPT_KV_RE, '$1"[REDACTED_PROMPT]"')
  out = out.replace(UNPREFIXED_HEX_TOKEN_RE, '[REDACTED_HEX]')
  return out
}

/**
 * Redacts sensitive content and escapes all control/ANSI sequences so the
 * result is safe for single-line logs and JSONL fields.
 */
export function sanitizeLogLine(input: string): string {
  return escapeLogControlChars(redactSensitiveText(input))
}

/**
 * Formats an error or arbitrary console argument into a sanitized single-line string.
 */
export function sanitizeLogArg(value: unknown): string {
  if (typeof value === 'string') return sanitizeLogLine(value)
  if (value instanceof Error) {
    const name = sanitizeLogLine(value.name || 'Error')
    const msg = sanitizeLogLine(value.message || '')
    return msg ? `${name}: ${msg}` : name
  }
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  try {
    return sanitizeLogLine(JSON.stringify(redactAuditValue(value)))
  } catch {
    return '[UNSERIALIZABLE]'
  }
}

/**
 * Deeply redacts arbitrary structured audit metadata before JSONL serialization.
 */
export function redactAuditValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizeLogLine(value)
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function' || typeof value === 'symbol') return '[OMITTED]'

  if (value instanceof Uint8Array) {
    return `[REDACTED_BYTES:${value.byteLength}]`
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
  }
  if (value instanceof Error) {
    return {
      name: sanitizeLogLine(value.name || 'Error'),
      message: sanitizeLogLine(value.message || '')
    }
  }
  if (depth >= MAX_REDACT_DEPTH) {
    return '[TRUNCATED_DEPTH]'
  }
  if (typeof value !== 'object') {
    return sanitizeLogLine(String(value))
  }
  if (seen.has(value)) {
    return '[CIRCULAR]'
  }
  seen.add(value)

  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactAuditValue(item, depth + 1, seen))
    }
    const out: Record<string, unknown> = {}
    for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = sanitizeLogLine(rawKey)
      if (PUBLIC_KEY_OBJECT_KEY_RE.test(rawKey)) {
        out[safeKey] = typeof rawVal === 'string' ? redactPublicKey(rawVal) : '[REDACTED]'
      } else if (SENSITIVE_OBJECT_KEY_RE.test(rawKey)) {
        out[safeKey] = '[REDACTED]'
      } else if (PROMPT_OBJECT_KEY_RE.test(rawKey)) {
        out[safeKey] = '[REDACTED_PROMPT]'
      } else {
        out[safeKey] = redactAuditValue(rawVal, depth + 1, seen)
      }
    }
    return out
  } finally {
    seen.delete(value)
  }
}
