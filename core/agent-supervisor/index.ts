export { createAgentSupervisor } from './internal/agent-supervisor.js'
export {
  createComposerCommandCache,
  discoverLocalComposerCommands
} from './internal/composer-discovery.js'
export {
  createAgentQuotaTracker,
  type AgentQuotaTracker
} from './internal/quota-tracker.js'
export {
  classifyRateLimitFailure,
  computeRateLimitRetryDelayMs,
  enrichQuotaExhaustedMessage,
  parseExplicitWaitMs,
  RATE_LIMIT_CONTINUE_PROMPT
} from './internal/rate-limit-retry.js'
export {
  latestTurn,
  DEFAULT_DISPATCH_READ_LIMIT,
  MAX_DISPATCH_PAGE_LIMIT,
  dispatchTextPage,
  type AgentDispatchSummary,
  type DispatchSummaryOptions
} from './internal/history.js'
export type {
  IAgentSupervisor
} from './internal/agent-supervisor.js'
