export {
  createEmptyAgentSession,
  reduceAgentEvent,
  type AgentApprovalModel,
  type AgentMessageModel,
  type AgentSessionModel,
  type AgentToolCallModel,
  type AgentTurnModel,
  type AgentTurnUsage
} from './internal/agent-reducer.js'

export {
  CHAT_ATTACHMENT_LIMITS, CHAT_FILE_EXTENSIONS, CHAT_IMAGE_TYPES, CHAT_TEXT_TYPES,
  type ChatAttachmentMeta, type ChatAttachmentRef, type SessionAttachmentCapabilities, type AgentCatalogEntry
} from '@harbor/contracts'

export {
  useAgentsStore,
  type AgentsState,
  type HostPluginsState,
  type HostQuotaState,
  type DraftAttachment,
  type CreateAgentParams,
  type OptimisticSubmission
} from './internal/store.js'

export {
  DEFAULT_HISTORY_PAGE_MAX_BYTES,
  resolveHistoryPageMaxBytes,
  type AgentHistoryState
} from './internal/history.js'

export {
  acknowledgeSentDraft,
  appendSessionDraftText,
  beginDraftSend,
  cancelDraftSend,
  consumeSessionTaskPrefill,
  mergeRestoredDraftText,
  removeTextDraft,
  setSessionTaskPrefill,
  useSessionQueue,
  useTextDraft,
  type UseTextDraftOptions
} from './internal/composer.js'
export { useAgentUsage } from './internal/usage.js'

export { useTaskApprovals } from './internal/task-approvals.js'
