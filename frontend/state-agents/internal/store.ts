import { configSelection } from '@harbor/contracts'
import {
  acknowledgeSentDraft,
  appendSessionDraftText,
  beginDraftSend,
  cancelDraftSend,
  publishQueueSnapshotToListeners,
  removeTextDraft
} from './composer.js'
import { onHostId, randomUuid, resourceHost } from '@harbor/contracts'
import {
  ONLINE_PLUGIN_RPC_TIMEOUT_MS,
  RPC_METHOD,
  type ChatAttachmentMeta,
  type ChatAttachmentRef,
  type SessionQueueSnapshot,
  type AgentCatalogEntry,
  type AgentComposerCommand,
  type AgentConfigOption,
  type AgentKind,
  type AgentPluginsResult,
  type AgentPluginOnlineUpdateEntry,
  type AgentQuotaEvent,
  type AgentQuotaSnapshot,
  type ExternalAgentSessionSummary,
  type HarborError,
  type PermissionTier,
  type RequestId,
  type Result,
  type SessionId,
  type SessionRecord,
  type TraceContext,
  type WorkspaceId,
  type WorkspaceMentionEntry
} from '@harbor/contracts'
import { create } from 'zustand'
import { clientTrace, recordClientDiagnostic, sessionFromReply, sharedProtocolClient } from '../../protocol-client/index.js'
import {
  createEmptyAgentSession,
  type AgentSessionModel
} from './agent-reducer.js'
import { createAgentHistory, type AgentHistoryActions, type AgentHistoryState } from './history.js'

export interface CreateAgentParams {
  readonly createdBySessionId?: string
  readonly sideOfSessionId?: SessionId
  readonly workspaceId: WorkspaceId
  readonly agentKind: AgentKind
  readonly mode?: 'structured' | 'pty'
  readonly initialPrompt?: string
  readonly model?: string
  readonly speed?: string
  readonly effort?: string
  readonly useDefaultAgent?: boolean
  readonly defaultSafetyMode?: PermissionTier
  readonly lazy?: boolean
  readonly title?: string
  readonly commandOverride?: string
  readonly argsOverride?: readonly string[]
}

export interface ImportExternalParams {
  readonly workspaceId: WorkspaceId
  readonly agentKind: AgentKind
  readonly externalSessionId: string
  readonly title?: string
}

export interface DraftAttachment {
  readonly key: number
  readonly file: File
  readonly image: boolean
  readonly controller: AbortController
  readonly status: 'uploading' | 'ready' | 'error'
  readonly httpStatus?: number
  readonly meta?: ChatAttachmentMeta
}

export interface HostQuotaState {
  readonly items: readonly AgentQuotaSnapshot[]
  readonly loading: boolean
  readonly refreshingKind: string | null
  readonly error: string | null
  readonly fetchedAtMs?: number
}

export interface HostPluginsState {
  readonly snapshot: AgentPluginsResult | null
  readonly loading: boolean
  readonly error: string | null
  readonly fetchedAtMs?: number
}

export interface OptimisticSubmission {
  readonly clientMessageId: string
  readonly sessionId: SessionId
  readonly rawText: string
  readonly content: string
  readonly attachments: readonly ChatAttachmentMeta[]
  readonly placement: 'turn' | 'queue'
  readonly status: 'sending' | 'failed'
  readonly acked?: boolean
  readonly errorMessage?: string
  readonly beforeSeq: number
  readonly createdAtMs: number
}

let nextAttachmentKey = 0

export interface AgentsState extends AgentHistoryActions {
  readonly chatAttachmentsSupported: boolean
  readonly draftsBySession: Readonly<Record<SessionId, readonly DraftAttachment[]>>
  readonly optimisticBySession: Readonly<Record<SessionId, readonly OptimisticSubmission[]>>
  readonly queuesBySession: Readonly<Record<SessionId, SessionQueueSnapshot>>
  uploadAttachment: (id: SessionId, file: File, signal?: AbortSignal) => ReturnType<typeof sharedProtocolClient.uploadChatAttachment>
  loadAttachmentBlob: (id: SessionId, attachmentId: string, signal?: AbortSignal) => ReturnType<typeof sharedProtocolClient.fetchChatAttachment>
  queueAttachment: (id: SessionId, file: File, image: boolean, retryKey?: number) => Promise<void>
  removeAttachment: (id: SessionId, key: number) => void
  readonly historyBySession: Readonly<Record<SessionId, AgentHistoryState>>
  readonly bySession: Readonly<Record<SessionId, AgentSessionModel>>
  readonly busyBySession: Readonly<Record<SessionId, boolean>>
  readonly updatingConfigBySession: Readonly<Record<SessionId, boolean>>
  readonly errorBySession: Readonly<Record<SessionId, string | null>>
  readonly outcomeUnknownBySession: Readonly<Record<SessionId, boolean>>
  readonly catalog: readonly AgentCatalogEntry[]
  readonly loadingCatalog: boolean
  readonly pluginsByHost: Readonly<Record<string, HostPluginsState>>
  readonly quotasByHost: Readonly<Record<string, HostQuotaState>>
  readonly externalWorkspaceId: WorkspaceId | null
  readonly externalSessions: readonly ExternalAgentSessionSummary[]
  readonly loadingExternal: boolean
  readonly importModalWorkspaceId: WorkspaceId | null
  readonly error: string | null

