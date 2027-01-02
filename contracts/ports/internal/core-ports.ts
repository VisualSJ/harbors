import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentHistoryPage,
  AgentHistoryQuery,
  BotMemorySnapshot,
  BotRecord,
  DefaultsRow,
  DefaultsStore,
  ManagedWorkerWorktree,
  PermissionTier,
  ServerEvent,
  SessionRecord,
  WorkspaceInfo
} from '../../events/index.js'
import type { AgentKind, BotId, Result, SessionId, WorkspaceId } from '../../primitives/index.js'

export interface WorktreeCreateInput {
  readonly repoPath: string
  readonly name: string
  readonly baseRef?: string
  readonly icon?: string | null
}

export interface UpdateWorkspaceInput {
  readonly workspaceId: WorkspaceId
  readonly icon?: string | null
}

export interface WorktreeRemoveInput {
  readonly workspaceId: WorkspaceId
  readonly destroy?: boolean
  readonly deleteBranch?: boolean
  readonly force?: boolean
}

export interface ISessionStorage {
  upsertWorkspace(workspace: WorkspaceInfo): void
  getWorkspace(workspaceId: WorkspaceId): WorkspaceInfo | undefined
  listWorkspaces(): readonly WorkspaceInfo[]
  deleteWorkspace(workspaceId: WorkspaceId): void

  upsertSession(session: SessionRecord): void
  getSession(sessionId: SessionId): SessionRecord | undefined
  listSessions(): readonly SessionRecord[]
  deleteSession(sessionId: SessionId): void

  appendAgentEvent(envelope: AgentEventEnvelope): void
  listAgentEvents(sessionId: SessionId, afterSeq?: number): readonly AgentEventEnvelope[]
  /** Physical high-water mark, including unreadable events. Empty sessions return 0. */
  lastAgentSeq(sessionId: SessionId): number
  /** Without a type, inspect only the physical tail. With a type, find the latest valid match. */
  latestAgentEvent(sessionId: SessionId, type?: AgentEvent['type'], throughSeq?: number): AgentEventEnvelope | undefined
  readAgentHistory(sessionId: SessionId, query: AgentHistoryQuery): AgentHistoryPage
  /** Atomically append to the active session and optionally update its projection. Throws on failure. */
  commitAgentEvent(envelope: AgentEventEnvelope, session?: SessionRecord): void

  saveBotDefaults?(row: DefaultsRow, expectedAgent: AgentKind, nextAgent: AgentKind, updatedAtMs: number): boolean
  upsertBot?(bot: BotRecord): void
  getBot?(botId: BotId): BotRecord | undefined
  listBots?(): readonly BotRecord[]
  readonly defaults?: DefaultsStore
  deleteBot?(botId: BotId): void

  close(): void
}

export interface CreateManagedWorkerWorktreeInput {
  readonly repoPath: string
  readonly branch?: string
  readonly title?: string
}

export interface IWorkspaceService {
  currentBranch?(workspaceId: WorkspaceId): Promise<string | undefined>
  list(): readonly WorkspaceInfo[]
  get(workspaceId: WorkspaceId): WorkspaceInfo | undefined
  registerExisting(repoPath: string, name?: string, icon?: string | null,
    promotion?: { sessionId: SessionId; authorized: () => boolean }): Promise<Result<WorkspaceInfo>>
  create(input: WorktreeCreateInput): Promise<Result<WorkspaceInfo>>
  update(input: UpdateWorkspaceInput): Promise<Result<WorkspaceInfo>>
  remove(input: WorktreeRemoveInput): Promise<Result<void>>
  createManagedWorkerWorktree?(input: CreateManagedWorkerWorktreeInput): Promise<Result<ManagedWorkerWorktree>>
  cleanupManagedWorkerWorktree?(
    worktree: ManagedWorkerWorktree,
    excludeSessionId?: SessionId
  ): Promise<{ readonly removed: boolean; readonly reason?: string }>
}

export interface IEventBus {
  publish(event: ServerEvent): void
  subscribe(listener: (event: ServerEvent) => void): () => void
}

export interface CreateBotInput {
  readonly name: string
  readonly purpose?: string
  readonly icon?: string | null
  readonly agentKind: AgentKind
  readonly model?: string
  readonly effort?: string
  readonly speed?: string
  readonly safetyMode?: PermissionTier
  readonly nativeLaunchMode?: { readonly agent: string; readonly value: string }
}

export interface UpdateBotInput {
  readonly botId: BotId
  readonly name: string
  readonly purpose: string
  readonly icon?: string | null
  readonly agentKind?: AgentKind
  readonly safetyMode?: PermissionTier | 'inherit'
}

export interface UpdateBotMemoryInput {
  readonly botId: BotId
  readonly soulMarkdown?: string
  readonly memoryMarkdown?: string
  readonly expectedSoulHash?: string
  readonly expectedMemoryHash?: string
}

export interface SyncBotInstructionsOptions {
  readonly onlyIfModified?: boolean
}

export interface CreateBotSessionOptions {
  readonly sideOfSessionId?: SessionId | null
  readonly agentKind?: AgentKind
  readonly model?: string
  readonly effort?: string
  readonly speed?: string
  readonly safetyMode?: PermissionTier
  readonly nativeLaunchMode?: { readonly agent: string; readonly value: string }
  readonly automated?: boolean
}

export interface IBotService {
  list(): readonly BotRecord[]
  get(botId: BotId): BotRecord | undefined
  create(input: CreateBotInput): Promise<Result<BotRecord>>
  createSession(
    botId: BotId,
    title?: string,
    options?: CreateBotSessionOptions
  ): Promise<Result<SessionRecord>>
  saveDefaults?(row: DefaultsRow, expectedAgent: AgentKind, nextAgent: AgentKind): Promise<Result<void>>
  update(input: UpdateBotInput): Promise<Result<BotRecord>>
  remove(botId: BotId): Promise<Result<void>>
  getMemory(botId: BotId): Promise<Result<BotMemorySnapshot>>
  setMemory(input: UpdateBotMemoryInput): Promise<Result<BotMemorySnapshot>>
  syncInstructions(botId: BotId, options?: SyncBotInstructionsOptions): Promise<void>
}
