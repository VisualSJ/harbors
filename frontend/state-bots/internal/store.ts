import { resourceHost } from '@harbor/contracts'
import {
  RPC_METHOD,
  type AgentKind,
  type BotEvent,
  type BotId,
  type BotMemoryNoteSummary,
  type BotMemorySnapshot,
  type BotRecord,
  type SessionRecord,
  type RpcMethod
} from '@harbor/contracts'
import { create } from 'zustand'
import { sharedProtocolClient } from '../../protocol-client/index.js'

export interface CreateBotParams {
  host?:string
  readonly name: string
  readonly purpose?: string
  readonly icon?: string | null
  readonly agentKind: AgentKind
  readonly model?: string
  readonly effort?: string
  readonly speed?: string
  readonly safetyMode?: import('@harbor/contracts').PermissionTier
  readonly nativeLaunchMode?: { readonly agent: string; readonly value: string }
}

export interface UpdateBotParams {
  readonly botId: BotId
  readonly name: string
  readonly purpose: string
  readonly icon?: string | null
  readonly safetyMode?: import('@harbor/contracts').PermissionTier | 'inherit'
}

export interface UpdateBotMemoryParams {
  readonly botId: BotId
  readonly soulMarkdown?: string
  readonly memoryMarkdown?: string
  readonly expectedSoulHash?: string
  readonly expectedMemoryHash?: string
}

export interface BotMemoryConflictState {
  readonly botId: BotId
  readonly message: string
  readonly conflictedFields: readonly ('soul' | 'memory')[]
  readonly currentSoulHash?: string
  readonly currentMemoryHash?: string
}

export interface BotsState {
  readonly bots: readonly BotRecord[]
  readonly activeBotId: BotId | null
  readonly memoryByBot: Readonly<Record<BotId, BotMemorySnapshot>>
  readonly memoryConflictByBot: Readonly<Record<BotId, BotMemoryConflictState | null>>
  readonly loadingBots: boolean
  readonly creatingBot: boolean
  readonly updatingByBot: Readonly<Record<BotId, boolean>>
  readonly loadingMemoryByBot: Readonly<Record<BotId, boolean>>
  readonly savingMemoryByBot: Readonly<Record<BotId, boolean>>
  readonly createModalOpen: boolean
  readonly removeModalBotId: BotId | null
  readonly conversationModalBotId: BotId | null
  readonly error: string | null

  setActiveBot: (botId: BotId | null) => void
  openCreateModal: () => void
  closeCreateModal: () => void
  openRemoveModal: (botId: BotId) => void
  closeRemoveModal: () => void
  openConversationModal: (botId: BotId) => void
  closeConversationModal: () => void
  loadBots: () => Promise<boolean>
  createConversation: (
    botId: BotId,
    title: string,
    options?: {
      readonly sideOfSessionId?: string
      readonly agentKind?: AgentKind
      readonly model?: string
      readonly effort?: string
      readonly speed?: string
      readonly safetyMode?: import('@harbor/contracts').PermissionTier
      readonly nativeLaunchMode?: { readonly agent: string; readonly value: string }
    }
  ) => Promise<SessionRecord | null>
  createBot: (input: CreateBotParams) => Promise<BotRecord | null>
  updateBot: (input: UpdateBotParams) => Promise<BotRecord | null>
  removeBot: (botId: BotId) => Promise<boolean>
  loadMemory: (botId: BotId) => Promise<BotMemorySnapshot | null>
  saveMemory: (input: UpdateBotMemoryParams) => Promise<BotMemorySnapshot | null>
  clearMemoryConflict: (botId: BotId) => void
  applyBotEvent: (event: BotEvent) => void
  clearError: () => void
  reset: () => void
}

function isBotRecord(raw: unknown): raw is BotRecord {
  if (!raw || typeof raw !== 'object') return false
  const item = raw as Partial<BotRecord>
  return typeof item.botId === 'string' && !!item.botId.trim() &&
    typeof item.name === 'string' && typeof item.agentKind === 'string' &&
    typeof item.purpose === 'string' && typeof item.homePath === 'string' &&
    Number.isFinite(item.createdAtMs) && Number.isFinite(item.updatedAtMs)
}

function extractBotList(raw: unknown): Map<BotId, BotRecord> | null {
  const list = raw && typeof raw === 'object' && 'bots' in raw ? raw.bots : raw
  if (!Array.isArray(list)) return null
  const records = new Map<BotId, BotRecord>()
  for (const item of list) {
    if (!isBotRecord(item) || records.has(item.botId)) return null
    records.set(item.botId, item)
  }
  return records
}

function extractBotRecord(raw: unknown): BotRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const bot = 'bot' in raw ? raw.bot : raw
  return isBotRecord(bot) ? bot : null
}