  openExternalImport: (workspaceId: WorkspaceId) => void
  closeExternalImport: () => void
  loadCatalog: () => Promise<void>
  loadPlugins: (
    host?: string,
    options?: { readonly reload?: boolean; readonly quiet?: boolean }
  ) => Promise<void>
  installPluginLink: (targetPath: string, host?: string) => Promise<Result<AgentPluginsResult>>
  installPluginPackage: (packageBase64: string, host?: string) => Promise<Result<AgentPluginsResult>>
  checkPluginUpdates: (host?: string, registryUrl?: string) => Promise<Result<AgentPluginsResult>>
  installCli: (pluginId: string, host: string) => Promise<Result<AgentPluginsResult>>
  installOnlinePlugin: (
    entry: AgentPluginOnlineUpdateEntry,
    host?: string,
    registryUrl?: string
  ) => Promise<Result<AgentPluginsResult>>
  uninstallPlugin: (
    pluginId: string,
    host?: string,
    options?: { readonly purgeData?: boolean }
  ) => Promise<Result<AgentPluginsResult>>
  loadQuotas: (
    host?: string,
    options?: { readonly refresh?: boolean; readonly agentKind?: AgentKind }
  ) => Promise<void>
  applyQuotaEvent: (event: AgentQuotaEvent) => void
  fetchComposerCommands: (input: {
    readonly sessionId?: SessionId
    readonly workspaceId?: WorkspaceId
    readonly agentKind?: string | null
  }) => Promise<readonly AgentComposerCommand[]>
  searchWorkspaceMentions: (input: {
    readonly sessionId?: SessionId
    readonly workspaceId?: WorkspaceId
    readonly query?: string
    readonly limit?: number
  }) => Promise<readonly WorkspaceMentionEntry[]>
  loadExternalSessions: (workspaceId: WorkspaceId, agentKind?: AgentKind) => Promise<void>
  importExternalSession: (input: ImportExternalParams) => Promise<SessionRecord | null>
  seedFromSession: (session: SessionRecord) => void
  seedFromSessions: (sessions: readonly SessionRecord[]) => void
  removeAgentSession: (sessionId: SessionId) => void
  createAgent: (input: CreateAgentParams) => Promise<SessionRecord | null>
  promoteSideChat: (sessionId: SessionId) => Promise<SessionRecord | null>
  stopChildWorkers: (parentSessionId: SessionId) => Promise<boolean>
  sendTurn: (
    sessionId: SessionId,
    content: string,
    options?: {
      readonly attachments?: readonly ChatAttachmentRef[]
      readonly interrupt?: boolean
      readonly questionReply?: import('@harbor/contracts').AgentQuestionReply
      readonly enqueue?: boolean
      readonly clientMessageId?: string
      readonly parent?: TraceContext
    }
  ) => Promise<boolean>
  applyQueueSnapshot: (sessionId: SessionId, snapshot: SessionQueueSnapshot) => void
  submitOptimisticMessage: (input: {
    readonly sessionId: SessionId
    readonly rawText: string
    readonly content: string
    readonly attachments?: readonly ChatAttachmentMeta[]
    readonly placement: 'turn' | 'queue'
    readonly clientMessageId?: string
    readonly skipDraftClear?: boolean
  }) => Promise<boolean>
  retryOptimisticMessage: (sessionId: SessionId, clientMessageId: string) => Promise<boolean>
  withdrawOptimisticMessage: (
    sessionId: SessionId,
    clientMessageId: string,
    options?: { readonly skipDraftRestore?: boolean }
  ) => OptimisticSubmission | undefined
  dismissOptimisticMessage: (sessionId: SessionId, clientMessageId: string) => void
  approve: (
    sessionId: SessionId,
    requestId: RequestId,
    decision: 'allow' | 'deny',
    reason?: string,
    parent?: TraceContext
  ) => Promise<boolean>
  setConfigOption: (
    sessionId: SessionId,
    configId: string,
    value: string
  ) => Promise<boolean>
  hibernateSession: (sessionId: SessionId) => Promise<boolean>
  clearSessionError: (sessionId: SessionId) => void
  clearError: () => void
  reset: () => void
}

function extractCatalogEntries(raw: unknown): readonly AgentCatalogEntry[] {
  if (Array.isArray(raw)) return raw as AgentCatalogEntry[]
  if (raw && typeof raw === 'object') {
    if ('catalog' in raw && Array.isArray((raw as { catalog?: unknown }).catalog)) {
      return (raw as { catalog: AgentCatalogEntry[] }).catalog
    }
    if ('agents' in raw && Array.isArray((raw as { agents?: unknown }).agents)) {
      return (raw as { agents: AgentCatalogEntry[] }).agents
    }
  }
  return []
}

function extractExternalSessions(raw: unknown): readonly ExternalAgentSessionSummary[] {
  if (Array.isArray(raw)) return raw as ExternalAgentSessionSummary[]
  if (
    raw &&
    typeof raw === 'object' &&
    'sessions' in raw &&
    Array.isArray((raw as { sessions?: unknown }).sessions)
  ) {
    return (raw as { sessions: ExternalAgentSessionSummary[] }).sessions
  }
  return []
}

// Subscribers may receive a replay response after session.removed. Session IDs
// are unique until the shell resets this store for a different daemon.
const removed = new Set<SessionId>()
let generation = 0
let catalogRequest = 0
let externalListRequest = 0
const quotaRequestsByHost = new Map<string, number>()
const pluginRequestsByHost = new Map<string, number>()
const SALVAGED_TRUNCATED_SUFFIX = '…[内容过长已截断]'
const SETTLED_SESSION_STATUSES = new Set(['idle', 'error', 'exited', 'dormant'])

function matchesSalvagedLegacyPrompt(turnPrompt: string | undefined, targetPrompt: string): boolean {
  const actual = (turnPrompt ?? '').trim()
  if (actual === targetPrompt) return true
  if (actual.endsWith(SALVAGED_TRUNCATED_SUFFIX)) {
    const prefix = actual.slice(0, -SALVAGED_TRUNCATED_SUFFIX.length).trimEnd()
    return prefix.length === 0 || targetPrompt.startsWith(prefix)
  }
  return false
}

function reconcileOptimisticWithModel(
  items: readonly OptimisticSubmission[] | undefined,
  model: AgentSessionModel | undefined,
  queueSnapshot?: SessionQueueSnapshot
): readonly OptimisticSubmission[] | undefined {
  if (!items?.length || !model) return items
  const matchedClientIds = new Set<string>()
  for (const turn of model.turns) {
    if (turn.clientMessageId) matchedClientIds.add(turn.clientMessageId)
  }
  const queuedClientIds = new Set<string>()
  for (const qItem of queueSnapshot?.items ?? []) {
    if (qItem.clientMessageId) queuedClientIds.add(qItem.clientMessageId)
  }
  const claimedFallbackTurnIds = new Set<string>()
  let changed = false
  const remaining = items.filter((opt) => {
    if (matchedClientIds.has(opt.clientMessageId)) {
      changed = true
      return false
    }
    if (model.lastSeq > opt.beforeSeq) {
      const targetPrompt = opt.content.trim()
      const legacyTurn = model.turns.find(
        (turn) =>
          !turn.clientMessageId &&
          !claimedFallbackTurnIds.has(turn.turnId) &&
          (
            (matchesSalvagedLegacyPrompt(turn.userPrompt, targetPrompt) &&
              (turn.attachments?.length ?? 0) === opt.attachments.length) ||
            (targetPrompt.length === 0 &&
              opt.attachments.length > 0 &&
              (turn.userPrompt ?? '').startsWith('[附件'))
          )
      )
      if (legacyTurn) {
        claimedFallbackTurnIds.add(legacyTurn.turnId)
        changed = true
        return false
      }
      if (
        opt.status === 'sending' &&
        opt.acked === true &&
        !queuedClientIds.has(opt.clientMessageId) &&
        SETTLED_SESSION_STATUSES.has(model.status)
      ) {
        changed = true
        return false
      }
    } else if (
      opt.status === 'sending' &&
      opt.acked === true &&
      !queuedClientIds.has(opt.clientMessageId) &&
      model.status === 'exited'
    ) {
      changed = true
      return false
    }
    return true
  })
  return changed ? remaining : items
}

function reconcileOptimisticWithQueue(
  items: readonly OptimisticSubmission[] | undefined,
  snapshot: SessionQueueSnapshot
): readonly OptimisticSubmission[] | undefined {
  if (!items?.length) return items
  const head = snapshot.items[0]
  const queuedClientIds = new Set<string>()
  for (const qItem of snapshot.items) {
    if (qItem.clientMessageId) queuedClientIds.add(qItem.clientMessageId)
  }
  let changed = false
  const remaining = items.filter((opt) => {
    if (!queuedClientIds.has(opt.clientMessageId)) return true
    if (opt.placement === 'queue') {
      changed = true
      return false
    }
    // Keep placement === 'turn' bubble smoothly in the chat feed while it sits at queue head
    // (including the initial pre-drain queue.updated frame where snapshot.sending is still undefined).
    // Only hand ownership to QueueStrip if the queue pauses or another item is inserted ahead of it.
    const isActiveHeadTurn =
      !snapshot.paused && Boolean(head && head.clientMessageId === opt.clientMessageId)
    if (!isActiveHeadTurn) {
      changed = true
      return false
    }
    return true
  })
  return changed ? remaining : items
}

