import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createHarborError, err, isScopeIconKey, normalizePermissionTier, ok, resolveDefaults } from '@harbor/contracts'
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
import type { ISessionService } from '../../session/index.js'
import { buildStarterMemory, buildStarterSoul } from './instruction-builder.js'
import { createBotMemoryStore } from './memory-store.js'

export const BOT_WORKSPACE_ID = '__harbor_bots__'

export interface BotServiceOptions {
  readonly pending?: Map<BotId, Promise<void>>
  readonly storage: ISessionStorage
  readonly eventBus: IEventBus
  readonly sessionService: ISessionService
  readonly botsRootDir: string
  readonly globalInstructionsPath?: string
  readonly maxIndexedNotes?: number
  readonly memoryMaxLines?: number
  readonly memoryMaxChars?: number
  readonly isTaskPluginEnabled?: () => boolean
}

export type {
  CreateBotInput,
  IBotService,
  SyncBotInstructionsOptions,
  UpdateBotInput,
  UpdateBotMemoryInput
}

export function createBotService(options: BotServiceOptions): IBotService {
  const { storage, eventBus, sessionService, botsRootDir } = options
  const fallbackBots = new Map<BotId, BotRecord>()
  const globalInstructionsPath =
    options.globalInstructionsPath ?? path.join(path.dirname(botsRootDir), 'GLOBAL.md')

  const memoryStore = createBotMemoryStore({
    globalInstructionsPath,
    maxIndexedNotes: options.maxIndexedNotes,
    memoryMaxLines: options.memoryMaxLines,
    memoryMaxChars: options.memoryMaxChars,
    isTaskPluginEnabled: options.isTaskPluginEnabled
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
      if (input.icon !== undefined && input.icon !== null && !isScopeIconKey(input.icon)) {
        return err(createHarborError('INVALID_ARGUMENT', `Invalid Bot icon: "${input.icon}"`))
      }
      const purpose =
        input.purpose?.trim() ||
        'Coordinate project sessions on this host. Contact another Bot only when the user asks.'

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

      const now = Date.now()
      const bot: BotRecord = {
        botId,
        name,
        purpose,
        ...(input.icon ? { icon: input.icon } : {}),
        agentKind: input.agentKind,
        homePath,
        createdAtMs: now,
        updatedAtMs: now
      }

      storeUpsert(bot)
      const overrideValues: import('@harbor/contracts').RunDefaults = {
        ...(input.model ? { model: input.model } : {}),
        ...(input.speed ? { speed: input.speed } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.nativeLaunchMode && input.nativeLaunchMode.agent === input.agentKind
          ? { nativeLaunchMode: input.nativeLaunchMode }
          : input.safetyMode
            ? { safetyMode: input.safetyMode }
            : {})
      }
      if (Object.keys(overrideValues).length > 0 && storage.defaults) {
        storage.defaults.save({
          scope: 'bot',
          id: botId,
          version: 0,
          values: overrideValues
        })
        eventBus.publish({ kind: 'settings', payload: { type: 'settings.changed' } })
      }
      eventBus.publish({
        kind: 'bot',
        payload: { type: 'bot.created', bot }
      })

      return ok(bot)
    },

    saveDefaults(row, expectedAgent, nextAgent) {
      return withBot<void>(row.id, async (bot) => {
        if (!storage.saveBotDefaults) return err(createHarborError('UNAVAILABLE', 'Bot settings unavailable'))
        const updatedAtMs = Math.max(Date.now(), bot.updatedAtMs + 1)
        if (bot.agentKind !== expectedAgent || !storage.saveBotDefaults(row, expectedAgent, nextAgent, updatedAtMs)) {
          return err(createHarborError('CONFLICT', 'Bot settings changed on another device'))
        }
        if (nextAgent !== expectedAgent) {
          eventBus.publish({ kind: 'bot', payload: {
            type: 'bot.updated', bot: { ...bot, agentKind: nextAgent, updatedAtMs }
          } })
        }
        return ok(undefined)
      })
    },

    update(input) {
      return withBot(input.botId, async (existing) => {
        const name = input.name.trim()
        if (!name) return err(createHarborError('INVALID_ARGUMENT', 'Bot name must not be empty'))
        if (input.icon !== undefined && input.icon !== null && !isScopeIconKey(input.icon)) {
          return err(createHarborError('INVALID_ARGUMENT', `Invalid Bot icon: "${input.icon}"`))
        }
        const purpose = input.purpose.trim()
        const nextIcon = input.icon === undefined ? existing.icon : (input.icon ?? undefined)
        const nextAgentKind = input.agentKind?.trim() ? input.agentKind.trim() : existing.agentKind
        const agentChanged = nextAgentKind !== existing.agentKind

        let settingsChanged = false
        if (agentChanged || input.safetyMode !== undefined) {
          if (storage.defaults) {
            const currentRow = storage.defaults
              .list()
              .find((r) => r.scope === 'bot' && r.id === existing.botId)
            const nextValues: import('@harbor/contracts').RunDefaults = {
              ...(currentRow?.values ?? {})
            }
            if (agentChanged) {
              delete nextValues.agent
              delete nextValues.codexNetwork
              delete nextValues.model
              delete nextValues.effort
              delete nextValues.speed
              if (nextValues.nativeLaunchMode && nextValues.nativeLaunchMode.agent !== nextAgentKind) {
                delete nextValues.nativeLaunchMode
              }
            }
            if (input.safetyMode !== undefined) {
              const syncedTier =
                input.safetyMode === 'inherit'
                  ? undefined
                  : normalizePermissionTier(input.safetyMode, nextAgentKind)
              if (syncedTier) {
                nextValues.safetyMode = syncedTier
                delete nextValues.nativeLaunchMode
              } else {
                delete nextValues.safetyMode
              }
            }
            if (currentRow || Object.keys(nextValues).length > 0) {
              const prevJson = JSON.stringify(currentRow?.values ?? {})
              const nextJson = JSON.stringify(nextValues)
              if (!currentRow || prevJson !== nextJson) {
                storage.defaults.save({
                  scope: 'bot',
                  id: existing.botId,
                  version: currentRow?.version ?? 0,
                  values: nextValues
                })
                settingsChanged = true
              }
            }
          }
        }

        if (settingsChanged) {
          eventBus.publish({ kind: 'settings', payload: { type: 'settings.changed' } })
        }

        if (
          existing.name === name &&
          existing.purpose === purpose &&
          existing.icon === nextIcon &&
          !agentChanged
        ) {
          return ok(existing)
        }
        // Profile metadata is independent of the live session and user-authored SOUL.md,
        // while managed instruction headers refresh to reflect the latest name/purpose.
        const { icon: _prevIcon, ...rest } = existing
        const next: BotRecord = {
          ...rest,
          name,
          purpose,
          agentKind: nextAgentKind,
          ...(nextIcon ? { icon: nextIcon } : {})
        }
        if (existing.name !== name || existing.purpose !== purpose) {
          await memoryStore.syncInstructions(next).catch(() => {})
        }
        return ok(publishUpdate(next))
      })
    },

    createSession(botId, title, options) {
      return withBot(botId, async (bot) => {
        await memoryStore.syncInstructions(bot).catch(() => {})
        const defaults = resolveDefaults(storage.defaults?.list() ?? [], {
          botId,
          botAgent: bot.agentKind,
          selected: options?.agentKind
        })
        const isSide = Boolean(options?.sideOfSessionId)
        const count = sessionService
          .listSessions(BOT_WORKSPACE_ID)
          .filter((s) => s.botId === botId && !s.sideOfSessionId).length
        const effectiveKind = options?.agentKind ?? defaults.agent ?? bot.agentKind
        const effectiveModel = options?.model ?? defaults.model
        const effectiveEffort = options?.effort ?? defaults.effort
        const effectiveSafety = isSide
          ? (options?.safetyMode ?? 'plan')
          : options?.nativeLaunchMode ? undefined : (options?.safetyMode ?? defaults.safetyMode)
        const nativeLaunchMode = !isSide && !options?.safetyMode
          ? (options?.nativeLaunchMode?.agent === effectiveKind ? options.nativeLaunchMode.value : defaults.nativeLaunchMode)
          : undefined
        if (options?.nativeLaunchMode && options.nativeLaunchMode.agent !== effectiveKind) {
          return err(createHarborError('CONFLICT', '旧任务的启动模式与当前引擎不兼容，请在任务详情改用 Bot 默认权限并检查 Bot 设置'))
        }
        return ok(
          sessionService.createAgentSessionRecord({
            workspaceId: BOT_WORKSPACE_ID,
            cwd: bot.homePath,
            botId,
            sideOfSessionId: options?.sideOfSessionId ?? null,
            agentMode: 'structured',
            agentKind: effectiveKind,
            title: title?.trim() || (isSide ? 'Side chat' : '#' + (count + 1)),
            status: 'dormant',
            launch: {
              ...(effectiveModel ? { model: effectiveModel } : {}),
              speed: options?.speed ?? defaults.speed,
              ...(effectiveEffort ? { effort: effectiveEffort } : {}),
              ...(!isSide && effectiveKind === 'codex' && defaults.codexNetwork ? { codexNetwork: defaults.codexNetwork } : {}),
              ...(effectiveSafety ? { safetyMode: effectiveSafety } : {}),
              ...(nativeLaunchMode ? { nativeLaunchMode } : {}),
              ...(options?.automated ? { automated: true } : {})
            }
          })
        )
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
                !s.sideOfSessionId &&
                s.management !== 'archived'
            )
        ) {
          return err(createHarborError('CONFLICT', 'Archive all Bot conversations first'))
        }
        storeDelete(botId)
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
