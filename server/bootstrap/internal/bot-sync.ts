import type {
  BotId,
  IBotService,
  IEventBus,
  SessionRecord,
  SyncBotInstructionsOptions
} from '@harbor/contracts'
import type { ISessionService } from '@harbor/core'

export interface BotInstructionSyncControllerOptions {
  readonly eventBus: IEventBus
  readonly sessionService: ISessionService
  readonly onWarning?: (botId: BotId, message: string) => void
}

export interface BotInstructionSyncController {
  attachBotService(botService: IBotService): void
  beforeSessionSpawn(session: SessionRecord): Promise<void>
  syncAllExistingBots(): Promise<void>
  dispose(): void
}

export function createBotInstructionSyncController(
  options: BotInstructionSyncControllerOptions
): BotInstructionSyncController {
  const { eventBus, sessionService } = options
  const onWarning =
    options.onWarning ??
    ((botId: BotId, message: string) => {
      process.stderr.write(`Harbor bot instruction sync warning (${botId}): ${message}\n`)
    })

  let botService: IBotService | null = null
  let disposed = false

  async function syncSafely(botId: BotId, syncOptions?: SyncBotInstructionsOptions): Promise<void> {
    if (disposed || !botService) return
    try {
      await botService.syncInstructions(botId, syncOptions)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      onWarning(botId, message)
    }
  }

  const unsubscribe = eventBus.subscribe((event) => {
    if (disposed || event.kind !== 'agent' || event.payload.event.type !== 'turn.finished') {
      return
    }
    const session = sessionService.getSession(event.payload.sessionId)
    if (!session?.botId) return
    void syncSafely(session.botId, { onlyIfModified: true })
  })

  return {
    attachBotService(service: IBotService): void {
      botService = service
    },

    async beforeSessionSpawn(session: SessionRecord): Promise<void> {
      if (!session.botId) return
      await syncSafely(session.botId)
    },

    async syncAllExistingBots(): Promise<void> {
      if (disposed || !botService) return
      const bots = botService.list()
      await Promise.all(bots.map((bot) => syncSafely(bot.botId)))
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      unsubscribe()
    }
  }
}
