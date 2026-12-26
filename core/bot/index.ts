export { BOT_WORKSPACE_ID, createBotService } from './internal/bot-service.js'
export { reviewMemory, prepareRepair, hasRepairBackup } from './internal/memory-repair.js'
export { manageBotTopicNote } from './internal/memory-store.js'
export type {
  BotServiceOptions,
  CreateBotInput,
  IBotService,
  SyncBotInstructionsOptions,
  UpdateBotInput,
  UpdateBotMemoryInput
} from './internal/bot-service.js'
