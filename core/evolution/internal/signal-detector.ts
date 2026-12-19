import { computeMemoryLineHash, type AgentEventEnvelope } from '@harbor/contracts'
import type { EvolutionBotState, EvolutionSignalMatch } from './types.js'

const TRANSIENT_NOISE_PATTERNS: readonly RegExp[] = [
  // Network / DNS / connectivity issues
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE)\b/i,
  /\b(?:socket hang up|network error|connection reset|connection refused|dns lookup|tls handshake|fetch failed|timed? ?out)\b/i,
  // Auth / API keys / missing env
  /\b(?:401|403|unauthorized|forbidden|invalid[_ -]?api[_ -]?key|authentication failed|permission denied for api)\b/i,
  /\b(?:missing|unset|not set)\b.{0,40}\b(?:api[_ -]?key|token|secret|env|environment variable)\b/i,
  /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GITHUB_TOKEN)\b/i,
  // Rate limits / upstream 5xx
  /\b(?:429|rate limit|too many requests|502 bad gateway|503 service unavailable|504 gateway timeout)\b/i
]

export function isTransientOrNonActionableError(text: string): boolean {
  const normalized = text.trim()
  if (!normalized) return true
  return TRANSIENT_NOISE_PATTERNS.some((pattern) => pattern.test(normalized))
}

function normalizeErrorForSignature(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/0x[0-9a-f]+/g, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\/[\w./-]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
}

export function computeFailureSignature(toolName: string, errorSummary: string): string {
  const normTool = toolName.trim().toLowerCase() || 'tool'
  const normErr = normalizeErrorForSignature(errorSummary)
  const hash = computeMemoryLineHash(`${normTool}:${normErr}`)
  return `${normTool}:${hash}`
}

export interface SignalDetectionInput {
  readonly sessionId: string
  readonly events: readonly AgentEventEnvelope[]
  readonly state: EvolutionBotState
  readonly nowMs: number
  readonly ignoreCooldown?: boolean
}

interface FailedToolObservation {
  readonly seq: number
  readonly ref: string
  readonly toolCallId: string
  readonly toolName: string
  readonly errorSummary: string
  readonly signature: string
}

/**
 * 0-Token deterministic signal detector with hard noise filtering.
 * Triggers only when:
 * 1. Consecutive >= 2 actionable `tool.finished(ok: false)` or repeated same signature; OR
 * 2. >= 2 actionable tool failures followed by final `turn.finished(outcome: 'completed')` (trial-and-recovery).
 */
export function detectEvolutionSignal(input: SignalDetectionInput): EvolutionSignalMatch | null {
  const { sessionId, events, state, nowMs, ignoreCooldown } = input
  if (events.length === 0) return null

  const toolNameByCallId = new Map<string, string>()
  let sawInterrupted = false
  let sawUserDeniedApproval = false
  let finalOutcome: 'completed' | 'interrupted' | 'failed' | undefined

  const actionableFailures: FailedToolObservation[] = []
  let currentStreak: FailedToolObservation[] = []
  let bestStreak: FailedToolObservation[] = []

  for (const env of events) {
    const ev = env.event
    if (ev.type === 'tool.started') {
      toolNameByCallId.set(ev.toolCallId, ev.toolName)
      continue
    }
    if (ev.type === 'approval.resolved' && ev.decision === 'deny') {
      sawUserDeniedApproval = true
      continue
    }
    if (ev.type === 'turn.finished') {
      finalOutcome = ev.outcome
      if (ev.outcome === 'interrupted') {
        sawInterrupted = true
      }
      continue
    }
    if (ev.type === 'tool.finished') {
      if (ev.ok) {
        currentStreak = []
        continue
      }
      const summary = (ev.outputSummary ?? '').trim()
      if (isTransientOrNonActionableError(summary)) {
        continue
      }
      const toolName = toolNameByCallId.get(ev.toolCallId) ?? 'tool'
      const signature = computeFailureSignature(toolName, summary)
      const obs: FailedToolObservation = {
        seq: env.seq,
        ref: `${sessionId}#${env.seq}`,
        toolCallId: ev.toolCallId,
        toolName,
        errorSummary: summary.slice(0, 200),
        signature
      }
      actionableFailures.push(obs)
      currentStreak.push(obs)
      if (currentStreak.length > bestStreak.length) {
        bestStreak = [...currentStreak]
      }
    }
  }

  // Hard noise gates: manual interruption or user-denied tool approval.
  if (sawInterrupted || sawUserDeniedApproval) {
    return null
  }
  if (actionableFailures.length < 2) {
    return null
  }

  // Group by failure signature to detect recurring same-signature errors.
  const bySignature = new Map<string, FailedToolObservation[]>()
  for (const obs of actionableFailures) {
    const list = bySignature.get(obs.signature)
    if (list) list.push(obs)
    else bySignature.set(obs.signature, [obs])
  }

  let primaryGroup: FailedToolObservation[] | undefined
  for (const group of bySignature.values()) {
    if (group.length >= 2 && (!primaryGroup || group.length > primaryGroup.length)) {
      primaryGroup = group
    }
  }

  let kind: EvolutionSignalMatch['kind'] | null = null
  let chosen: FailedToolObservation[] = []

  if (finalOutcome === 'completed' && actionableFailures.length >= 2) {
    kind = 'trial_and_recovery'
    chosen = primaryGroup ?? (bestStreak.length >= 2 ? bestStreak : actionableFailures)
  } else if (primaryGroup && primaryGroup.length >= 2) {
    kind = 'repeated_tool_failure'
    chosen = primaryGroup
  } else if (bestStreak.length >= 2) {
    kind = 'repeated_tool_failure'
    chosen = bestStreak
  }

  if (!kind || chosen.length < 2) return null

  const primary = chosen[chosen.length - 1]!
  const trackedAnchor = state.trackedSignatures[primary.signature]
  const isRecurrenceOfTracked = Boolean(trackedAnchor)
  const cooldownUntil = state.cooldowns[primary.signature] ?? 0
  if (!ignoreCooldown && !isRecurrenceOfTracked && cooldownUntil > nowMs) {
    return null
  }

  return {
    kind,
    signature: primary.signature,
    toolName: primary.toolName,
    failureCount: chosen.length,
    sampleError: primary.errorSummary,
    evidenceRefs: chosen.slice(-5).map((item) => item.ref),
    isRecurrenceOfTracked,
    ...(trackedAnchor ? { trackedAnchor } : {})
  }
}
