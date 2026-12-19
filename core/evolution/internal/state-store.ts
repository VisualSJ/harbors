import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { computeMemoryLineHash } from '@harbor/contracts'
import type { EvolutionBotState, EvolutionDismissedEntry, EvolutionPendingMeta } from './types.js'

export const EVOLUTION_STATE_FILENAME = '.evolution-state.json'
export const COOLDOWN_TTL_MS = 24 * 60 * 60 * 1000
export const DISMISSED_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_DISMISSED_ENTRIES = 20
export const MAX_CONSECUTIVE_FAILURES = 3
export const PENDING_CANDIDATE_TTL_MS = 14 * 24 * 60 * 60 * 1000

export function createEmptyEvolutionState(): EvolutionBotState {
  return {
    version: 1,
    lastScannedAtMs: 0,
    cooldowns: {},
    dismissed: [],
    consecutiveFailures: 0,
    trackedSignatures: {},
    pendingCandidates: []
  }
}

export function evolutionStatePath(botHomePath: string): string {
  return path.join(botHomePath, EVOLUTION_STATE_FILENAME)
}

export function pruneEvolutionState(state: EvolutionBotState, nowMs: number): EvolutionBotState {
  const cooldowns: Record<string, number> = {}
  for (const [sig, expiresAt] of Object.entries(state.cooldowns)) {
    if (typeof expiresAt === 'number' && expiresAt > nowMs) {
      cooldowns[sig] = expiresAt
    }
  }

  const dismissed: EvolutionDismissedEntry[] = state.dismissed
    .filter((entry) => nowMs - entry.dismissedAtMs <= DISMISSED_TTL_MS)
    .slice(-MAX_DISMISSED_ENTRIES)

  const pendingCandidates: EvolutionPendingMeta[] = state.pendingCandidates.filter(
    (entry) => nowMs - entry.createdAtMs <= PENDING_CANDIDATE_TTL_MS
  )

  return {
    ...state,
    cooldowns,
    dismissed,
    pendingCandidates
  }
}

export async function readEvolutionState(
  botHomePath: string,
  nowMs = Date.now()
): Promise<EvolutionBotState> {
  const filePath = evolutionStatePath(botHomePath)
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<EvolutionBotState>
    const base = createEmptyEvolutionState()
    const merged: EvolutionBotState = {
      version: 1,
      lastScannedAtMs: typeof parsed.lastScannedAtMs === 'number' ? parsed.lastScannedAtMs : 0,
      cooldowns:
        parsed.cooldowns && typeof parsed.cooldowns === 'object' && !Array.isArray(parsed.cooldowns)
          ? (parsed.cooldowns as Record<string, number>)
          : base.cooldowns,
      dismissed: Array.isArray(parsed.dismissed)
        ? parsed.dismissed.filter(
            (item): item is EvolutionDismissedEntry =>
              Boolean(
                item &&
                  typeof item.hash === 'string' &&
                  typeof item.summary === 'string' &&
                  typeof item.dismissedAtMs === 'number'
              )
          )
        : base.dismissed,
      consecutiveFailures:
        typeof parsed.consecutiveFailures === 'number' && parsed.consecutiveFailures >= 0
          ? parsed.consecutiveFailures
          : 0,
      ...(typeof parsed.pausedReason === 'string' && parsed.pausedReason.trim()
        ? { pausedReason: parsed.pausedReason }
        : {}),
      ...(typeof parsed.lastRunAtMs === 'number' ? { lastRunAtMs: parsed.lastRunAtMs } : {}),
      ...(typeof parsed.lastOutcome === 'string' ? { lastOutcome: parsed.lastOutcome } : {}),
      ...(typeof parsed.lastError === 'string' ? { lastError: parsed.lastError } : {}),
      trackedSignatures:
        parsed.trackedSignatures &&
        typeof parsed.trackedSignatures === 'object' &&
        !Array.isArray(parsed.trackedSignatures)
          ? (parsed.trackedSignatures as Record<string, string>)
          : base.trackedSignatures,
      pendingCandidates: Array.isArray(parsed.pendingCandidates)
        ? parsed.pendingCandidates.filter(
            (item): item is EvolutionPendingMeta =>
              Boolean(
                item &&
                  typeof item.hash === 'string' &&
                  typeof item.signature === 'string' &&
                  typeof item.target === 'string' &&
                  typeof item.createdAtMs === 'number'
              )
          )
        : base.pendingCandidates
    }
    return pruneEvolutionState(merged, nowMs)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return createEmptyEvolutionState()
    }
    // Corrupt state file degrades safely without blocking Bot execution.
    return createEmptyEvolutionState()
  }
}

