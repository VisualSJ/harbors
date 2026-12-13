export { AppShell } from './app-shell/index.js'
export {
  HarborProtocolClient,
  createProtocolClient,
  sharedProtocolClient,
  type ConnectionSnapshot,
  type ConnectionState,
  type ProtocolClientConfig,
  type PtyDataMessage
} from './protocol-client/index.js'
export {
  reduceAgentEvent,
  useAgentsStore,
  type AgentApprovalModel,
  type AgentMessageModel,
  type AgentSessionModel,
  type AgentToolCallModel,
  type AgentTurnModel
} from './state-agents/index.js'
export {
  dispatchPtyData,
  subscribePtyChunks,
  useTerminalsStore,
  type TerminalsState
} from './state-terminals/index.js'
export {
  useWorkspacesStore,
  type WorkspacesState
} from './state-workspaces/index.js'
export {
  useBotsStore,
  type BotsState,
  type CreateBotParams,
  type UpdateBotMemoryParams
} from './state-bots/index.js'
