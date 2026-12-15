import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createHarborError, err, ok } from '@harbor/contracts'
import type {
  BotId,
  BotRecord,
  CreateBotInput,
  IBotService,
  IEventBus,
  ISessionStorage,
  Result,
  SyncBotInstructionsOptions,
  UpdateBotInput,
  UpdateBotMemoryInput
} from '@harbor/contracts'
import type { IAgentSupervisor } from '../../agent-supervisor/index.js'
import type { ISessionService } from '../../session/index.js'
import { buildStarterMemory, buildStarterSoul } from './instruction-builder.js'
import { createBotMemoryStore } from './memory-store.js'

export const BOT_WORKSPACE_ID = '__harbor_bots__'

export interface BotServiceOptions {
  readonly pending?: Map<BotId, Promise<void>>
  readonly storage: ISessionStorage
  readonly eventBus: IEventBus
  readonly sessionService: ISessionService
  readonly agentSupervisor: IAgentSupervisor
  readonly botsRootDir: string
  readonly globalInstructionsPath?: string
  readonly maxIndexedNotes?: number
  readonly memoryMaxLines?: number
  readonly memoryMaxChars?: number
}

export type {
  CreateBotInput,
  IBotService,
  SyncBotInstructionsOptions,
  UpdateBotInput,
  UpdateBotMemoryInput
}