export async function writeEvolutionStateAtomic(
  botHomePath: string,
  state: EvolutionBotState,
  nowMs = Date.now()
): Promise<EvolutionBotState> {
  const pruned = pruneEvolutionState(state, nowMs)
  await mkdir(botHomePath, { recursive: true })
  const filePath = evolutionStatePath(botHomePath)
  const tmpPath = path.join(botHomePath, `.${EVOLUTION_STATE_FILENAME}.tmp-${process.pid}-${randomUUID()}`)
  try {
    await writeFile(tmpPath, `${JSON.stringify(pruned, null, 2)}\n`, 'utf8')
    await rename(tmpPath, filePath)
  } catch (cause) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw cause
  }
  return pruned
}

export function recordDismissedCandidate(
  state: EvolutionBotState,
  text: string,
  nowMs: number,
  signature?: string
): EvolutionBotState {
  const summary = text.replace(/\s+/g, ' ').trim().slice(0, 180)
  const hash = computeMemoryLineHash(summary)
  const filtered = state.dismissed.filter((item) => item.hash !== hash)
  const nextDismissed: EvolutionDismissedEntry[] = [
    ...filtered,
    {
      hash,
      summary,
      dismissedAtMs: nowMs,
      ...(signature ? { signature } : {})
    }
  ].slice(-MAX_DISMISSED_ENTRIES)

  const nextPending = state.pendingCandidates.filter((item) => item.hash !== hash)
  const matchedPending = state.pendingCandidates.find((item) => item.hash === hash)
  const sigToCool = signature ?? matchedPending?.signature
  const nextCooldowns = sigToCool
    ? { ...state.cooldowns, [sigToCool]: nowMs + COOLDOWN_TTL_MS }
    : state.cooldowns

  return pruneEvolutionState(
    {
      ...state,
      dismissed: nextDismissed,
      pendingCandidates: nextPending,
      cooldowns: nextCooldowns
    },
    nowMs
  )
}

export function recordRunFailure(
  state: EvolutionBotState,
  errorMessage: string,
  nowMs: number
): EvolutionBotState {
  const consecutiveFailures = state.consecutiveFailures + 1
  const pausedReason =
    consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
      ? `连续失败 ${consecutiveFailures} 次已自动暂停：${errorMessage.slice(0, 160)}`
      : state.pausedReason
  return pruneEvolutionState(
    {
      ...state,
      consecutiveFailures,
      ...(pausedReason ? { pausedReason } : {}),
      lastRunAtMs: nowMs,
      lastOutcome: 'failed',
      lastError: errorMessage.slice(0, 240)
    },
    nowMs
  )
}

export function recordRunSuccess(
  state: EvolutionBotState,
  outcome: 'extracted' | 'no_signal' | 'empty' | 'skipped',
  nowMs: number,
  patch?: {
    readonly lastScannedAtMs?: number
    readonly cooldownSignature?: string
    readonly pendingAdditions?: readonly EvolutionPendingMeta[]
    readonly pendingRemaining?: readonly EvolutionPendingMeta[]
    readonly trackedSignatures?: Readonly<Record<string, string>>
  }
): EvolutionBotState {
  const nextCooldowns = patch?.cooldownSignature
    ? { ...state.cooldowns, [patch.cooldownSignature]: nowMs + COOLDOWN_TTL_MS }
    : state.cooldowns
  const basePending = patch?.pendingRemaining ?? state.pendingCandidates
  const nextPending = patch?.pendingAdditions?.length
    ? [...basePending, ...patch.pendingAdditions]
    : basePending

  const { pausedReason: _clearedPause, lastError: _clearedErr, ...rest } = state
  return pruneEvolutionState(
    {
      ...rest,
      consecutiveFailures: 0,
      lastRunAtMs: nowMs,
      lastOutcome: outcome,
      lastScannedAtMs: Math.max(state.lastScannedAtMs, patch?.lastScannedAtMs ?? state.lastScannedAtMs),
      cooldowns: nextCooldowns,
      pendingCandidates: nextPending,
      trackedSignatures: patch?.trackedSignatures ?? state.trackedSignatures
    },
    nowMs
  )
}
