import type {
  AgentEventEnvelope,
  AgentKind,
  BotId,
  BotMemorySnapshot,
  BotRecord,
  Result,
  SessionId,
  SessionRecord,
  UpdateBotMemoryInput,
  WorkerDispatch
} from '@harbor/contracts'

export interface EvolutionDismissedEntry {
  readonly hash: string
  readonly summary: string
  readonly dismissedAtMs: number
  readonly signature?: string
}

export interface EvolutionPendingMeta {
  readonly hash: string
  readonly signature: string
  readonly target: string
  readonly createdAtMs: number
  readonly evidenceRef: string
}

export interface EvolutionBotState {
  readonly version: 1
  readonly lastScannedAtMs: number
  /** failure_signature -> expiresAtMs (24h cooldown) */
  readonly cooldowns: Readonly<Record<string, number>>
  /** Recently dismissed candidates (max 20, 30-day TTL) */
  readonly dismissed: readonly EvolutionDismissedEntry[]
  readonly consecutiveFailures: number
  readonly pausedReason?: string
  readonly lastRunAtMs?: number
  readonly lastOutcome?: 'extracted' | 'no_signal' | 'empty' | 'skipped' | 'failed'
  readonly lastError?: string
  /** Accepted/tracked failure signatures to allow FIX proposals on recurrence */
  readonly trackedSignatures: Readonly<Record<string, string>>
  /** Metadata for pending `- [ ]` candidates to support 14-day TTL & signature dedupe */
  readonly pendingCandidates: readonly EvolutionPendingMeta[]
}

export interface EvolutionSignalMatch {
  readonly kind: 'repeated_tool_failure' | 'trial_and_recovery'
  readonly signature: string
  readonly toolName: string
  readonly failureCount: number
  readonly sampleError: string
  readonly evidenceRefs: readonly string[]
  readonly isRecurrenceOfTracked: boolean
  readonly trackedAnchor?: string
}

export interface EvolutionCandidateProposal {
  readonly action: 'CAPTURED' | 'FIX'
  readonly target: string
  readonly text: string
  readonly replacesAnchor?: string
  readonly evidenceRefs: readonly string[]
}

export interface EvolutionEvidencePacket {
  readonly botId: BotId
  readonly sourceSessionId: SessionId
  readonly dispatchId?: string
  readonly signal: EvolutionSignalMatch
  readonly allowedEvidenceRefs: ReadonlySet<string>
  readonly validAnchors: ReadonlySet<string>
  readonly prompt: string
}

export interface EvolutionBotStatusSnapshot {
  readonly botId: BotId
  readonly enabled: boolean
  readonly running: boolean
  readonly queued: boolean
  readonly pendingCount: number
  readonly paused: boolean
  readonly pausedReason?: string
  readonly consecutiveFailures: number
  readonly lastScannedAtMs: number
  readonly lastRunAtMs?: number
  readonly lastOutcome?: EvolutionBotState['lastOutcome']
  readonly lastError?: string
  readonly dismissedCount: number
}

export interface EvolutionRunResult {
  readonly botId: BotId
  readonly status: 'extracted' | 'no_signal' | 'empty' | 'skipped' | 'failed' | 'paused'
  readonly addedCount: number
  readonly reason?: string
}

export interface EvolutionTopicNoteResult {
  readonly name: string
  readonly text: string
  readonly version: string
  readonly files: readonly string[]
}

export interface EvolutionReplyOnlyRequest {
  readonly botId: BotId
  readonly agentKind: AgentKind
  readonly model?: string
  readonly effort?: string
  readonly cwd: string
  readonly prompt: string
  readonly timeoutMs: number
}

export interface EvolutionReplyOnlyResponse {
  readonly text: string
}

export interface EvolutionServiceDeps {
  readonly getBot: (botId: BotId) => BotRecord | undefined
  readonly listBots: () => readonly BotRecord[]
  readonly getBotDefaults?: (botId: BotId) => {
    readonly agentKind?: AgentKind
    readonly model?: string
    readonly effort?: string
  }
  readonly getBotMemory: (botId: BotId) => Promise<Result<BotMemorySnapshot>>
  readonly setBotMemory: (input: UpdateBotMemoryInput) => Promise<Result<BotMemorySnapshot>>
  readonly manageBotNote: (
    botId: BotId,
    input: {
      readonly name?: string
      readonly action: 'read' | 'save'
      readonly text?: string
      readonly version?: string
    }
  ) => Promise<EvolutionTopicNoteResult>
  readonly getSession: (sessionId: SessionId) => SessionRecord | undefined
  readonly listSessionsByBot: (botId: BotId) => readonly SessionRecord[]
  readonly listAgentEvents: (sessionId: SessionId, afterSeq?: number) => readonly AgentEventEnvelope[]
  readonly listDispatchesByBot?: (botId: BotId) => readonly WorkerDispatch[]
  readonly getDispatch?: (dispatchId: string) => WorkerDispatch | undefined
  readonly runReplyOnlyTurn: (req: EvolutionReplyOnlyRequest) => Promise<Result<EvolutionReplyOnlyResponse>>
  readonly now?: () => number
  readonly debounceMs?: number
  readonly turnTimeoutMs?: number
}

export interface EvolutionService {
  busy?(): boolean
  notifyDispatchFinished(dispatch: WorkerDispatch): void
  notifyBotTurnFinished(sessionId: SessionId, seq: number): void
  getStatus(botId: BotId): Promise<EvolutionBotStatusSnapshot>
  dismissCandidate(input: {
    readonly botId: BotId
    readonly text: string
    readonly signature?: string
  }): Promise<EvolutionBotStatusSnapshot>
  runNow(input: {
    readonly botId: BotId
    readonly resume?: boolean
    readonly force?: boolean
  }): Promise<EvolutionRunResult>
  isInternalSession(sessionId: string): boolean
  dispose(): void
}
