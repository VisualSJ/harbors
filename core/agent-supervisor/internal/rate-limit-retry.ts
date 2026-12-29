import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentKind,
  AgentQuotaSnapshot,
  ResolvedChatAttachment,
  Result,
  SessionId,
  SessionRecord,
  TurnId,
  WorkspaceId
} from '@harbor/contracts'
import type { RateLimitRetryOptions, RecordEventOptions } from './types.js'

export type { RateLimitRetryOptions } from './types.js'

export const DEFAULT_RATE_LIMIT_MAX_ATTEMPTS = 4
export const DEFAULT_RATE_LIMIT_BACKOFF_STEPS_MS = [5_000, 15_000, 40_000, 60_000] as const
export const DEFAULT_RATE_LIMIT_MAX_WAIT_MS = 180_000
export const DEFAULT_RATE_LIMIT_EXPLICIT_BUFFER_MS = 1_500
export const DEFAULT_RATE_LIMIT_JITTER_RANGE = 0.2
export const RATE_LIMIT_CONTINUE_PROMPT =
  'Continue from where you left off without repeating completed work.'

export type RateLimitClassification =
  | {
      readonly kind: 'other'
    }
  | {
      readonly kind: 'quota_exhausted'
      readonly waitMs?: number
      readonly resetsAtMs?: number
    }
  | {
      readonly kind: 'retryable_rate_limit'
      readonly explicitWaitMs?: number
    }

const HARD_QUOTA_PATTERNS: readonly RegExp[] = [
  /\binsufficient[_ -]?quota\b/i,
  /\bexceeded your current quota\b/i,
  /\bbilling[_ -]+hard[_ -]+limit\b/i,
  /\bspend[_ -]?control[_ -]?reached\b/i,
  /\bcredit balance is too low\b/i,
  /\b(?:out of|insufficient)\s+credits\b/i,
  /\boverage unavailable\b/i,
  /\b(?:monthly|weekly|daily|plan|subscription|account)[_ -]+(?:usage|quota|spend)[_ -]*limit\b/i,
  /\busage[_ -]?limit(?:[_ -]?(?:reached|exceeded))?\b/i,
  /\bplan[_ -]?limit(?:[_ -]?(?:reached|exceeded))?\b/i
]

