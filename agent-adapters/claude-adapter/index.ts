export {
  createAdapter,
  createClaudeAdapter,
  type ClaudeAdapterOptions,
  type ClaudeDriverProfileId
} from './internal/adapter.js'
export { resolveClaudeBinary } from './internal/binary.js'
export {
  discoverClaudeExternalSessions,
  readClaudeSessionUsageBaseline,
  slugifyClaudeProjectPath,
  type ClaudeDiscoveryLimits,
  type ClaudeUsageBaseline
} from './internal/discovery.js'
export {
  buildModernClaudeArgs,
  buildModernClaudeConfigOptions,
  CLAUDE_EFFORT_LEVELS,
  createClaudeParserState,
  parseClaudeStreamMessage,
  type ClaudeParserState
} from './internal/drivers/modern-stream/index.js'
export { buildLegacyClaudeArgs } from './internal/drivers/legacy-stream/index.js'
