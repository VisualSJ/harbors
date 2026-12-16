export { createSessionService } from './internal/session-service.js'
export type {
  CreateSessionRecordInput,
  CreateTerminalSessionInput,
  ISessionService,
  SessionServiceOptions,
  TerminalSessionCreated,
  UpdateAgentStateInput
} from './internal/session-service.js'
export { builtInSessionTypes } from './internal/lifecycle.js'
export type { SessionRuntime, SessionTypeDefinition } from './internal/lifecycle.js'
export { createSessionWorkStore } from './internal/work-store.js'
export { createInteractions, interactionAnswer } from './internal/interactions.js'