const TRANSIENT_RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s([{:="'])429(?:$|[\s)\]},;:"'])/,
  /\bHTTP(?:\/\d(?:\.\d)?)?\s+(?:429|529)\b/i,
  /\b(?:status|error)(?:\s+code)?[:=\s]+(?:429|529)\b/i,
  /\btoo many requests\b/i,
  /\brate[_ -]?limit(?:ed|s|ing|[_ -]?(?:error|exceeded|reached))?\b/i,
  /\bresource[_ -]?exhausted\b/i,
  /\boverloaded(?:[_ -]?error)?\b/i,
  /\b529\b.*?\b(?:overload|overloaded|unavailable|busy)\b/i,
  /\bthrottl(?:ed|ing|e|ingException)\b/i,
  /\bquota[_ -]?exceeded\b/i,
  /\b(?:requests?|tokens?)\s+per\s+(?:second|minute|hour)\b/i,
  /\b(?:RPM|TPM|RPS)\s+limit\b/i
]

function unitMultiplierMs(rawUnit: string | undefined, defaultUnit: 's' | 'ms' = 's'): number {
  const unit = (rawUnit ?? defaultUnit).trim().toLowerCase()
  if (unit === 'ms' || unit.startsWith('millisecond')) return 1
  if (unit === 's' || unit.startsWith('sec')) return 1_000
  if (unit === 'm' || unit.startsWith('min')) return 60_000
  if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour')) return 3_600_000
  if (unit === 'd' || unit.startsWith('day')) return 86_400_000
  return defaultUnit === 'ms' ? 1 : 1_000
}

function parseDurationExpressionMs(expr: string): number | undefined {
  const tokenRe =
    /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi
  let totalMs = 0
  let matched = false
  for (const match of expr.matchAll(tokenRe)) {
    const num = Number(match[1])
    if (!Number.isFinite(num) || num < 0) continue
    totalMs += num * unitMultiplierMs(match[2])
    matched = true
  }
  return matched ? Math.round(totalMs) : undefined
}

export function parseExplicitWaitMs(
  errorMessage: string | undefined,
  nowMs: number = Date.now()
): number | undefined {
  const text = errorMessage?.trim()
  if (!text) return undefined

  // 1. Structured JSON retryDelay (e.g. Google/gRPC RetryInfo: "retryDelay": "28.5s" or {"retryDelay":"1500ms"})
  const retryDelayJson = /"?retry[_]?delay"?\s*[:=]\s*"?(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)"?/i.exec(
    text
  )
  if (retryDelayJson) {
    const val = Number(retryDelayJson[1])
    if (Number.isFinite(val) && val >= 0) {
      return Math.round(val * unitMultiplierMs(retryDelayJson[2]))
    }
  }

  // 2. Compound duration phrases: "retry after 28s", "try again in 1m 30s", "resets in 2m", "wait 45 seconds"
  const phraseRe =
    /\b(?:retry(?:[-_ ]?after)?|try\s+again|resets?|available|wait)\s*(?:in|after|[:=])\s*((?:\d+(?:\.\d+)?\s*(?:milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*(?:and\s*)?)+)/i
  const phraseMatch = phraseRe.exec(text)
  if (phraseMatch?.[1]) {
    const parsed = parseDurationExpressionMs(phraseMatch[1])
    if (parsed !== undefined) return parsed
  }

  // 3. Direct "wait 12s" without "in/after"
  const waitDirect =
    /\b(?:please\s+)?wait\s+(\d+(?:\.\d+)?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/i.exec(
      text
    )
  if (waitDirect) {
    const val = Number(waitDirect[1])
    if (Number.isFinite(val) && val >= 0) {
      return Math.round(val * unitMultiplierMs(waitDirect[2]))
    }
  }

  // 4. Bare HTTP Retry-After header style (defaults to seconds when unit is omitted, e.g. "Retry-After: 28")
  const bareRetryAfter = /\bretry-after\s*[:=]\s*"?(\d+(?:\.\d+)?)"?(?!\s*[a-zA-Z])/i.exec(text)
  if (bareRetryAfter) {
    const val = Number(bareRetryAfter[1])
    if (Number.isFinite(val) && val >= 0) {
      return Math.round(val * 1_000)
    }
  }

  // 5. Explicit ISO-8601 timestamp after "resets at" / "try again at" / "retry after"
  const isoMatch =
    /\b(?:resets?|try\s+again|retry(?:[-_ ]?after)?|available)\s*(?:at|after|[:=])\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(
      text
    )
  if (isoMatch?.[1]) {
    const targetMs = Date.parse(isoMatch[1])
    if (Number.isFinite(targetMs)) {
      return Math.max(0, Math.round(targetMs - nowMs))
    }
  }

  return undefined
}

export function extractExhaustedQuotaReset(
  snapshot: AgentQuotaSnapshot | undefined,
  nowMs: number
): { readonly waitMs: number; readonly resetsAtMs: number } | undefined {
  if (!snapshot || snapshot.status !== 'available' || snapshot.windows.length === 0) {
    return undefined
  }
  let maxResetsAtMs: number | undefined
  for (const win of snapshot.windows) {
    const isExhausted =
      win.state === 'exhausted' ||
      (typeof win.remainingPercent === 'number' && win.remainingPercent <= 0)
    if (!isExhausted) continue
    if (typeof win.resetsAtMs === 'number' && Number.isFinite(win.resetsAtMs) && win.resetsAtMs > nowMs) {
      if (maxResetsAtMs === undefined || win.resetsAtMs > maxResetsAtMs) {
        maxResetsAtMs = win.resetsAtMs
      }
    }
  }
  if (maxResetsAtMs === undefined) return undefined
  return {
    resetsAtMs: maxResetsAtMs,
    waitMs: Math.max(0, Math.round(maxResetsAtMs - nowMs))
  }
}

export function classifyRateLimitFailure(input: {
  readonly errorMessage: string | undefined
  readonly quotaSnapshot?: AgentQuotaSnapshot
  readonly nowMs?: number
  readonly maxWaitMs?: number
}): RateLimitClassification {
  const text = input.errorMessage?.trim()
  if (!text) return { kind: 'other' }

  const nowMs = input.nowMs ?? Date.now()
  const maxWaitMs = input.maxWaitMs ?? DEFAULT_RATE_LIMIT_MAX_WAIT_MS
  const isHardQuota = HARD_QUOTA_PATTERNS.some((re) => re.test(text))
  const isTransientSignal = TRANSIENT_RATE_LIMIT_PATTERNS.some((re) => re.test(text))

  if (!isHardQuota && !isTransientSignal) {
    return { kind: 'other' }
  }

  const parsedTextWaitMs = parseExplicitWaitMs(text, nowMs)
  const quotaReset = extractExhaustedQuotaReset(input.quotaSnapshot, nowMs)

  if (isHardQuota) {
    const waitMs =
      parsedTextWaitMs !== undefined && quotaReset !== undefined
        ? Math.max(parsedTextWaitMs, quotaReset.waitMs)
        : (parsedTextWaitMs ?? quotaReset?.waitMs)
    const resetsAtMs =
      quotaReset?.resetsAtMs ??
      (parsedTextWaitMs !== undefined ? nowMs + parsedTextWaitMs : undefined)
    return {
      kind: 'quota_exhausted',
      ...(waitMs !== undefined ? { waitMs } : {}),
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {})
    }
  }

  const effectiveWaitMs =
    parsedTextWaitMs !== undefined && quotaReset !== undefined
      ? Math.max(parsedTextWaitMs, quotaReset.waitMs)
      : (parsedTextWaitMs ?? quotaReset?.waitMs)

  if (effectiveWaitMs !== undefined && effectiveWaitMs > maxWaitMs) {
    const resetsAtMs =
      quotaReset && quotaReset.waitMs >= effectiveWaitMs
        ? quotaReset.resetsAtMs
        : nowMs + effectiveWaitMs
    return {
      kind: 'quota_exhausted',
      waitMs: effectiveWaitMs,
      resetsAtMs
    }
  }

  return {
    kind: 'retryable_rate_limit',
    ...(effectiveWaitMs !== undefined ? { explicitWaitMs: effectiveWaitMs } : {})
  }
}

export function computeRateLimitRetryDelayMs(
  attempt: number,
  explicitWaitMs: number | undefined,
  options?: Pick<
    RateLimitRetryOptions,
    'backoffStepsMs' | 'explicitBufferMs' | 'jitterRange' | 'random'
  >
): number {
  const explicitBufferMs = Math.max(
    0,
    options?.explicitBufferMs ?? DEFAULT_RATE_LIMIT_EXPLICIT_BUFFER_MS
  )
  if (explicitWaitMs !== undefined && Number.isFinite(explicitWaitMs) && explicitWaitMs >= 0) {
    return Math.max(1, Math.round(explicitWaitMs) + explicitBufferMs)
  }

  const steps =
    options?.backoffStepsMs && options.backoffStepsMs.length > 0
      ? options.backoffStepsMs
      : DEFAULT_RATE_LIMIT_BACKOFF_STEPS_MS
  const idx = Math.max(0, Math.min(attempt - 1, steps.length - 1))
  const baseMs = Math.max(1, steps[idx]!)
  const jitterRange = Math.max(
    0,
    Math.min(0.95, options?.jitterRange ?? DEFAULT_RATE_LIMIT_JITTER_RANGE)
  )
  const randFn = options?.random ?? Math.random
  const rawRand = randFn()
  const clampedRand = Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) : 0.5
  const factor = 1 - jitterRange + clampedRand * (2 * jitterRange)
  return Math.max(1, Math.round(baseMs * factor))
}

export function enrichQuotaExhaustedMessage(
  errorMessage: string | undefined,
  resetsAtMs: number | undefined,
  nowMs: number = Date.now()
): string | undefined {
  if (!errorMessage) return errorMessage
  if (resetsAtMs === undefined || !Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) {
    return errorMessage
  }
  if (parseExplicitWaitMs(errorMessage, nowMs) !== undefined || /\bresets?\s+(?:at|in)\b/i.test(errorMessage)) {
    return errorMessage
  }
  return `${errorMessage} (quota resets at ${new Date(resetsAtMs).toISOString()})`
}

export interface PendingTurnSubmission {
  readonly content: string
  readonly attachments?: readonly ResolvedChatAttachment[]
  readonly readOnly?: boolean
  readonly workerContext?: string
}

export interface ActiveTurnRetryTrack {
  canonicalTurnId: TurnId
  currentHopTurnId: TurnId
  originalContent?: string
  attachments?: readonly ResolvedChatAttachment[]
  readOnly?: boolean
  workerContext?: string
  hadSubstantiveProgress: boolean
  progressSinceAttempt: boolean
  consecutiveAttempts: number
  totalHops: number
  phase: 'running' | 'waiting_timer' | 'launching_hop'
  lastErrorMessage?: string
  timer?: ReturnType<typeof setTimeout>
}

export type RetryInterceptOutcome =
  | { readonly action: 'pass'; readonly event?: AgentEvent }
  | { readonly action: 'suppress' }
  | { readonly action: 'replace'; readonly event: AgentEvent }

export interface RateLimitRetryCoordinatorDeps {
  readonly options?: RateLimitRetryOptions
  readonly peekQuota: (agentKind: AgentKind) => AgentQuotaSnapshot | undefined
  readonly refreshQuotaAsync: (agentKind: AgentKind | null | undefined) => void
  readonly hasActiveHandle: (sessionId: SessionId) => boolean
  readonly canResume: (session: SessionRecord) => boolean
  readonly detachActiveHandle: (sessionId: SessionId) => void
  readonly isDisposed: () => boolean
  readonly executeRetrySend: (input: {
    readonly sessionId: SessionId
    readonly workspaceId: WorkspaceId
    readonly track: ActiveTurnRetryTrack
    readonly content: string
    readonly attachments?: readonly ResolvedChatAttachment[]
    readonly readOnly?: boolean
    readonly workerContext?: string
  }) => Promise<Result<void>>
  readonly recordEvent: (
    sessionId: SessionId,
    workspaceId: WorkspaceId,
    event: AgentEvent,
    options?: RecordEventOptions
  ) => Result<AgentEventEnvelope | null>
}

interface InternalRetryTrack extends ActiveTurnRetryTrack {
  readonly workspaceId: WorkspaceId
}

export interface RateLimitRetryCoordinator {
  prepareSubmission(sessionId: SessionId, submission: PendingTurnSubmission): void
  cancelPendingSubmission(sessionId: SessionId): void
  hasPendingRetry(sessionId: SessionId): boolean
  isWaitingOrLaunching(sessionId: SessionId): boolean
  interruptRetry(
    sessionId: SessionId
  ): { readonly canonicalTurnId: TurnId; readonly workspaceId: WorkspaceId; readonly wasLaunching: boolean } | undefined
  cancelForStop(
    sessionId: SessionId
  ): { readonly canonicalTurnId: TurnId; readonly workspaceId: WorkspaceId } | undefined
  onBeforeRecord(
    sessionId: SessionId,
    workspaceId: WorkspaceId,
    currentSession: SessionRecord,
    rawEvent: AgentEvent,
    options: RecordEventOptions
  ): RetryInterceptOutcome
  forgetSession(sessionId: SessionId): void
  clear(): void
}

export function createRateLimitRetryCoordinator(
  deps: RateLimitRetryCoordinatorDeps
): RateLimitRetryCoordinator {
  const cfg = deps.options
  const maxAttempts = Math.max(0, Math.floor(cfg?.maxAttempts ?? DEFAULT_RATE_LIMIT_MAX_ATTEMPTS))
  const maxWaitMs = Math.max(1_000, cfg?.maxWaitMs ?? DEFAULT_RATE_LIMIT_MAX_WAIT_MS)
  const now = cfg?.now ?? Date.now

  const pendingSubmissions = new Map<SessionId, PendingTurnSubmission>()
  const tracks = new Map<SessionId, InternalRetryTrack>()

  function clearTrackTimer(track: InternalRetryTrack | undefined): void {
    if (track?.timer !== undefined) {
      clearTimeout(track.timer)
      track.timer = undefined
    }
  }

  function finalizeRetryFailure(
    sessionId: SessionId,
    workspaceId: WorkspaceId,
    track: InternalRetryTrack,
    extraReason?: string
  ): void {
    clearTrackTimer(track)
    if (tracks.get(sessionId) === track) {
      tracks.delete(sessionId)
    }
    if (deps.isDisposed()) return
    const baseMsg = track.lastErrorMessage?.trim()
    const errorMessage =
      baseMsg && extraReason && !baseMsg.includes(extraReason)
        ? `${baseMsg} (${extraReason})`
        : (baseMsg || extraReason || 'Rate-limited retry failed')
    deps.recordEvent(
      sessionId,
      workspaceId,
      {
        type: 'turn.finished',
        turnId: track.canonicalTurnId,
        outcome: 'failed',
        errorMessage
      },
      { bypassRetry: true }
    )
  }

  function scheduleTimer(
    sessionId: SessionId,
    workspaceId: WorkspaceId,
    track: InternalRetryTrack,
    delayMs: number
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      track.timer = undefined
      if (deps.isDisposed() || tracks.get(sessionId) !== track || track.phase !== 'waiting_timer') {
        return
      }
      const useContinue = track.hadSubstantiveProgress
      const content = useContinue ? RATE_LIMIT_CONTINUE_PROMPT : (track.originalContent ?? '')
      const attachments = useContinue ? undefined : track.attachments
      const workerContext = useContinue ? undefined : track.workerContext

      void deps
        .executeRetrySend({
          sessionId,
          workspaceId,
          track,
          content,
          attachments,
          readOnly: track.readOnly,
          workerContext
        })
        .then((res) => {
          if (!res.ok && tracks.get(sessionId) === track) {
            finalizeRetryFailure(sessionId, workspaceId, track, res.error.message)
          }
        })
        .catch((cause) => {
          if (tracks.get(sessionId) === track) {
            finalizeRetryFailure(
              sessionId,
              workspaceId,
              track,
              cause instanceof Error ? cause.message : String(cause)
            )
          }
        })
    }, delayMs)
    timer.unref?.()
    return timer
  }

  return {
    prepareSubmission(sessionId, submission) {
      pendingSubmissions.set(sessionId, submission)
    },

    cancelPendingSubmission(sessionId) {
      pendingSubmissions.delete(sessionId)
    },

    hasPendingRetry(sessionId) {
      const track = tracks.get(sessionId)
      return Boolean(track && (track.phase === 'waiting_timer' || track.phase === 'launching_hop'))
    },

    isWaitingOrLaunching(sessionId) {
      const track = tracks.get(sessionId)
      return Boolean(track && (track.phase === 'waiting_timer' || track.phase === 'launching_hop'))
    },

    interruptRetry(sessionId) {
      const track = tracks.get(sessionId)
      if (!track || (track.phase !== 'waiting_timer' && track.phase !== 'launching_hop')) {
        return undefined
      }
      const wasLaunching = track.phase === 'launching_hop'
      clearTrackTimer(track)
      tracks.delete(sessionId)
      pendingSubmissions.delete(sessionId)
      return {
        canonicalTurnId: track.canonicalTurnId,
        workspaceId: track.workspaceId,
        wasLaunching
      }
    },

    cancelForStop(sessionId) {
      const track = tracks.get(sessionId)
      pendingSubmissions.delete(sessionId)
      if (!track) return undefined
      const wasWaiting = track.phase === 'waiting_timer' || track.phase === 'launching_hop'
      clearTrackTimer(track)
      tracks.delete(sessionId)
      return wasWaiting
        ? { canonicalTurnId: track.canonicalTurnId, workspaceId: track.workspaceId }
        : undefined
    },

    onBeforeRecord(sessionId, workspaceId, currentSession, rawEvent, options) {
      if (options.bypassRetry || currentSession.agentMode !== 'structured') {
        return { action: 'pass' }
      }

      const track = tracks.get(sessionId)

      if (rawEvent.type === 'turn.started') {
        if (track && track.phase === 'launching_hop') {
          track.currentHopTurnId = rawEvent.turnId
          track.phase = 'running'
          return {
            action: 'replace',
            event: { type: 'session.status', status: 'running' }
          }
        }
        clearTrackTimer(track)
        const sub = pendingSubmissions.get(sessionId)
        pendingSubmissions.delete(sessionId)
        tracks.set(sessionId, {
          workspaceId,
          canonicalTurnId: rawEvent.turnId,
          currentHopTurnId: rawEvent.turnId,
          originalContent: sub?.content ?? rawEvent.userPrompt,
          attachments: sub?.attachments,
          readOnly: sub?.readOnly,
          workerContext: sub?.workerContext,
          hadSubstantiveProgress: false,
          progressSinceAttempt: false,
          consecutiveAttempts: 0,
          totalHops: 0,
          phase: 'running'
        })
        return { action: 'pass' }
      }

      if (!track) {
        return { action: 'pass' }
      }

      const isExitEvent =
        (rawEvent.type === 'agent.exited' && rawEvent.confirmed) ||
        (rawEvent.type === 'session.status' && rawEvent.status === 'exited')

      if (track.phase === 'waiting_timer' || track.phase === 'launching_hop') {
        if (
          rawEvent.type === 'session.status' &&
          !rawEvent.retry &&
          (rawEvent.status === 'error' || rawEvent.status === 'idle')
        ) {
          return { action: 'suppress' }
        }
        if (isExitEvent) {
          if (!options.permanentExit && deps.canResume(currentSession)) {
            deps.detachActiveHandle(sessionId)
            return { action: 'suppress' }
          }
          clearTrackTimer(track)
          tracks.delete(sessionId)
          deps.recordEvent(
            sessionId,
            workspaceId,
            {
              type: 'turn.finished',
              turnId: track.canonicalTurnId,
              outcome: 'failed',
              ...(track.lastErrorMessage ? { errorMessage: track.lastErrorMessage } : {})
            },
            { bypassRetry: true }
          )
          return { action: 'pass' }
        }
        return { action: 'pass' }
      }

      // track.phase === 'running'
      let ev: AgentEvent = rawEvent
      if (
        track.totalHops > 0 &&
        'turnId' in ev &&
        ev.turnId !== undefined &&
        ev.turnId === track.currentHopTurnId
      ) {
        ev = { ...ev, turnId: track.canonicalTurnId }
        if (ev.type === 'message.delta') {
          ev = { ...ev, messageId: `retry${track.totalHops}:${ev.messageId}` }
        }
      }

      if (
        ev.type === 'tool.started' ||
        ev.type === 'tool.finished' ||
        (ev.type === 'message.delta' && ev.role === 'assistant' && ev.delta.trim().length > 0)
      ) {
        track.hadSubstantiveProgress = true
        track.progressSinceAttempt = true
      }

      if (ev.type === 'turn.finished') {
        if (ev.turnId !== track.canonicalTurnId) return { action: 'pass', event: ev }
        if (ev.outcome !== 'failed' || cfg?.enabled === false) {
          clearTrackTimer(track)
          tracks.delete(sessionId)
          return { action: 'pass', event: ev }
        }

        const nowMs = now()
        const quotaSnapshot = currentSession.agentKind
          ? deps.peekQuota(currentSession.agentKind)
          : undefined
        const classification = classifyRateLimitFailure({
          errorMessage: ev.errorMessage,
          quotaSnapshot,
          nowMs,
          maxWaitMs
        })

        if (classification.kind === 'quota_exhausted') {
          deps.refreshQuotaAsync(currentSession.agentKind)
          clearTrackTimer(track)
          tracks.delete(sessionId)
          const enriched = enrichQuotaExhaustedMessage(
            ev.errorMessage,
            classification.resetsAtMs,
            nowMs
          )
          return {
            action: 'pass',
            event: enriched && enriched !== ev.errorMessage ? { ...ev, errorMessage: enriched } : ev
          }
        }

        if (classification.kind === 'retryable_rate_limit') {
          deps.refreshQuotaAsync(currentSession.agentKind)
          if (track.progressSinceAttempt) {
            track.consecutiveAttempts = 0
          }
          const hasPrompt =
            track.hadSubstantiveProgress ||
            Boolean(track.originalContent && track.originalContent.length > 0) ||
            Boolean(track.attachments && track.attachments.length > 0)
          const canSendNext = deps.hasActiveHandle(sessionId) || deps.canResume(currentSession)

          if (hasPrompt && canSendNext && track.consecutiveAttempts < maxAttempts) {
            track.consecutiveAttempts += 1
            track.progressSinceAttempt = false
            track.phase = 'waiting_timer'
            track.lastErrorMessage = ev.errorMessage
            const attempt = track.consecutiveAttempts
            const delayMs = computeRateLimitRetryDelayMs(attempt, classification.explicitWaitMs, cfg)
            const retryAtMs = nowMs + delayMs
            clearTrackTimer(track)
            track.timer = scheduleTimer(sessionId, workspaceId, track, delayMs)
            const reason = ev.errorMessage ?? 'Rate limited (429)'
            return {
              action: 'replace',
              event: {
                type: 'session.status',
                status: 'running',
                reason,
                retry: {
                  turnId: track.canonicalTurnId,
                  attempt,
                  maxAttempts,
                  delayMs,
                  retryAtMs,
                  ...(ev.errorMessage ? { reason: ev.errorMessage } : {})
                }
              }
            }
          }
        }

        clearTrackTimer(track)
        tracks.delete(sessionId)
        return { action: 'pass', event: ev }
      }

      if (
        isExitEvent ||
        (ev.type === 'session.status' && ev.status === 'dormant')
      ) {
        clearTrackTimer(track)
        tracks.delete(sessionId)
      }

      return { action: 'pass', event: ev }
    },

    forgetSession(sessionId) {
      pendingSubmissions.delete(sessionId)
      const track = tracks.get(sessionId)
      clearTrackTimer(track)
      tracks.delete(sessionId)
    },

    clear() {
      pendingSubmissions.clear()
      for (const track of tracks.values()) {
        clearTrackTimer(track)
      }
      tracks.clear()
    }
  }
}
