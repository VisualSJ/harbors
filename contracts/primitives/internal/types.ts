export type SessionId = string
export type WorkspaceId = string
export type BotId = string
export type TurnId = string
export type RequestId = string

export type AgentKind = 'antigravity' | 'codex' | 'claude' | 'acp' | 'generic' | (string & {})
export type AgentMode = 'structured' | 'pty' | 'none'

export type Result<T, E = HarborError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E }

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value }
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error }
}

export type HarborErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'BOT_MEMORY_CONFLICT'
  | 'FENCE_MISMATCH'
  | 'UNSAFE_PATH'
  | 'BACKPRESSURE'
  | 'TIMEOUT'
  | 'OUTCOME_UNKNOWN'
  | 'CANCELLED'
  | 'UNAVAILABLE'
  | 'INTERNAL'

export interface HarborError {
  readonly code: HarborErrorCode
  readonly message: string
  readonly details?: Record<string, unknown>
}

export function createHarborError(
  code: HarborErrorCode,
  message: string,
  details?: Record<string, unknown>
): HarborError {
  return details ? { code, message, details } : { code, message }
}

export interface TraceContext {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
}

export function createTrace(parent?: TraceContext): TraceContext {
  return parent
    ? { traceId: parent.traceId, spanId: crypto.randomUUID(), parentSpanId: parent.spanId }
    : { traceId: crypto.randomUUID(), spanId: crypto.randomUUID() }
}
