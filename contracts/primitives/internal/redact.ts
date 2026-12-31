/** Best-effort masking for visible text shared between sessions. */
export function redactSharedText(text: string) {
  return text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[REDACTED]')
    .replace(/(bearer\s+|(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}/g, '[REDACTED]')
}
