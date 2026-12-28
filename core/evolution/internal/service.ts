import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  countPendingMemoryEntries,
  parseMemoryEntries,
  type AgentEventEnvelope,
  type BotId,
  type SessionId,
  type WorkerDispatch
} from '@harbor/contracts'
import { buildEvidencePacket } from './evidence.js'
import { persistEvolutionProposals } from './memory-writer.js'
import { detectEvolutionSignal } from './signal-detector.js'
import {
  readEvolutionState,
  recordDismissedCandidate,
  recordRunFailure,
  recordRunSuccess,
  writeEvolutionStateAtomic
} from './state-store.js'
import type {
  EvolutionBotState,
  EvolutionBotStatusSnapshot,
  EvolutionRunResult,
  EvolutionService,
  EvolutionServiceDeps
} from './types.js'
import { parseAndValidateProposals } from './validator.js'

const DEFAULT_DEBOUNCE_MS = 3000
const DEFAULT_TURN_TIMEOUT_MS = 180_000

interface QueuedEvolutionJob {
  readonly botId: BotId
  readonly sourceSessionId?: SessionId
  readonly dispatchId?: string
  readonly startSeq?: number
  readonly endSeq?: number
  readonly manual?: boolean
  readonly resume?: boolean
  readonly force?: boolean
  readonly resolve?: (result: EvolutionRunResult) => void
}

function sliceTurnEvents(
  events: readonly AgentEventEnvelope[],
  startSeq?: number,
  endSeq?: number
): readonly AgentEventEnvelope[] {
  if (startSeq !== undefined && endSeq !== undefined) {
    return events.filter((e) => e.seq >= startSeq && e.seq <= endSeq)
  }
  if (events.length === 0) return []
  // Slice the latest completed or failed turn by turnId.
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!.event
    if (ev.type === 'turn.finished') {
      const targetTurnId = ev.turnId
      const turnEvents: AgentEventEnvelope[] = []
      for (let j = i; j >= 0; j--) {
        const item = events[j]!
        const itemEv = item.event
        if ('turnId' in itemEv && itemEv.turnId !== undefined && itemEv.turnId !== targetTurnId) {
          if (itemEv.type === 'turn.started' || itemEv.type === 'turn.finished') break
        }
        turnEvents.push(item)
        if (itemEv.type === 'turn.started' && itemEv.turnId === targetTurnId) break
      }
      return turnEvents.reverse()
    }
  }
  return events.slice(-60)
}

function syncTrackedSignaturesFromMemory(
  state: EvolutionBotState,
  memoryMarkdown: string
): Readonly<Record<string, string>> {
  const entries = parseMemoryEntries(memoryMarkdown)
  const nextTracked: Record<string, string> = { ...state.trackedSignatures }
  for (const pending of state.pendingCandidates) {
    if (pending.target !== 'MEMORY.md') continue
    const accepted = entries.find((e) => !e.inCodeBlock && e.kind === 'checkbox' && e.checked && e.hash === pending.hash)
    if (accepted) {
      nextTracked[pending.signature] = accepted.anchor
    }
  }
  return nextTracked
}