function isBotMemoryNoteSummary(raw: unknown): raw is BotMemoryNoteSummary {
  if (!raw || typeof raw !== 'object') return false
  const item = raw as Partial<BotMemoryNoteSummary>
  return typeof item.fileName === 'string' && typeof item.title === 'string' && Number.isFinite(item.updatedAtMs)
}

function extractMemorySnapshot(raw: unknown): BotMemorySnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const {
    botId,
    soulMarkdown,
    memoryMarkdown,
    soulHash,
    memoryHash,
    overriddenInstructionFiles,
    noteFiles,
    noteSummaries
  } = raw as Partial<BotMemorySnapshot>
  if (typeof botId !== 'string' || typeof soulMarkdown !== 'string' || typeof memoryMarkdown !== 'string' ||
      !Array.isArray(noteFiles) || !noteFiles.every(name => typeof name === 'string')) return null
  if (soulHash !== undefined && typeof soulHash !== 'string') return null
  if (memoryHash !== undefined && typeof memoryHash !== 'string') return null
  if (overriddenInstructionFiles !== undefined &&
      (!Array.isArray(overriddenInstructionFiles) || !overriddenInstructionFiles.every(name => typeof name === 'string'))) {
    return null
  }
  if (noteSummaries !== undefined &&
      (!Array.isArray(noteSummaries) || !noteSummaries.every(isBotMemoryNoteSummary))) {
    return null
  }
  return {
    botId,
    soulMarkdown,
    memoryMarkdown,
    soulHash: soulHash ?? '',
    memoryHash: memoryHash ?? '',
    overriddenInstructionFiles: overriddenInstructionFiles ?? [],
    noteFiles,
    ...(noteSummaries ? { noteSummaries } : {})
  }
}

function upsertBot(list: readonly BotRecord[], bot: BotRecord): readonly BotRecord[] {
  const index = list.findIndex((item) => item.botId === bot.botId)
  if (index === -1) {
    return [...list, bot]
  }
  return list.map((item, idx) => (idx === index ? bot : item))
}

function parseMemoryConflict(
  botId: BotId,
  message: string,
  details?: Record<string, unknown>
): BotMemoryConflictState {
  const rawFields = Array.isArray(details?.conflictedFields) ? details.conflictedFields : []
  const conflictedFields = rawFields.filter(
    (field): field is 'soul' | 'memory' => field === 'soul' || field === 'memory'
  )
  const currentSoulHash =
    typeof details?.currentSoulHash === 'string' && details.currentSoulHash.length > 0
      ? details.currentSoulHash
      : undefined
  const currentMemoryHash =
    typeof details?.currentMemoryHash === 'string' && details.currentMemoryHash.length > 0
      ? details.currentMemoryHash
      : undefined
  return {
    botId,
    message,
    conflictedFields,
    ...(currentSoulHash ? { currentSoulHash } : {}),
    ...(currentMemoryHash ? { currentMemoryHash } : {})
  }
}

const initialState = {
  bots: [] as readonly BotRecord[],
  activeBotId: null as BotId | null,
  memoryByBot: {} as Readonly<Record<BotId, BotMemorySnapshot>>,
  memoryConflictByBot: {} as Readonly<Record<BotId, BotMemoryConflictState | null>>,
  loadingBots: false,
  creatingBot: false,
  updatingByBot: {} as Readonly<Record<BotId, boolean>>,
  loadingMemoryByBot: {} as Readonly<Record<BotId, boolean>>,
  savingMemoryByBot: {} as Readonly<Record<BotId, boolean>>,
  createModalOpen: false,
  removeModalBotId: null as BotId | null,
  conversationModalBotId: null as BotId | null,
  error: null as string | null
}

// Latest list request owns its event overlay, including removals before the first list.
let pendingList: Map<BotId, BotRecord | null> | null = null

const pendingDetails = {
  updatingByBot: new Map<BotId, symbol>(),
  loadingMemoryByBot: new Map<BotId, symbol>(),
  savingMemoryByBot: new Map<BotId, symbol>()
}

const remoteBotListeners = new Set<(bot: BotRecord) => void>()

export function subscribeRemoteBotUpdated(listener: (bot: BotRecord) => void): () => void {
  remoteBotListeners.add(listener)
  return () => { remoteBotListeners.delete(listener) }
}

