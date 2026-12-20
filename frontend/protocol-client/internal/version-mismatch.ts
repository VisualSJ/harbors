import { WS_CLOSE_CODES } from '@harbor/contracts'

const VERSION_MISMATCH_PATTERNS: readonly RegExp[] = [
  /unsupported\s+protocol\s*version/i,
  /protocol\s+mismatch/i,
  /transcript\s*version/i,
  /incompatible\b.*\be2ee\b/i,
  /(?:^|\b)(?:code\s*:?\s*|closed\s*\()4002\b/i
]

/**
 * Detects frontend/host protocol or E2EE transcript version mismatch errors
 * across RPC hello failures, E2EE handshake failures, and WS close code 4002.
 */
export function isProtocolVersionMismatchError(
  message?: string | null,
  closeCode?: number
): boolean {
  if (closeCode === WS_CLOSE_CODES.PROTOCOL_ERROR) {
    return true
  }
  if (!message) return false
  const trimmed = message.trim()
  if (!trimmed) return false
  if (trimmed === String(WS_CLOSE_CODES.PROTOCOL_ERROR)) return true
  return VERSION_MISMATCH_PATTERNS.some((pattern) => pattern.test(trimmed))
}
