export { createLineParser, type LineParser } from './internal/line-parser.js'
export {
  normalizeStatusTransition,
  createBufferedEventEmitter,
  asRecord,
  asString,
  asNumber,
  summarizeOutput,
  normalizeAcpConfigOptions,
  normalizeAcpAvailableCommands,
  extractSuggestedPrompt,
  type BufferedEventEmitter
} from './internal/normalizer.js'
export {
  spawnPipeProcess,
  wrapHostedPipeProcess,
  type ManagedPipeProcess,
  type PipeDataChunk,
  type SpawnPipeProcessOptions
} from './internal/pipe-process.js'
export * from './internal/attachments.js'
export {
  clampPercent,
  normalizeUnixTimestampMs,
  deriveQuotaWindowState,
  formatWindowDurationLabel,
  isExecutableFile,
  probeExecutablePath
} from './internal/quota.js'