// Replies belong to a particular Bot, connection, and request. A removal or
// reset invalidates all three operations before late replies can repopulate data.
async function requestDetail<T extends BotRecord | BotMemorySnapshot>(
  flag: keyof typeof pendingDetails,
  method: RpcMethod,
  params: UpdateBotParams | UpdateBotMemoryParams,
  parse: (raw: unknown) => T | null
): Promise<T | null> {
  const { botId } = params
  const token = Symbol()
  const pending = pendingDetails[flag]
  pending.set(botId, token)
  const connection = sharedProtocolClient.getConnectionSnapshot()
  const set = useBotsStore.setState
  const isMemoryRequest = flag === 'loadingMemoryByBot' || flag === 'savingMemoryByBot'
  set(s => ({
    [flag]: { ...s[flag], [botId]: true },
    ...(isMemoryRequest ? { memoryConflictByBot: { ...s.memoryConflictByBot, [botId]: null } } : {}),
    error: null
  }))
  const res = await sharedProtocolClient.call<unknown>(method, params)
  if (pending.get(botId) !== token) return null
  pending.delete(botId)
  const current = connection === sharedProtocolClient.getConnectionSnapshot()
  const detail = current && res.ok ? parse(res.value) : null
  if (!detail || detail.botId !== botId) {
    if (current && !res.ok && flag === 'savingMemoryByBot' && res.error.code === 'BOT_MEMORY_CONFLICT') {
      const conflict = parseMemoryConflict(botId, res.error.message, res.error.details)
      set(s => ({
        [flag]: { ...s[flag], [botId]: false },
        memoryConflictByBot: { ...s.memoryConflictByBot, [botId]: conflict },
        error: null
      }))
      return null
    }
    const error = res.ok ? 'Invalid ' + method + ' response' : res.error.message
    set(s => ({ [flag]: { ...s[flag], [botId]: false }, error: current ? error : s.error }))
    return null
  }
  if ('agentKind' in detail) {
    if (!resourceHost(botId)) useBotsStore.getState().applyBotEvent({ type: 'bot.updated', bot: detail })
    else for (const listener of remoteBotListeners) listener(detail)
    set(s => ({ updatingByBot: { ...s.updatingByBot, [botId]: false } }))
  } else {
    set(s => ({
      [flag]: { ...s[flag], [botId]: false },
      memoryByBot: { ...s.memoryByBot, [botId]: detail },
      memoryConflictByBot: { ...s.memoryConflictByBot, [botId]: null }
    }))
  }
  return detail
}

