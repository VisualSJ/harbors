import { createBotService, createTaskService, type BotServiceOptions } from '@harbor/core'

export function createPluginSlots(db: string, botOptions: BotServiceOptions): {
  readonly tasks: ReturnType<typeof createTaskService>
  readonly bots: ReturnType<typeof createBotService>
  close(): void
} {
  let tasks: ReturnType<typeof createTaskService> | undefined
  return {
    get tasks() { return tasks ??= createTaskService(db) },
    bots: createBotService(botOptions),
    close() { tasks?.close() }
  }
}
