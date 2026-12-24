export { createEvolutionService } from './internal/service.js'
export { detectEvolutionSignal } from './internal/signal-detector.js'
export { buildEvidencePacket } from './internal/evidence.js'
export { parseAndValidateProposals } from './internal/validator.js'
export { applyProposalsToMarkdown, MAX_PENDING_PER_FILE } from './internal/memory-writer.js'
export {
  PENDING_CANDIDATE_TTL_MS,
  createEmptyEvolutionState,
  readEvolutionState,
  recordDismissedCandidate,
  recordRunFailure
} from './internal/state-store.js'
export type {
  EvolutionReplyOnlyRequest,
  EvolutionReplyOnlyResponse,
  EvolutionService
} from './internal/types.js'