export const useBotsStore = create<BotsState>((set, get) => ({
  ...initialState,

  setActiveBot: (botId) => {
    set({ activeBotId: botId })
  },

  openCreateModal: () => {
    set({ error: null, createModalOpen: true })
  },
  closeCreateModal: () => {
    set({ createModalOpen: false })
  },
  openRemoveModal: (botId) => {
    set({ error: null, removeModalBotId: botId })
  },
  closeRemoveModal: () => {
    set({ error: null, removeModalBotId: null })
  },
  openConversationModal: (botId) => {
    set({ error: null, conversationModalBotId: botId })
  },
  closeConversationModal: () => {
    set({ conversationModalBotId: null })
  },

  loadBots: async () => {
    const changes = new Map<BotId, BotRecord | null>()
    pendingList = changes
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ loadingBots: true, error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.BOT_LIST)
    if (pendingList !== changes) return false
    pendingList = null
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) {
      set({ loadingBots: false })
      return false
    }
    // Only an explicit orchestration stop means an empty catalog. Transport
    // errors and denied requests must still fail workspace reconciliation.
    const disabled = !res.ok && res.error.code === 'UNAVAILABLE' &&
      res.error.message === 'Orchestration unavailable. No work queued.'
    const records = res.ok ? extractBotList(res.value) : disabled ? new Map<BotId, BotRecord>() : null
    if (!records) {
      set({ loadingBots: false, error: res.ok ? 'Invalid bot.list response' : res.error.message })
      return false
    }
    for (const [id, bot] of changes) {
      if (bot) records.set(id, bot)
      else records.delete(id)
    }
    const list = [...records.values()]
    const currentActive = get().activeBotId
    const activeStillExists =
      currentActive !== null &&
      (Boolean(resourceHost(currentActive)) || list.some((b) => b.botId === currentActive))
    set({
      bots: list,
      activeBotId: activeStillExists ? currentActive : null,
      loadingBots: false
    })
    return true
  },

  createConversation: async (botId, title, options) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const result = await sharedProtocolClient.call<SessionRecord>(
      RPC_METHOD.BOT_CREATE_SESSION,
      {
        botId,
        title,
        ...(options?.sideOfSessionId ? { sideOfSessionId: options.sideOfSessionId } : {}),
        ...(options?.agentKind ? { agentKind: options.agentKind } : {}),
        ...(options?.model ? { model: options.model } : {}),
        ...(options?.speed ? { speed: options.speed } : {}),
        ...(options?.effort ? { effort: options.effort } : {}),
        ...(options?.safetyMode ? { safetyMode: options.safetyMode } : {}),
        ...(options?.nativeLaunchMode ? { nativeLaunchMode: options.nativeLaunchMode } : {})
      }
    )
    if (connection !== sharedProtocolClient.getConnectionSnapshot() || (!resourceHost(botId) && !get().bots.some(b => b.botId === botId))) return null
    if (!result.ok || result.value?.botId !== botId || !result.value.sessionId) {
      set({ error: result.ok ? 'Invalid Bot session' : result.error.message })
      return null
    }
    return result.value
  },

  createBot: async (input) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ creatingBot: true, error: null })
    const res = await sharedProtocolClient.callHost<unknown>(input.host??"",
      RPC_METHOD.BOT_CREATE,
      {
        name: input.name,
        purpose: input.purpose,
        agentKind: input.agentKind,
        model: input.model,
        ...(input.speed ? { speed: input.speed } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.safetyMode ? { safetyMode: input.safetyMode } : {}),
        ...(input.nativeLaunchMode ? { nativeLaunchMode: input.nativeLaunchMode } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {})
      },
      60_000
    )
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) {
      set({ creatingBot: false })
      return null
    }
    if (!res.ok) {
      set({ creatingBot: false, error: res.error.message })
      return null
    }
    const created = extractBotRecord(res.value)
    if (created && input.host) {
      set({ creatingBot: false })
      for (const listener of remoteBotListeners) listener(created)
      return created
    }
    if (created) {
      pendingList?.set(created.botId, created)
      set((state) => ({
        bots: upsertBot(state.bots, created),
        activeBotId: created.botId,
        creatingBot: false
      }))
    } else {
      set({ creatingBot: false })
    }
    return created
  },

  updateBot: ({ botId, name, purpose, icon, safetyMode }) =>
    requestDetail('updatingByBot', RPC_METHOD.BOT_UPDATE, {
      botId,
      name,
      purpose,
      ...(icon !== undefined ? { icon } : {}),
      ...(safetyMode && { safetyMode })
    }, extractBotRecord),

  removeBot: async (botId) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.BOT_REMOVE, { botId })
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) return false
    if (!res.ok) {
      set({ error: res.error.message })
      return false
    }
    get().applyBotEvent({ type: 'bot.removed', botId })
    return true
  },

  loadMemory: (botId) =>
    requestDetail('loadingMemoryByBot', RPC_METHOD.BOT_GET_MEMORY, { botId }, extractMemorySnapshot),

  saveMemory: (input) => {
    const params: UpdateBotMemoryParams = {
      botId: input.botId,
      ...(input.soulMarkdown !== undefined ? { soulMarkdown: input.soulMarkdown } : {}),
      ...(input.memoryMarkdown !== undefined ? { memoryMarkdown: input.memoryMarkdown } : {}),
      ...(input.expectedSoulHash !== undefined ? { expectedSoulHash: input.expectedSoulHash } : {}),
      ...(input.expectedMemoryHash !== undefined ? { expectedMemoryHash: input.expectedMemoryHash } : {})
    }
    return requestDetail('savingMemoryByBot', RPC_METHOD.BOT_SET_MEMORY, params, extractMemorySnapshot)
  },

  clearMemoryConflict: (botId) =>
    set((state) => ({
      memoryConflictByBot: { ...state.memoryConflictByBot, [botId]: null }
    })),

  applyBotEvent: (event) => {
    if (event.type === 'bot.created' || event.type === 'bot.updated') {
      const current = get().bots.find(bot => bot.botId === event.bot.botId)
      if (current && current.updatedAtMs > event.bot.updatedAtMs) return
      pendingList?.set(event.bot.botId, event.bot)
      set((state) => ({
        bots: upsertBot(state.bots, event.bot)
      }))
      return
    }
    if (event.type === 'bot.removed') {
      pendingList?.set(event.botId, null)
      for (const pending of Object.values(pendingDetails)) pending.delete(event.botId)
      set((state) => {
        const nextBots = state.bots.filter((b) => b.botId !== event.botId)
        const nextMemory = { ...state.memoryByBot }
        delete nextMemory[event.botId]
        const nextConflicts = { ...state.memoryConflictByBot }
        delete nextConflicts[event.botId]
        return {
          bots: nextBots,
          memoryByBot: nextMemory,
          memoryConflictByBot: nextConflicts,
          updatingByBot: { ...state.updatingByBot, [event.botId]: false },
          loadingMemoryByBot: { ...state.loadingMemoryByBot, [event.botId]: false },
          savingMemoryByBot: { ...state.savingMemoryByBot, [event.botId]: false },
          activeBotId: state.activeBotId === event.botId ? null : state.activeBotId
        }
      })
    }
  },

  clearError: () => set({ error: null }),
  reset: () => {
    pendingList = null
    for (const pending of Object.values(pendingDetails)) pending.clear()
    set(initialState)
  }
}))