export function createEvolutionService(deps: EvolutionServiceDeps): EvolutionService {
  const now = deps.now ?? (() => Date.now())
  const debounceMs = Math.max(0, deps.debounceMs ?? DEFAULT_DEBOUNCE_MS)
  const turnTimeoutMs = Math.max(1000, deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS)

  const internalSessions = new Set<string>()
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const queue: QueuedEvolutionJob[] = []
  let activeBotId: BotId | null = null
  let processing = false
  let disposed = false

  function isInternalSession(sessionId: string): boolean {
    return sessionId.startsWith('evo_') || internalSessions.has(sessionId)
  }

  function findBestCandidateSlice(
    botId: BotId,
    job: QueuedEvolutionJob,
    state: EvolutionBotState,
    nowMs: number
  ): {
    readonly sourceSessionId: SessionId
    readonly dispatchId?: string
    readonly events: readonly AgentEventEnvelope[]
    readonly signal: NonNullable<ReturnType<typeof detectEvolutionSignal>>
  } | null {
    // 1. Explicit source session / dispatch slice from event trigger
    if (job.sourceSessionId) {
      const rawEvents = deps.listAgentEvents(job.sourceSessionId, Math.max(0, (job.startSeq ?? 1) - 1))
      const sliced = sliceTurnEvents(rawEvents, job.startSeq, job.endSeq)
      const signal = detectEvolutionSignal({
        sessionId: job.sourceSessionId,
        events: sliced,
        state,
        nowMs,
        ignoreCooldown: job.force
      })
      if (signal) {
        return {
          sourceSessionId: job.sourceSessionId,
          ...(job.dispatchId ? { dispatchId: job.dispatchId } : {}),
          events: sliced,
          signal
        }
      }
      if (!job.manual) return null
    }

    // 2. Manual scan across recent dispatches & Bot sessions since lastScannedAtMs (or all when forced)
    const dispatches = deps.listDispatchesByBot?.(botId) ?? []
    for (const d of dispatches) {
      if (d.status !== 'completed' && d.status !== 'failed') continue
      if (d.workerSessionId.startsWith('@') || isInternalSession(d.workerSessionId)) continue
      if (!job.force && d.finishedAtMs && d.finishedAtMs <= state.lastScannedAtMs) continue
      const rawEvents = deps.listAgentEvents(d.workerSessionId, Math.max(0, (d.startSeq ?? d.beforeSeq) - 1))
      const sliced = sliceTurnEvents(rawEvents, d.startSeq ?? d.beforeSeq + 1, d.endSeq ?? undefined)
      const signal = detectEvolutionSignal({
        sessionId: d.workerSessionId,
        events: sliced,
        state,
        nowMs,
        ignoreCooldown: job.force
      })
      if (signal) {
        return {
          sourceSessionId: d.workerSessionId,
          dispatchId: d.dispatchId,
          events: sliced,
          signal
        }
      }
    }

    const sessions = deps.listSessionsByBot(botId)
    for (const s of sessions) {
      if (isInternalSession(s.sessionId) || s.sideOfSessionId) continue
      if (!job.force && s.updatedAtMs <= state.lastScannedAtMs) continue
      const rawEvents = deps.listAgentEvents(s.sessionId, 0)
      const sliced = sliceTurnEvents(rawEvents)
      const signal = detectEvolutionSignal({
        sessionId: s.sessionId,
        events: sliced,
        state,
        nowMs,
        ignoreCooldown: job.force
      })
      if (signal) {
        return {
          sourceSessionId: s.sessionId,
          events: sliced,
          signal
        }
      }
    }

    return null
  }

  async function executeJob(job: QueuedEvolutionJob): Promise<EvolutionRunResult> {
    const bot = deps.getBot(job.botId)
    if (!bot) {
      return { botId: job.botId, status: 'skipped', addedCount: 0, reason: 'Bot not found' }
    }

    const runNowMs = now()
    let state = await readEvolutionState(bot.homePath, runNowMs)

    if (state.pausedReason && !job.resume) {
      return {
        botId: bot.botId,
        status: 'paused',
        addedCount: 0,
        reason: state.pausedReason
      }
    }

    const memRes = await deps.getBotMemory(bot.botId)
    if (!memRes.ok) {
      const failedState = recordRunFailure(state, `Failed to read Bot memory: ${memRes.error.message}`, runNowMs)
      await writeEvolutionStateAtomic(bot.homePath, failedState, runNowMs).catch(() => {})
      return { botId: bot.botId, status: 'failed', addedCount: 0, reason: memRes.error.message }
    }

    const syncedTracked = syncTrackedSignaturesFromMemory(state, memRes.value.memoryMarkdown)
    state = { ...state, trackedSignatures: syncedTracked }

    const candidate = findBestCandidateSlice(bot.botId, job, state, runNowMs)
    if (!candidate) {
      const updated = recordRunSuccess(state, 'no_signal', runNowMs, {
        lastScannedAtMs: runNowMs,
        trackedSignatures: syncedTracked
      })
      await writeEvolutionStateAtomic(bot.homePath, updated, runNowMs).catch(() => {})
      return { botId: bot.botId, status: 'no_signal', addedCount: 0 }
    }

    const packet = buildEvidencePacket({
      botId: bot.botId,
      botName: bot.name,
      sourceSessionId: candidate.sourceSessionId,
      dispatchId: candidate.dispatchId,
      events: candidate.events,
      signal: candidate.signal,
      memoryMarkdown: memRes.value.memoryMarkdown,
      noteSummaries: memRes.value.noteSummaries ?? [],
      dismissed: state.dismissed
    })

    const defaults = deps.getBotDefaults?.(bot.botId)
    const agentKind = defaults?.agentKind ?? bot.agentKind

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'harbor-evo-'))
    try {
      const replyRes = await deps.runReplyOnlyTurn({
        botId: bot.botId,
        agentKind,
        model: defaults?.model,
        effort: defaults?.effort,
        cwd: tmpDir,
        prompt: packet.prompt,
        timeoutMs: turnTimeoutMs
      })
      if (!replyRes.ok) {
        const failed = recordRunFailure(state, replyRes.error.message, now())
        await writeEvolutionStateAtomic(bot.homePath, failed, now()).catch(() => {})
        return { botId: bot.botId, status: 'failed', addedCount: 0, reason: replyRes.error.message }
      }

      const validated = parseAndValidateProposals(replyRes.value.text, packet, state.dismissed)
      if (!validated.ok) {
        const failed = recordRunFailure(state, validated.parseError ?? 'Invalid extractor response', now())
        await writeEvolutionStateAtomic(bot.homePath, failed, now()).catch(() => {})
        return {
          botId: bot.botId,
          status: 'failed',
          addedCount: 0,
          reason: validated.parseError
        }
      }

      if (validated.proposals.length === 0) {
        const finishedAt = now()
        const updated = recordRunSuccess(state, 'empty', finishedAt, {
          lastScannedAtMs: finishedAt,
          cooldownSignature: candidate.signal.signature,
          trackedSignatures: syncedTracked
        })
        await writeEvolutionStateAtomic(bot.homePath, updated, finishedAt).catch(() => {})
        return { botId: bot.botId, status: 'empty', addedCount: 0 }
      }

      const persisted = await persistEvolutionProposals(
        deps,
        bot.botId,
        validated.proposals,
        candidate.signal.signature,
        state,
        now()
      )

      const finishedAt = now()
      const outcome = persisted.addedCount > 0 ? 'extracted' : 'empty'
      const updated = recordRunSuccess(state, outcome, finishedAt, {
        lastScannedAtMs: finishedAt,
        cooldownSignature: candidate.signal.signature,
        pendingRemaining: persisted.remainingPendingMeta,
        trackedSignatures: syncedTracked
      })
      await writeEvolutionStateAtomic(bot.homePath, updated, finishedAt).catch(() => {})
      return {
        botId: bot.botId,
        status: outcome,
        addedCount: persisted.addedCount
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause)
      const failed = recordRunFailure(state, msg, now())
      await writeEvolutionStateAtomic(bot.homePath, failed, now()).catch(() => {})
      return { botId: bot.botId, status: 'failed', addedCount: 0, reason: msg }
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function pumpQueue(): Promise<void> {
    if (processing || disposed) return
    processing = true
    try {
      while (!disposed && queue.length > 0) {
        const job = queue.shift()!
        activeBotId = job.botId
        let result: EvolutionRunResult
        try {
          result = await executeJob(job)
        } catch (cause) {
          result = {
            botId: job.botId,
            status: 'failed',
            addedCount: 0,
            reason: cause instanceof Error ? cause.message : String(cause)
          }
        } finally {
          activeBotId = null
        }
        job.resolve?.(result)
      }
    } finally {
      processing = false
      if (!disposed && queue.length > 0) {
        void pumpQueue()
      }
    }
  }

  function enqueue(job: QueuedEvolutionJob): void {
    if (disposed) {
      job.resolve?.({ botId: job.botId, status: 'skipped', addedCount: 0, reason: 'Service disposed' })
      return
    }
    // Coalesce duplicate background jobs for the same bot + session when already queued.
    if (!job.manual) {
      const duplicate = queue.some(
        (existing) =>
          !existing.manual &&
          existing.botId === job.botId &&
          existing.sourceSessionId === job.sourceSessionId
      )
      if (duplicate) return
    }
    queue.push(job)
    void pumpQueue()
  }

  function scheduleDebounced(key: string, job: QueuedEvolutionJob): void {
    if (disposed) return
    const existing = debounceTimers.get(key)
    if (existing) clearTimeout(existing)
    if (debounceMs === 0) {
      enqueue(job)
      return
    }
    const timer = setTimeout(() => {
      debounceTimers.delete(key)
      enqueue(job)
    }, debounceMs)
    timer.unref?.()
    debounceTimers.set(key, timer)
  }

  return {
    busy: () => processing,
    notifyDispatchFinished(dispatch: WorkerDispatch): void {
      if (disposed) return
      if (dispatch.status !== 'completed' && dispatch.status !== 'failed') return
      if (dispatch.workerSessionId.startsWith('@') || isInternalSession(dispatch.workerSessionId)) return
      if (!dispatch.botId || !deps.getBot(dispatch.botId)) return
      scheduleDebounced(`dispatch:${dispatch.botId}:${dispatch.workerSessionId}`, {
        botId: dispatch.botId,
        sourceSessionId: dispatch.workerSessionId,
        dispatchId: dispatch.dispatchId,
        startSeq: dispatch.startSeq ?? dispatch.beforeSeq + 1,
        endSeq: dispatch.endSeq ?? undefined
      })
    },

    notifyBotTurnFinished(sessionId: SessionId, _seq: number): void {
      if (disposed || isInternalSession(sessionId)) return
      const session = deps.getSession(sessionId)
      if (!session || session.sideOfSessionId) return
      const ownerBotId = session.botId ?? session.createdByBotId
      if (!ownerBotId || !deps.getBot(ownerBotId)) return
      scheduleDebounced(`session:${ownerBotId}:${sessionId}`, {
        botId: ownerBotId,
        sourceSessionId: sessionId
      })
    },

    async getStatus(botId: BotId): Promise<EvolutionBotStatusSnapshot> {
      const bot = deps.getBot(botId)
      if (!bot) {
        return {
          botId,
          enabled: false,
          running: false,
          queued: false,
          pendingCount: 0,
          paused: false,
          consecutiveFailures: 0,
          lastScannedAtMs: 0,
          dismissedCount: 0
        }
      }
      const nowMs = now()
      const state = await readEvolutionState(bot.homePath, nowMs)
      let pendingCount = 0
      const memRes = await deps.getBotMemory(botId)
      if (memRes.ok) {
        pendingCount += countPendingMemoryEntries(memRes.value.memoryMarkdown)
        for (const noteFile of memRes.value.noteFiles) {
          try {
            const note = await deps.manageBotNote(botId, { name: noteFile, action: 'read' })
            pendingCount += countPendingMemoryEntries(note.text)
          } catch {
            // Ignore unreadable topic note when counting pending badge.
          }
        }
      }
      return {
        botId,
        enabled: !disposed,
        running: activeBotId === botId,
        queued: queue.some((j) => j.botId === botId),
        pendingCount,
        paused: Boolean(state.pausedReason),
        ...(state.pausedReason ? { pausedReason: state.pausedReason } : {}),
        consecutiveFailures: state.consecutiveFailures,
        lastScannedAtMs: state.lastScannedAtMs,
        ...(state.lastRunAtMs !== undefined ? { lastRunAtMs: state.lastRunAtMs } : {}),
        ...(state.lastOutcome ? { lastOutcome: state.lastOutcome } : {}),
        ...(state.lastError ? { lastError: state.lastError } : {}),
        dismissedCount: state.dismissed.length
      }
    },

    async dismissCandidate(input): Promise<EvolutionBotStatusSnapshot> {
      const bot = deps.getBot(input.botId)
      if (!bot) {
        throw new Error(`Bot not found: ${input.botId}`)
      }
      const nowMs = now()
      const current = await readEvolutionState(bot.homePath, nowMs)
      const next = recordDismissedCandidate(current, input.text, nowMs, input.signature)
      await writeEvolutionStateAtomic(bot.homePath, next, nowMs)
      return this.getStatus(input.botId)
    },

    runNow(input): Promise<EvolutionRunResult> {
      return new Promise<EvolutionRunResult>((resolve) => {
        enqueue({
          botId: input.botId,
          manual: true,
          resume: input.resume,
          force: input.force,
          resolve
        })
      })
    },

    isInternalSession,

    dispose(): void {
      disposed = true
      for (const timer of debounceTimers.values()) {
        clearTimeout(timer)
      }
      debounceTimers.clear()
      while (queue.length > 0) {
        const job = queue.shift()!
        job.resolve?.({ botId: job.botId, status: 'skipped', addedCount: 0, reason: 'Service disposed' })
      }
    }
  }
}
