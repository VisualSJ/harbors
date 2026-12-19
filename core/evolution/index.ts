export { createEvolutionService } from './internal/service.js'
export { detectEvolutionSignal, computeFailureSignature, isTransientOrNonActionableError } from './internal/signal-detector.js'
export { buildEvidencePacket, redactSensitiveText, MAX_EVIDENCE_PROMPT_CHARS } from './internal/evidence.js'
export { parseAndValidateProposals, isForbiddenRuleText } from './internal/validator.js'
export { applyProposalsToMarkdown, persistEvolutionProposals, MAX_PENDING_PER_FILE } from './internal/memory-writer.js'
export {
  EVOLUTION_STATE_FILENAME,
  COOLDOWN_TTL_MS,
  DISMISSED_TTL_MS,
  MAX_DISMISSED_ENTRIES,
  MAX_CONSECUTIVE_FAILURES,
  PENDING_CANDIDATE_TTL_MS,
  createEmptyEvolutionState,
  readEvolutionState,
  writeEvolutionStateAtomic,
  recordDismissedCandidate,
  recordRunFailure,
  recordRunSuccess
} from './internal/state-store.js'
export type {
  EvolutionBotState,
  EvolutionBotStatusSnapshot,
  EvolutionCandidateProposal,
  EvolutionDismissedEntry,
  EvolutionEvidencePacket,
  EvolutionPendingMeta,
  EvolutionReplyOnlyRequest,
  EvolutionReplyOnlyResponse,
  EvolutionRunResult,
  EvolutionService,
  EvolutionServiceDeps,
  EvolutionSignalMatch,
  EvolutionTopicNoteResult
} from './internal/types.js'
