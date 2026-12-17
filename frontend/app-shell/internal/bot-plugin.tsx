import { createBotPlugin } from '../../feature-bot/index.js'
import { MemoryPage, RunPage } from '../../feature-settings/index.js'

export const botPlugin = createBotPlugin(RunPage, MemoryPage)