export function createBotService(options: BotServiceOptions): IBotService {
  const { storage, eventBus, sessionService, agentSupervisor, botsRootDir } = options
  const fallbackBots = new Map<BotId, BotRecord>()
  const globalInstructionsPath =
    options.globalInstructionsPath ?? path.join(path.dirname(botsRootDir), 'GLOBAL.md')

  const memoryStore = createBotMemoryStore({
    globalInstructionsPath,
    maxIndexedNotes: options.maxIndexedNotes,
    memoryMaxLines: options.memoryMaxLines,
    memoryMaxChars: options.memoryMaxChars
  })

  const storeUpsert = (bot: BotRecord): void => {
    if (storage.upsertBot) {
      storage.upsertBot(bot)
    } else {
      fallbackBots.set(bot.botId, bot)
    }
  }

  const storeGet = (botId: BotId): BotRecord | undefined =>
    storage.getBot ? storage.getBot(botId) : fallbackBots.get(botId)

  const storeList = (): readonly BotRecord[] =>
    storage.listBots ? storage.listBots() : [...fallbackBots.values()]

  const storeDelete = (botId: BotId): void => {
    if (storage.deleteBot) {
      storage.deleteBot(botId)
    } else {
      fallbackBots.delete(botId)
    }
  }

  // Serialize per-Bot mutations and syncs so slow disk I/O cannot restore stale metadata or resurrect a removed Bot.
  const pending = options.pending ?? new Map<BotId, Promise<void>>()
  async function withBot<T>(
    id: BotId,
    action: (bot: BotRecord) => Promise<Result<T>>
  ): Promise<Result<T>> {
    const turn = (pending.get(id) ?? Promise.resolve()).then(async () => {
      const bot = storeGet(id)
      if (!bot) return err(createHarborError('NOT_FOUND', `Bot not found: ${id}`))
      return action(bot)
    })
    const done = turn.then(
      () => {},
      () => {}
    )
    pending.set(id, done)
    try {
      return await turn
    } catch (cause) {
      return err(createHarborError('INTERNAL', cause instanceof Error ? cause.message : String(cause)))
    } finally {
      if (pending.get(id) === done) pending.delete(id)
    }
  }

  function publishUpdate(bot: BotRecord): BotRecord {
    const updated = { ...bot, updatedAtMs: Math.max(Date.now(), bot.updatedAtMs + 1) }
    storeUpsert(updated)
    eventBus.publish({ kind: 'bot', payload: { type: 'bot.updated', bot: updated } })
    return updated
  }

  return {
    list(): readonly BotRecord[] {
      return storeList()
    },

    get(botId: BotId): BotRecord | undefined {
      return storeGet(botId)
    },

    async create(input: CreateBotInput): Promise<Result<BotRecord>> {
      const name = input.name.trim()
      if (!name) {
        return err(createHarborError('INVALID_ARGUMENT', 'Bot name must not be empty'))
      }
      const purpose =
        input.purpose?.trim() ||
        'Maintain long-term project memory and coordinate project sessions.'

      const botId: BotId = `bot_${randomUUID().slice(0, 8)}`
      const homePath = path.join(botsRootDir, botId)
      const soulMarkdown = buildStarterSoul(name, purpose)
      const memoryMarkdown = buildStarterMemory(name)

      try {
        await mkdir(path.join(homePath, 'memory'), { recursive: true })
        await writeFile(path.join(homePath, 'SOUL.md'), soulMarkdown + '\n', { flag: 'wx' })
        await writeFile(path.join(homePath, 'MEMORY.md'), memoryMarkdown + '\n', { flag: 'wx' })
        await memoryStore.syncInstructions({ botId, name, purpose, homePath })
      } catch (fsErr) {
        const msg = fsErr instanceof Error ? fsErr.message : String(fsErr)
        return err(createHarborError('INTERNAL', `Failed to initialize Bot Home: ${msg}`))
      }

      const sessionRes = await agentSupervisor.createStructuredAgent({
        workspaceId: BOT_WORKSPACE_ID,
        cwd: homePath,
        kind: input.agentKind,
        title: name,
        model: input.model,
        botId,
        defaultSafetyMode: 'auto'
      })

      if (!sessionRes.ok) {
        memoryStore.forget(botId)
        await rm(homePath, { recursive: true, force: true }).catch(() => {})
        return sessionRes
      }

      const now = Date.now()
      const bot: BotRecord = {
        botId,
        name,
        purpose,
        agentKind: input.agentKind,
        homePath,
        mainSessionId: sessionRes.value.sessionId,
        createdAtMs: now,
        updatedAtMs: now
      }

      storeUpsert(bot)
      eventBus.publish({
        kind: 'bot',
        payload: { type: 'bot.created', bot }
      })

      return ok(bot)
    },

    update(input) {
      return withBot(input.botId, async (existing) => {
        const name = input.name.trim()
        if (!name) return err(createHarborError('INVALID_ARGUMENT', 'Bot name must not be empty'))
        const purpose = input.purpose.trim()
        if (existing.name === name && existing.purpose === purpose) return ok(existing)
        // Profile metadata is independent of the live session and user-authored SOUL.md,
        // while managed instruction headers refresh to reflect the latest name/purpose.
        const next = { ...existing, name, purpose }
        await memoryStore.syncInstructions(next).catch(() => {})
        return ok(publishUpdate(next))
      })
    },

    createSession(botId, title) {
      return withBot(botId, async (bot) => {
        await memoryStore.syncInstructions(bot).catch(() => {})
        const count = sessionService
          .listSessions(BOT_WORKSPACE_ID)
          .filter((s) => s.botId === botId).length
        return agentSupervisor.createStructuredAgent({
          workspaceId: BOT_WORKSPACE_ID,
          cwd: bot.homePath,
          kind: bot.agentKind,
          botId,
          // The spawn hook would enqueue another sync behind this same withBot operation.
          botInstructionsPrepared: true,
          title: title?.trim() || '#' + (count + 1)
        })
      })
    },

    remove(botId) {
      return withBot(botId, async (existing) => {
        if (
          sessionService
            .listSessions()
            .some(
              (s) =>
                s.botId === botId &&
                s.sessionId !== existing.mainSessionId &&
                s.management !== 'archived'
            )
        ) {
          return err(createHarborError('CONFLICT', 'Archive the other Bot conversations first'))
        }
        const archived = await sessionService.archiveBotMain(existing.mainSessionId, botId, () =>
          storeDelete(botId)
        )
        if (!archived.ok) return archived
        memoryStore.forget(botId)
        // Never destroy learned notes on unregister. Leave the unregistered home intact if a move fails.
        await rename(existing.homePath, path.join(botsRootDir, 'archived-' + botId)).catch(() => {
          console.warn('Bot removed; original home retained in place')
        })
        eventBus.publish({ kind: 'bot', payload: { type: 'bot.removed', botId } })
        return ok(undefined)
      })
    },

    getMemory(botId) {
      return withBot(botId, async (bot) => {
        const snapshot = await memoryStore.readAndSync(bot)
        return ok(snapshot)
      })
    },

    setMemory(input) {
      return withBot(input.botId, async (bot) => {
        const updated = await memoryStore.updateMemory(bot, input)
        if (!updated.ok) return updated
        publishUpdate(bot)
        return updated
      })
    },

    async syncInstructions(botId: BotId, syncOptions?: SyncBotInstructionsOptions): Promise<void> {
      await withBot(botId, async (bot) => {
        await memoryStore.syncInstructions(bot, syncOptions)
        return ok(undefined)
      })
    }
  }
}