const history = createAgentHistory({
  current: id => useAgentsStore.getState().bySession[id],
  removed: id => removed.has(id),
  publish: (id, view, model) => useAgentsStore.setState(state => {
    const prevOpt = state.optimisticBySession[id]
    const nextOpt = model
      ? reconcileOptimisticWithModel(prevOpt, model, state.queuesBySession[id])
      : prevOpt
    let optimisticPatch: Partial<Pick<AgentsState, 'optimisticBySession'>> | undefined
    if (nextOpt !== prevOpt) {
      const copy = { ...state.optimisticBySession }
      if (nextOpt && nextOpt.length > 0) copy[id] = nextOpt
      else delete copy[id]
      optimisticPatch = { optimisticBySession: copy }
    }
    return {
      historyBySession: { ...state.historyBySession, [id]: view },
      ...(model ? { bySession: { ...state.bySession, [id]: model } } : {}),
      ...optimisticPatch
    }
  })
})

function seedModel(session: SessionRecord, existing?: AgentSessionModel): AgentSessionModel {
  const { sessionId, workspaceId, agentMode: mode, agentKind } = session
  const externalSessionId = session.externalSessionId === undefined
    ? existing?.externalSessionId ?? null : session.externalSessionId
  const resumable = session.resumable ?? existing?.resumable ?? false
  // Older daemons lack capabilities. Prefer an already replayed live status
  // unless the list confirms the runtime has exited or gone dormant.
  const status = existing?.lastSeq && !session.capabilities &&
    session.status !== 'exited' && session.status !== 'dormant' ? existing.status : session.status
  const attachmentCapabilities = session.attachmentCapabilities ?? existing?.attachmentCapabilities
  if (existing && existing.attachmentCapabilities?.images === attachmentCapabilities?.images &&
      existing.attachmentCapabilities?.files === attachmentCapabilities?.files && existing.workspaceId === workspaceId && existing.mode === mode &&
      existing.agentKind === agentKind && existing.externalSessionId === externalSessionId &&
      existing.resumable === resumable && existing.status === status) return existing
  const fields = { attachmentCapabilities, mode, agentKind, externalSessionId, resumable, status }
  return existing ? { ...existing, workspaceId, ...fields,
    ...(existing.agentKind !== agentKind ? { configOptions: [], availableCommands: [] } : {})
  } : createEmptyAgentSession(sessionId, workspaceId, fields)
}

function operationStatus(state: AgentsState, id: SessionId, error?: HarborError) {
  return {
    errorBySession: { ...state.errorBySession, [id]: error?.message ?? null },
    outcomeUnknownBySession: { ...state.outcomeUnknownBySession, [id]: error?.code === 'OUTCOME_UNKNOWN' }
  }
}

const initialState = {
  draftsBySession: {} as AgentsState['draftsBySession'],
  optimisticBySession: {} as AgentsState['optimisticBySession'],
  queuesBySession: {} as AgentsState['queuesBySession'],
  historyBySession: {} as Readonly<Record<SessionId, AgentHistoryState>>,
  bySession: {} as Readonly<Record<SessionId, AgentSessionModel>>,
  busyBySession: {} as Readonly<Record<SessionId, boolean>>,
  updatingConfigBySession: {} as Readonly<Record<SessionId, boolean>>,
  errorBySession: {} as Readonly<Record<SessionId, string | null>>,
  outcomeUnknownBySession: {} as Readonly<Record<SessionId, boolean>>,
  catalog: [] as readonly AgentCatalogEntry[],
  loadingCatalog: false,
  pluginsByHost: {} as Readonly<Record<string, HostPluginsState>>,
  quotasByHost: {} as Readonly<Record<string, HostQuotaState>>,
  externalWorkspaceId: null as WorkspaceId | null,
  externalSessions: [] as readonly ExternalAgentSessionSummary[],
  loadingExternal: false,
  importModalWorkspaceId: null as WorkspaceId | null,
  error: null as string | null
}

export const useAgentsStore = create<AgentsState>((set, get) => ({
  ...initialState,
  chatAttachmentsSupported: sharedProtocolClient.chatAttachmentsSupported,
  openExternalImport: (workspaceId) => {
    set({ error: null, importModalWorkspaceId: workspaceId })
  },
  closeExternalImport: () => {
    set({ importModalWorkspaceId: null })
  },
  uploadAttachment: (id, file, signal) => sharedProtocolClient.uploadChatAttachment(id, file, { signal }),
  loadAttachmentBlob: (id, attachmentId, signal) => sharedProtocolClient.fetchChatAttachment(id, attachmentId, { signal }),

  queueAttachment: async (id, file, image, retryKey) => {
    if (removed.has(id)) return
    const controller = new AbortController()
    const key = retryKey ?? ++nextAttachmentKey
    const item: DraftAttachment = { key, file, image, controller, status: 'uploading' }
    const drafts = get().draftsBySession
    const current = drafts[id] ?? []
    const next = retryKey === undefined ? [...current, item] : current.map(d => d.key === key ? item : d)
    set({ draftsBySession: { ...drafts, [id]: next } })
    const result = await get().uploadAttachment(id, file, controller.signal)
    if (controller.signal.aborted) return
    const updated: DraftAttachment = result.ok
      ? { ...item, status: 'ready', meta: result.value, image: result.value.kind === 'image' }
      : { ...item, status: 'error', httpStatus: typeof result.error.details?.status === 'number' ? result.error.details.status : undefined }
    set(state => ({
      draftsBySession: {
        ...state.draftsBySession,
        [id]: state.draftsBySession[id]!.map(d => d === item ? updated : d)
      }
    }))
  },

  removeAttachment: (id, key) => {
    const drafts = get().draftsBySession
    const current = drafts[id] ?? []
    current.find(d => d.key === key)?.controller.abort()
    set({ draftsBySession: { ...drafts, [id]: current.filter(d => d.key !== key) } })
  },

  loadCatalog: async () => {
    const request = ++catalogRequest
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ loadingCatalog: true })
    const res = await sharedProtocolClient.call<readonly AgentCatalogEntry[]>(
      RPC_METHOD.AGENT_CATALOG
    )
    if (request !== catalogRequest) return
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) {
      set({ loadingCatalog: false })
      return
    }
    if (!res.ok) {
      set({ loadingCatalog: false, error: res.error.message })
      return
    }
    set({
      catalog: extractCatalogEntries(res.value),
      loadingCatalog: false
    })
  },

  loadExternalSessions: async (workspaceId, agentKind) => {
    const request = ++externalListRequest
    const connection = sharedProtocolClient.getConnectionSnapshot()
    // The import dialog has one owner. Do not offer the last project's entries
    // while waiting for a response, even if the replacement request fails.
    set({ externalWorkspaceId: workspaceId, externalSessions: [], loadingExternal: true, error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.AGENT_LIST_EXTERNAL, {
      workspaceId,
      ...(agentKind ? { agentKind } : {})
    })
    if (request !== externalListRequest) return
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) {
      set({ externalWorkspaceId: null, loadingExternal: false })
      return
    }
    if (!res.ok) {
      set({ externalWorkspaceId: null, loadingExternal: false, error: res.error.message })
      return
    }
    set({
      externalSessions: extractExternalSessions(res.value),
      loadingExternal: false
    })
  },

  importExternalSession: async (input) => {
    const current = generation
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.AGENT_IMPORT_EXTERNAL, input)
    if (current !== generation || connection !== sharedProtocolClient.getConnectionSnapshot()) return null
    if (!res.ok) {
      set({ error: res.error.message })
      return null
    }
    const session = sessionFromReply(res.value, input.workspaceId)
    if (!session) {
      set({ error: 'Invalid agent.importExternal response' })
      return null
    }
    if (removed.has(session.sessionId)) return null
    set((state) => ({
      externalSessions: state.externalWorkspaceId === input.workspaceId
        ? state.externalSessions.filter(item =>
          item.agentKind !== input.agentKind || item.externalSessionId !== input.externalSessionId)
        : state.externalSessions,
      bySession: {
        ...state.bySession,
        [session.sessionId]:
          state.bySession[session.sessionId] ??
          createEmptyAgentSession(session.sessionId, session.workspaceId, {
            attachmentCapabilities: session.attachmentCapabilities,
            agentKind: session.agentKind,
            mode: session.agentMode,
            status: session.status,
            externalSessionId: session.externalSessionId ?? input.externalSessionId,
            resumable: session.resumable ?? true
          })
      }
    }))
    return session
  },

  seedFromSession: (session) => get().seedFromSessions([session]),

  seedFromSessions: (sessions) => {
    // An archive transition can release a live channel and clear approvals.
    // Merge only after those changes have reached the store.
    for (const session of sessions) {
      if (!removed.has(session.sessionId)) history.seed(session)
    }
    set((state) => {
      let bySession: Record<SessionId, AgentSessionModel> | undefined
      for (const session of sessions) {
        const id = session.sessionId
        if (removed.has(id)) continue
        const existing = (bySession ?? state.bySession)[id]
        const next = seedModel(session, existing)
        if (existing === next) continue
        bySession ??= { ...state.bySession }
        bySession[id] = next
      }
      return bySession ? { bySession } : state
    })
  },

  removeAgentSession: (sessionId) => {
    if (!resourceHost(sessionId)) {
      removed.add(sessionId)
      removeTextDraft(sessionId)
    }
    history.remove(sessionId)
    for (const item of get().draftsBySession[sessionId] ?? []) item.controller.abort()
    set((state) => {
      if (
        !(sessionId in state.draftsBySession) &&
        !(sessionId in state.optimisticBySession) &&
        !(sessionId in state.queuesBySession) &&
        !(sessionId in state.historyBySession) &&
        !(sessionId in state.bySession) &&
        !(sessionId in state.busyBySession) &&
        !(sessionId in state.updatingConfigBySession) &&
        !(sessionId in state.errorBySession) &&
        !(sessionId in state.outcomeUnknownBySession)
      ) {
        return state
      }
      const draftsBySession = { ...state.draftsBySession }
      delete draftsBySession[sessionId]
      const optimisticBySession = { ...state.optimisticBySession }
      delete optimisticBySession[sessionId]
      const queuesBySession = { ...state.queuesBySession }
      delete queuesBySession[sessionId]
      const nextHistory = { ...state.historyBySession }
      delete nextHistory[sessionId]
      const nextBySession = { ...state.bySession }
      delete nextBySession[sessionId]
      const nextBusy = { ...state.busyBySession }
      delete nextBusy[sessionId]
      const nextUpdatingConfig = { ...state.updatingConfigBySession }
      delete nextUpdatingConfig[sessionId]
      const nextErrors = { ...state.errorBySession }
      delete nextErrors[sessionId]
      const nextUnknown = { ...state.outcomeUnknownBySession }
      delete nextUnknown[sessionId]
      return {
        draftsBySession,
        optimisticBySession,
        queuesBySession,
        historyBySession: nextHistory,
        bySession: nextBySession,
        busyBySession: nextBusy,
        updatingConfigBySession: nextUpdatingConfig,
        errorBySession: nextErrors,
        outcomeUnknownBySession: nextUnknown
      }
    })
  },

  retainHistory: history.retainHistory,
  loadOlder: history.loadOlder,
  retryHistory: history.retryHistory,
  setHistoryConnected: history.setHistoryConnected,
  applyAgentEvent: history.applyAgentEvent,
  notifyHistoryGap: history.notifyHistoryGap,

  createAgent: async (input) => {
    const current = generation
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.AGENT_CREATE, {
      workspaceId: input.workspaceId,
      createdBySessionId: input.createdBySessionId,
      ...(input.sideOfSessionId ? { sideOfSessionId: input.sideOfSessionId } : {}),
      agentKind: input.agentKind,
      ...(input.useDefaultAgent ? { useDefaultAgent: true } : {}),
      mode: input.mode ?? 'structured',
      initialPrompt: input.initialPrompt,
      model: input.model,
      ...(input.speed ? { speed: input.speed } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.defaultSafetyMode ? { defaultSafetyMode: input.defaultSafetyMode } : {}),
      lazy: input.lazy,
      title: input.title,
      commandOverride: input.commandOverride,
      argsOverride: input.argsOverride
    })
    if (current !== generation || connection !== sharedProtocolClient.getConnectionSnapshot()) return null
    if (!res.ok) {
      set({ error: res.error.message })
      return null
    }
    const session = sessionFromReply(res.value, input.workspaceId)
    if (!session) {
      set({ error: 'Invalid agent.create response' })
      return null
    }
    if (removed.has(session.sessionId)) return null
    // An unopened session may already have a newer lifecycle notification
    // even though its history cursor is still zero.
    if (!get().bySession[session.sessionId]) get().seedFromSession(session)
    return session
  },

  applyQueueSnapshot: (sessionId, snapshot) => {
    if (removed.has(sessionId)) return
    set((state) => {
      const prevQueue = state.queuesBySession[sessionId]
      if (prevQueue && prevQueue.version > snapshot.version) return state
      const prevOpt = state.optimisticBySession[sessionId]
      const afterQueue = reconcileOptimisticWithQueue(prevOpt, snapshot)
      const nextOpt = reconcileOptimisticWithModel(afterQueue, state.bySession[sessionId], snapshot)
      let optimisticPatch: Partial<Pick<AgentsState, 'optimisticBySession'>> | undefined
      if (nextOpt !== prevOpt) {
        const copy = { ...state.optimisticBySession }
        if (nextOpt && nextOpt.length > 0) copy[sessionId] = nextOpt
        else delete copy[sessionId]
        optimisticPatch = { optimisticBySession: copy }
      }
      return {
        queuesBySession: { ...state.queuesBySession, [sessionId]: snapshot },
        ...optimisticPatch
      }
    })
    publishQueueSnapshotToListeners(sessionId, snapshot)
  },

  submitOptimisticMessage: async (input) => {
    const { sessionId, rawText, content, placement } = input
    if (removed.has(sessionId)) return false
    const currentGen = generation
    const clientMessageId = input.clientMessageId ?? randomUuid()
    const attachments = input.attachments ?? []
    const refs: readonly ChatAttachmentRef[] = attachments.map(({ id }) => ({ id }))
    const beforeSeq = get().bySession[sessionId]?.lastSeq ?? 0
    const trace = clientTrace()
    const rpcName = placement === 'queue' ? RPC_METHOD.AGENT_QUEUE : RPC_METHOD.AGENT_SEND_TURN
    recordClientDiagnostic({
      trace,
      name: rpcName,
      sessionId,
      phase: 'request',
      source: 'state',
      target: 'client'
    })

    if (!input.skipDraftClear) {
      beginDraftSend(sessionId, rawText, true)
    }

    const existingHistory = get().historyBySession[sessionId]
    if (existingHistory?.error && !existingHistory.olderFailed) {
      void get().retryHistory(sessionId)
    }

    set((state) => {
      const existingList = state.optimisticBySession[sessionId] ?? []
      const retryIdx = existingList.findIndex((it) => it.clientMessageId === clientMessageId)
      const entry: OptimisticSubmission = {
        clientMessageId,
        sessionId,
        rawText,
        content,
        attachments,
        placement,
        status: 'sending',
        beforeSeq: retryIdx !== -1 ? existingList[retryIdx]!.beforeSeq : beforeSeq,
        createdAtMs: retryIdx !== -1 ? existingList[retryIdx]!.createdAtMs : Date.now()
      }
      const nextList =
        retryIdx !== -1
          ? existingList.map((it, i) => (i === retryIdx ? entry : it))
          : [...existingList, entry]
      // Immediately clear only the submitted ready attachment chips at 0ms.
      const drafts = state.draftsBySession
      const remainingDrafts = refs.length
        ? drafts[sessionId]?.filter((d) => !refs.some((ref) => ref.id === d.meta?.id))
        : undefined
      return {
        optimisticBySession: { ...state.optimisticBySession, [sessionId]: nextList },
        draftsBySession: remainingDrafts ? { ...drafts, [sessionId]: remainingDrafts } : drafts,
        ...operationStatus(state, sessionId),
        error: null
      }
    })

    const res =
      placement === 'queue'
        ? await sharedProtocolClient.call<SessionQueueSnapshot>(
            RPC_METHOD.AGENT_QUEUE,
            {
              sessionId,
              action: 'add',
              content,
              clientMessageId,
              version: get().queuesBySession[sessionId]?.version ?? 0,
              ...(refs.length ? { attachments: refs } : {})
            },
            undefined,
            { parent: trace }
          )
        : await sharedProtocolClient.sendAgentTurn(sessionId, content, {
            ...(refs.length ? { attachments: refs } : {}),
            clientMessageId,
            enqueue: true,
            parent: trace
          })

    if (generation !== currentGen || removed.has(sessionId)) {
      if (!input.skipDraftClear) cancelDraftSend(sessionId)
      return false
    }

    if (!res.ok) {
      if (!input.skipDraftClear) cancelDraftSend(sessionId)
      set((state) => {
        const list = state.optimisticBySession[sessionId]
        if (!list?.some((it) => it.clientMessageId === clientMessageId)) {
          return state
        }
        return {
          optimisticBySession: {
            ...state.optimisticBySession,
            [sessionId]: list.map((it) =>
              it.clientMessageId === clientMessageId
                ? { ...it, status: 'failed' as const, errorMessage: res.error.message }
                : it
            )
          }
        }
      })
      recordClientDiagnostic({
        trace,
        name: rpcName,
        sessionId,
        phase: 'failed',
        source: 'client',
        target: 'state',
        code: res.error.code,
        outcome: res.error.code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'error'
      })
      return false
    }

    if (!input.skipDraftClear) {
      acknowledgeSentDraft(sessionId, rawText)
    }

    set((state) => {
      const list = state.optimisticBySession[sessionId]
      if (!list?.some((it) => it.clientMessageId === clientMessageId && !it.acked)) return state
      return {
        optimisticBySession: {
          ...state.optimisticBySession,
          [sessionId]: list.map((it) =>
            it.clientMessageId === clientMessageId ? { ...it, acked: true } : it
          )
        }
      }
    })

    const rawVal = res.value as
      | (SessionQueueSnapshot & { readonly queue?: undefined })
      | { readonly queue?: SessionQueueSnapshot }
      | undefined
    const returnedQueue: SessionQueueSnapshot | undefined =
      rawVal && 'queue' in rawVal && rawVal.queue
        ? rawVal.queue
        : rawVal && 'items' in rawVal && Array.isArray(rawVal.items) && typeof rawVal.version === 'number'
          ? (rawVal as SessionQueueSnapshot)
          : undefined
    if (returnedQueue) {
      get().applyQueueSnapshot(sessionId, returnedQueue)
    }
    // Re-check against any turn.started that arrived while the RPC was in flight.
    set((state) => {
      const prevOpt = state.optimisticBySession[sessionId]
      const nextOpt = reconcileOptimisticWithModel(
        prevOpt,
        state.bySession[sessionId],
        state.queuesBySession[sessionId]
      )
      if (nextOpt === prevOpt) return state
      const copy = { ...state.optimisticBySession }
      if (nextOpt && nextOpt.length > 0) copy[sessionId] = nextOpt
      else delete copy[sessionId]
      return { optimisticBySession: copy }
    })

    recordClientDiagnostic({
      trace,
      name: rpcName,
      sessionId,
      phase: 'completed',
      source: 'client',
      target: 'state',
      outcome: 'ok'
    })
    return true
  },

  retryOptimisticMessage: async (sessionId, clientMessageId) => {
    const item = get().optimisticBySession[sessionId]?.find(
      (it) => it.clientMessageId === clientMessageId
    )
    if (!item || item.status !== 'failed') return false
    return get().submitOptimisticMessage({
      sessionId,
      rawText: item.rawText,
      content: item.content,
      attachments: item.attachments,
      placement: item.placement,
      clientMessageId: item.clientMessageId,
      skipDraftClear: true
    })
  },

  withdrawOptimisticMessage: (sessionId, clientMessageId, options) => {
    const list = get().optimisticBySession[sessionId]
    const item = list?.find((it) => it.clientMessageId === clientMessageId)
    if (!item) return undefined
    const remaining = list!.filter((it) => it.clientMessageId !== clientMessageId)
    set((state) => {
      const copy = { ...state.optimisticBySession }
      if (remaining.length > 0) copy[sessionId] = remaining
      else delete copy[sessionId]
      return { optimisticBySession: copy }
    })
    if (!options?.skipDraftRestore && item.rawText) {
      appendSessionDraftText(sessionId, item.rawText)
    }
    return item
  },

  dismissOptimisticMessage: (sessionId, clientMessageId) => {
    get().withdrawOptimisticMessage(sessionId, clientMessageId, { skipDraftRestore: true })
  },

  sendTurn: async (sessionId, content, options) => {
    if (removed.has(sessionId) || get().busyBySession[sessionId]) {
      if (!options?.interrupt && !options?.questionReply) cancelDraftSend(sessionId)
      return false
    }
    const current = generation
    const trace = clientTrace(options?.parent)
    const name = RPC_METHOD.AGENT_SEND_TURN
    recordClientDiagnostic({ trace, name, sessionId, phase: 'request', source: 'state', target: 'client' })
    if (!options?.interrupt) {
      const existingHistory = get().historyBySession[sessionId]
      if (existingHistory?.error && !existingHistory.olderFailed) {
        void get().retryHistory(sessionId)
      }
    }
    set((state) => ({
      busyBySession: { ...state.busyBySession, [sessionId]: true },
      ...operationStatus(state, sessionId),
      error: null
    }))
    const res = await sharedProtocolClient.sendAgentTurn(sessionId, content, { ...options, parent: trace })
    if (generation !== current || removed.has(sessionId)) {
      if (!options?.interrupt && !options?.questionReply) cancelDraftSend(sessionId)
      return false
    }
    if (!res.ok) {
      if (!options?.interrupt && !options?.questionReply) cancelDraftSend(sessionId)
      set((state) => ({
        busyBySession: { ...state.busyBySession, [sessionId]: false },
        error: res.error.message,
        ...operationStatus(state, sessionId, res.error)
      }))
      recordClientDiagnostic({
        trace, name, sessionId, phase: 'failed', source: 'client', target: 'state', code: res.error.code,
        outcome: res.error.code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'error'
      })
      return false
    }
    if (!options?.interrupt && !options?.questionReply) {
      acknowledgeSentDraft(sessionId, content)
    }
    set(state => {
      const drafts = state.draftsBySession
      const sent = options?.attachments
      const remaining = sent?.length
        ? drafts[sessionId]?.filter(d => !sent.some(ref => ref.id === d.meta?.id))
        : undefined
      let optimisticPatch: Partial<Pick<AgentsState, 'optimisticBySession'>> | undefined
      if (options?.interrupt) {
        const prevOpt = state.optimisticBySession[sessionId]
        if (prevOpt?.length) {
          const queuedClientIds = new Set(
            (state.queuesBySession[sessionId]?.items ?? [])
              .map((q) => q.clientMessageId)
              .filter((cid): cid is string => Boolean(cid))
          )
          const filtered = prevOpt.filter(
            (opt) => !(opt.status === 'sending' && opt.acked && !queuedClientIds.has(opt.clientMessageId))
          )
          if (filtered.length !== prevOpt.length) {
            const copy = { ...state.optimisticBySession }
            if (filtered.length > 0) copy[sessionId] = filtered
            else delete copy[sessionId]
            optimisticPatch = { optimisticBySession: copy }
          }
        }
      }
      return {
        draftsBySession: remaining ? { ...drafts, [sessionId]: remaining } : drafts,
        busyBySession: { ...state.busyBySession, [sessionId]: false },
        ...operationStatus(state, sessionId),
        ...optimisticPatch
      }
    })
    recordClientDiagnostic({ trace, name, sessionId, phase: 'completed', source: 'client', target: 'state', outcome: 'ok' })
    return true
  },

  stopChildWorkers: async (parentSessionId) => {
    if (removed.has(parentSessionId) || get().busyBySession[parentSessionId]) {
      return false
    }
    const current = generation
    const host = resourceHost(parentSessionId)
    const rawParentId = host ? onHostId(host, parentSessionId) : parentSessionId
    set((state) => ({
      busyBySession: { ...state.busyBySession, [parentSessionId]: true },
      ...operationStatus(state, parentSessionId),
      error: null
    }))
    const res = host
      ? await sharedProtocolClient.callHost<unknown>(host, RPC_METHOD.WORKER_STOP, {
          parentSessionId: rawParentId,
          all: true
        })
      : await sharedProtocolClient.call<unknown>(RPC_METHOD.WORKER_STOP, {
          parentSessionId: rawParentId,
          all: true
        })
    if (generation !== current || removed.has(parentSessionId)) return false
    set((state) => ({
      busyBySession: { ...state.busyBySession, [parentSessionId]: false },
      ...operationStatus(state, parentSessionId, res.ok ? undefined : res.error),
      error: res.ok ? null : res.error.message
    }))
    return res.ok
  },

  approve: async (sessionId, requestId, decision, reason, parent) => {
    const pending = get().bySession[sessionId]?.approvals
    if (removed.has(sessionId) || get().busyBySession[sessionId] || !history.approvalsReady(sessionId) ||
        !pending?.some(item => item.requestId === requestId && item.status === 'pending')) return false
    const current = generation
    const trace = clientTrace(parent ?? history.approvalTrace(sessionId, requestId))
    const action = { trace, name: RPC_METHOD.AGENT_APPROVE, sessionId, approvalId: requestId }
    recordClientDiagnostic({ ...action, phase: 'request', source: 'state', target: 'client' })
    set((state) => ({
      busyBySession: { ...state.busyBySession, [sessionId]: true },
      ...operationStatus(state, sessionId),
      error: null
    }))
    const res = await sharedProtocolClient.request(RPC_METHOD.AGENT_APPROVE, {
      sessionId,
      requestId,
      decision,
      reason
    }, { parent: trace })
    if (generation !== current || removed.has(sessionId)) return false
    const error = res.ok ? undefined : res.error
    // A request in-flight at disconnect must never regain authority just
    // because its local wait ended. Require a new server snapshot first.
    if (get().bySession[sessionId]?.approvals.some(item => item.requestId === requestId) &&
        (!error || ['OUTCOME_UNKNOWN', 'TIMEOUT', 'NOT_FOUND', 'CONFLICT'].includes(error.code))) {
      history.recheckApprovals(sessionId)
    }
    set((state) => ({
      busyBySession: { ...state.busyBySession, [sessionId]: false },
      ...(error ? { error: error.message } : {}),
      ...operationStatus(state, sessionId, error)
    }))
    recordClientDiagnostic({
      ...action, phase: error ? 'failed' : 'completed', source: 'client', target: 'state',
      code: error?.code, outcome: !error ? 'ok' : error.code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'error'
    })
    return res.ok
  },

  setConfigOption: async (sessionId, configId, value) => {
    if (removed.has(sessionId)) return false
    const current = generation
    if (get().updatingConfigBySession[sessionId]) return false
    const previousOptions = get().bySession[sessionId]?.configOptions
    const adapter = get().bySession[sessionId]?.agentKind
    const selection = adapter ? configSelection(adapter, configId, value) : undefined
    set((state) => ({
      updatingConfigBySession: { ...state.updatingConfigBySession, [sessionId]: true },
      ...operationStatus(state, sessionId),
      error: null
    }))
    const res = await sharedProtocolClient.call<{
      readonly sessionId?: SessionId
      readonly options?: readonly AgentConfigOption[]
    }>(RPC_METHOD.AGENT_SET_CONFIG, {
      sessionId,
      configId,
      ...(selection !== undefined ? { selection } : {}),
      value
    })
    if (generation !== current || removed.has(sessionId)) return false
    if (!res.ok) {
      set((state) => ({
        updatingConfigBySession: { ...state.updatingConfigBySession, [sessionId]: false },
        error: res.error.message,
        ...operationStatus(state, sessionId, res.error)
      }))
      return false
    }
    const returnedOptions = Array.isArray(res.value?.options) ? res.value.options : null
    set((state) => {
      const existing = state.bySession[sessionId]
      return {
        updatingConfigBySession: { ...state.updatingConfigBySession, [sessionId]: false },
        ...operationStatus(state, sessionId),
        ...(existing && existing.configOptions === previousOptions && returnedOptions
          ? {
              bySession: {
                ...state.bySession,
                [sessionId]: {
                  ...existing,
                  configOptions: returnedOptions
                }
              }
            }
          : {})
      }
    })
    return true
  },

  hibernateSession: async (sessionId) => {
    if (removed.has(sessionId)) return false
    const current = generation
    set((state) => ({
      busyBySession: { ...state.busyBySession, [sessionId]: true },
      ...operationStatus(state, sessionId),
      error: null
    }))
    const res = await sharedProtocolClient.call<{ readonly session?: SessionRecord }>(
      RPC_METHOD.AGENT_HIBERNATE,
      { sessionId }
    )
    if (generation !== current || removed.has(sessionId)) return false
    if (!res.ok) {
      set((state) => ({
        busyBySession: { ...state.busyBySession, [sessionId]: false },
        error: res.error.message,
        ...operationStatus(state, sessionId, res.error)
      }))
      return false
    }
    // The lifecycle notification carries the authoritative state. A delayed
    // acknowledgement must not turn a session that has since resumed dormant.
    set((state) => ({
      busyBySession: { ...state.busyBySession, [sessionId]: false }
    }))
    return true
  },

  promoteSideChat: async (sessionId) => {
    const current = generation
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.SESSION_PROMOTE_SIDE_CHAT, {
      sessionId
    })
    if (current !== generation || connection !== sharedProtocolClient.getConnectionSnapshot()) return null
    if (!res.ok) {
      set({ error: res.error.message })
      return null
    }
    return sessionFromReply(res.value)
  },

  clearSessionError: (sessionId) =>
    set((state) => {
      const current = state.errorBySession[sessionId] ?? null
      return {
        error: current && state.error === current ? null : state.error,
        ...operationStatus(state, sessionId)
      }
    }),
  clearError: () => set({ error: null }),
  loadPlugins: async (host = '', options) => {
    const key = host || ''
    const request = (pluginRequestsByHost.get(key) ?? 0) + 1
    pluginRequestsByHost.set(key, request)
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const currentGen = generation

    if (!options?.quiet) set((state) => {
      const prev = state.pluginsByHost[key]
      return {
        pluginsByHost: {
          ...state.pluginsByHost,
          [key]: {
            snapshot: prev?.snapshot ?? null,
            loading: true,
            error: null,
            ...(prev?.fetchedAtMs !== undefined ? { fetchedAtMs: prev.fetchedAtMs } : {})
          }
        }
      }
    })

    const action = options?.reload ? 'reload' as const : 'list' as const
    const params = options?.quiet && get().pluginsByHost[key]?.snapshot?.transfers
      ? { action, progressOnly: true as const } : { action }
    const res = key
      ? await sharedProtocolClient.callHost<AgentPluginsResult>(
          key,
          RPC_METHOD.AGENT_PLUGINS,
          params
        )
      : await sharedProtocolClient.request('agent.plugins', params)

    if (
      currentGen !== generation ||
      pluginRequestsByHost.get(key) !== request ||
      connection !== sharedProtocolClient.getConnectionSnapshot()
    ) {
      return
    }

    if (!res.ok) {
      set((state) => {
        const prev = state.pluginsByHost[key]
        return {
          pluginsByHost: {
            ...state.pluginsByHost,
            [key]: {
              snapshot: prev?.snapshot ?? null,
              loading: false,
              error: res.error.message,
              ...(prev?.fetchedAtMs !== undefined ? { fetchedAtMs: prev.fetchedAtMs } : {})
            }
          }
        }
      })
      return
    }

    set((state) => ({
      ...(key === '' && Array.isArray(res.value.catalog)
        ? { catalog: res.value.catalog }
        : {}),
      pluginsByHost: {
        ...state.pluginsByHost,
        [key]: {
          snapshot: res.value,
          loading: false,
          error: null,
          fetchedAtMs: Date.now()
        }
      }
    }))
  },
  installPluginLink: async (targetPath, host = '') => {
    const input = { action: 'installLink' as const, targetPath }
    const res = host
      ? await sharedProtocolClient.callHost<AgentPluginsResult>(host, 'agent.plugins', input)
      : await sharedProtocolClient.request('agent.plugins', input)
    if (res.ok)
      set((state) => ({
        ...(!host ? { catalog: res.value.catalog } : {}),
        pluginsByHost: {
          ...state.pluginsByHost,
          [host]: { snapshot: res.value, loading: false, error: null, fetchedAtMs: Date.now() }
        }
      }))
    return res
  },
  installPluginPackage: async (packageBase64, host = '') => {
    const input = { action: 'installPackage' as const, packageBase64 }
    const res = host
      ? await sharedProtocolClient.callHost<AgentPluginsResult>(host, 'agent.plugins', input, 30_000)
      : await sharedProtocolClient.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, input, 30_000)
    if (res.ok)
      set((state) => ({
        ...(!host ? { catalog: res.value.catalog } : {}),
        pluginsByHost: {
          ...state.pluginsByHost,
          [host]: { snapshot: res.value, loading: false, error: null, fetchedAtMs: Date.now() }
        }
      }))
    return res
  },
  checkPluginUpdates: async (host = '', registryUrl) => {
    const input = {
      action: 'checkUpdates' as const,
      ...(registryUrl ? { registryUrl } : {})
    }
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const gen = generation
    const request = (pluginRequestsByHost.get(host) ?? 0) + 1
    pluginRequestsByHost.set(host, request)
    const res = host
      ? await sharedProtocolClient.callHost<AgentPluginsResult>(host, 'agent.plugins', input, ONLINE_PLUGIN_RPC_TIMEOUT_MS)
      : await sharedProtocolClient.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, input, ONLINE_PLUGIN_RPC_TIMEOUT_MS)
    if (gen !== generation || connection !== sharedProtocolClient.getConnectionSnapshot()) return res
    if (pluginRequestsByHost.get(host) !== request) {
      // Another task or poll raced this snapshot. Read the authoritative combined state.
      await get().loadPlugins(host, { quiet: true })
    } else if (res.ok)
      set((state) => ({
        ...(!host ? { catalog: res.value.catalog } : {}),
        pluginsByHost: {
          ...state.pluginsByHost,
          [host]: { snapshot: res.value, loading: false, error: null, fetchedAtMs: Date.now() }
        }
      }))
    return res
  },
  installCli: async (pluginId, host) => {
    const input = { action: 'installCli', pluginId, confirmCli: true } as const
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const gen = generation
    const res = host
      ? await sharedProtocolClient.callHost<AgentPluginsResult>(host, 'agent.plugins', input, 125_000)
      : await sharedProtocolClient.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, input, 125_000)
    if (res.ok && gen === generation && connection === sharedProtocolClient.getConnectionSnapshot()) {
      await get().loadPlugins(host)
    }
    return res
  },
  installOnlinePlugin: async (entry, host = '', registryUrl) => {
    const input = {
      action: 'installOnline' as const,
      pluginId: entry.id,
      expectedPackage: { version: entry.remoteVersion, sha256: entry.sha256, downloadUrl: entry.downloadUrl },
      ...(registryUrl ? { registryUrl } : {})
    }
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const gen = generation
    const request = (pluginRequestsByHost.get(host) ?? 0) + 1
    pluginRequestsByHost.set(host, request)
    const res = host
      ? await sharedProtocolClient.callHost<AgentPluginsResult>(host, 'agent.plugins', input, ONLINE_PLUGIN_RPC_TIMEOUT_MS)
      : await sharedProtocolClient.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, input, ONLINE_PLUGIN_RPC_TIMEOUT_MS)
    if (gen !== generation || connection !== sharedProtocolClient.getConnectionSnapshot()) return res
    if (pluginRequestsByHost.get(host) !== request) {
      // Another task or poll raced this snapshot. Read the authoritative combined state.
      await get().loadPlugins(host, { quiet: true })
    } else if (res.ok)
      set((state) => ({
        ...(!host ? { catalog: res.value.catalog } : {}),
        pluginsByHost: {
          ...state.pluginsByHost,
          [host]: { snapshot: res.value, loading: false, error: null, fetchedAtMs: Date.now() }
        }
      }))
    return res
  },
  uninstallPlugin: async (pluginId, host = '', options) => {
    const input = {
      action: 'uninstall' as const,
      pluginId,
      ...(options?.purgeData ? { purgeData: true } : {})
    }
    const res = host
      ? await sharedProtocolClient.callHost<AgentPluginsResult>(host, 'agent.plugins', input)
      : await sharedProtocolClient.request('agent.plugins', input)
    if (res.ok)
      set((state) => ({
        ...(!host ? { catalog: res.value.catalog } : {}),
        pluginsByHost: {
          ...state.pluginsByHost,
          [host]: { snapshot: res.value, loading: false, error: null, fetchedAtMs: Date.now() }
        }
      }))
    return res
  },
  loadQuotas: async (host = '', options) => {
    const key = host || ''
    const request = (quotaRequestsByHost.get(key) ?? 0) + 1
    quotaRequestsByHost.set(key, request)
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const currentGen = generation
    const agentKind = options?.agentKind

    set((state) => {
      const prev = state.quotasByHost[key]
      return {
        quotasByHost: {
          ...state.quotasByHost,
          [key]: {
            items: prev?.items ?? [],
            loading: !agentKind,
            refreshingKind: agentKind ?? null,
            error: null,
            ...(prev?.fetchedAtMs !== undefined ? { fetchedAtMs: prev.fetchedAtMs } : {})
          }
        }
      }
    })

    const params: Record<string, unknown> = {}
    if (agentKind) params.agentKind = agentKind
    if (options?.refresh) params.refresh = true

    const res = key
      ? await sharedProtocolClient.callHost<{ readonly quotas?: readonly AgentQuotaSnapshot[] }>(
          key,
          RPC_METHOD.AGENT_QUOTA,
          params
        )
      : await sharedProtocolClient.call<{ readonly quotas?: readonly AgentQuotaSnapshot[] }>(
          RPC_METHOD.AGENT_QUOTA,
          params
        )

    if (
      currentGen !== generation ||
      quotaRequestsByHost.get(key) !== request ||
      connection !== sharedProtocolClient.getConnectionSnapshot()
    ) {
      return
    }

    if (!res.ok) {
      set((state) => {
        const prev = state.quotasByHost[key]
        return {
          quotasByHost: {
            ...state.quotasByHost,
            [key]: {
              items: prev?.items ?? [],
              loading: false,
              refreshingKind: null,
              error: res.error.message,
              ...(prev?.fetchedAtMs !== undefined ? { fetchedAtMs: prev.fetchedAtMs } : {})
            }
          }
        }
      })
      return
    }

    const incoming = Array.isArray(res.value?.quotas) ? res.value.quotas : []
    set((state) => {
      const prev = state.quotasByHost[key]
      let nextItems: readonly AgentQuotaSnapshot[]
      if (agentKind) {
        const existing = prev?.items ?? []
        const incomingByKind = new Map(incoming.map((item) => [item.agentKind, item]))
        const replaced = existing.map((item) => incomingByKind.get(item.agentKind) ?? item)
        for (const item of incoming) {
          if (!existing.some((e) => e.agentKind === item.agentKind)) {
            replaced.push(item)
          }
        }
        nextItems = replaced
      } else {
        nextItems = incoming
      }
      return {
        quotasByHost: {
          ...state.quotasByHost,
          [key]: {
            items: nextItems,
            loading: false,
            refreshingKind: null,
            error: null,
            fetchedAtMs: Date.now()
          }
        }
      }
    })
  },

  applyQuotaEvent: (event) => {
    if (event.type !== 'quota.updated') return
    const key = event.hostId || ''
    const snapshot = event.snapshot
    set((state) => {
      const prev = state.quotasByHost[key]
      const existing = prev?.items ?? []
      const idx = existing.findIndex((item) => item.agentKind === snapshot.agentKind)
      const nextItems =
        idx >= 0
          ? existing.map((item, i) => (i === idx ? snapshot : item))
          : [...existing, snapshot]
      return {
        quotasByHost: {
          ...state.quotasByHost,
          [key]: {
            items: nextItems,
            loading: prev?.loading ?? false,
            refreshingKind: prev?.refreshingKind ?? null,
            error: prev?.error ?? null,
            fetchedAtMs: prev?.fetchedAtMs ?? snapshot.updatedAtMs
          }
        }
      }
    })
  },

  fetchComposerCommands: async ({ sessionId, workspaceId, agentKind }) => {
    const res = await sharedProtocolClient.call<{
      readonly commands?: readonly AgentComposerCommand[]
    }>(RPC_METHOD.AGENT_COMMANDS, {
      ...(sessionId ? { sessionId } : {}),
      ...(workspaceId && workspaceId !== '__harbor_bots__' ? { workspaceId } : {}),
      ...(agentKind ? { agentKind } : {})
    })
    return res.ok && Array.isArray(res.value?.commands) ? res.value.commands : []
  },
  searchWorkspaceMentions: async ({ sessionId, workspaceId, query, limit }) => {
    const res = await sharedProtocolClient.call<{
      readonly entries?: readonly WorkspaceMentionEntry[]
    }>(RPC_METHOD.WORKSPACE_FILES, {
      ...(sessionId ? { sessionId } : {}),
      ...(workspaceId && workspaceId !== '__harbor_bots__' ? { workspaceId } : {}),
      ...(query !== undefined ? { query } : {}),
      ...(limit !== undefined ? { limit } : {})
    })
    return res.ok && Array.isArray(res.value?.entries) ? res.value.entries : []
  },
  reset: () => {
    generation++
    catalogRequest++
    externalListRequest++
    quotaRequestsByHost.clear()
    pluginRequestsByHost.clear()
    for (const items of Object.values(get().draftsBySession)) {
      for (const item of items) item.controller.abort()
    }
    history.reset()
    removed.clear()
    set(initialState)
  }
}))

sharedProtocolClient.onConnectionState(() => {
  const chatAttachmentsSupported = sharedProtocolClient.chatAttachmentsSupported
  if (useAgentsStore.getState().chatAttachmentsSupported !== chatAttachmentsSupported) {
    useAgentsStore.setState({ chatAttachmentsSupported })
  }
})
