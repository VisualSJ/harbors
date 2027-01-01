import { createContext, type ReactNode } from 'react'
import type {
  AgentCatalogEntry,
  AgentKind,
  AgentModelOptions,
  AgentStatus,
  BotRecord,
  PermissionTier,
  SessionId,
  SessionRecord,
  WorkspaceInfo
} from '@harbor/contracts'
import type { HostBadgeMeta, I18nKey } from '../../design-system/index.js'
import type { SettingsLocation } from './settings.js'

export interface ShellHostOption {
  readonly id: string
  readonly name: string
  readonly offline?: boolean
}

export interface ShellWidgetContext {
  readonly settingsActive?: boolean
  readonly compact: boolean
  readonly connected: boolean
  readonly connectionKey: string
  readonly remote: boolean
  readonly localName: string
  readonly activeHost: string
  readonly hosts: readonly ShellHostOption[]
  readonly openSettings: (location: SettingsLocation) => void
}

export interface ShellChromeWidget {
  readonly id: string
  readonly order: number
  readonly purpose: 'global' | 'connection'
  readonly render: (ctx: ShellWidgetContext) => ReactNode
}

export interface SessionExplorerContext {
  readonly branch: ResourceBranch
  readonly connectionKey: string
  readonly connected: boolean
  readonly activeId?: string
  readonly supportsPty: boolean
  readonly supportsStructured: boolean
  readonly hostLabel?: (id: string) => string
  readonly hostBadge?: (id: string) => HostBadgeMeta | undefined
  readonly canMutateHost: (id?: string | null) => boolean
  readonly openSettings: (location: SettingsLocation) => void
  readonly openSession: (id: string) => import('./page-slots.js').OpenSessionOutcome
}

export const BotExplorerAdapter = createContext<{
  readonly bots: readonly BotRecord[]
  readonly conversations: (botId: string) => readonly SessionRecord[]
  readonly onSelectBot: (botId: string) => void
  readonly onNewBotChat: (botId: string) => void
} | null>(null)

export interface ResourceBranch {
  readonly wrap: (id: string, name: string, row: ReactNode) => import('react').ReactElement
  readonly status: (id: string) => { count: number; pending: boolean; running: boolean; error: boolean }
}

export interface SessionFeature {
  readonly kind: 'sessions'
  readonly root: string
  readonly activeResource: (scope: string | undefined, session?: SessionRecord) => string | undefined
  readonly resourceId: (session: SessionRecord) => string | undefined
  /** Nest delegated sessions under a parent, show them as workers, or leave the list flat. */
  readonly delegation?: 'nested' | 'separate'
  readonly loadPeerAgents?: boolean
  readonly fallback?: boolean
  readonly children: readonly ('structured' | 'pty')[]
  readonly label: I18nKey
  readonly icon: ReactNode
  readonly order: number
  readonly useActions: (ctx: SessionExplorerContext) => {
    readonly select: (id: string) => void
    readonly create?: { label: I18nKey; run: () => void; disabled?: boolean }
  }
  readonly Explorer: import('react').ComponentType<{ ctx: SessionExplorerContext; select: (id: string) => void }>
}

export interface ShellOverlayContext {
  readonly creationPane?: HTMLElement | null
  readonly connectionKey: string
  readonly connected: boolean
  readonly remote: boolean
  readonly nowMs: number
  readonly localName: string
  readonly defaultHost: string
  readonly writableHosts: readonly ShellHostOption[]
  readonly hasConfiguredPeers: boolean
  readonly hostLabel: (id: string) => string
  readonly bots: readonly BotRecord[]
  readonly workspaces: readonly WorkspaceInfo[]
  readonly conversations: (botId: string) => readonly SessionRecord[]
  readonly supports: (mode: 'structured' | 'pty') => boolean
  readonly openSettings: (location: SettingsLocation) => void
  readonly onSelectBot: (botId: string) => void
  readonly onInspectSession: (sessionId: string) => void
  readonly sessionBatchBusy: boolean
  readonly canMutateSession: (id: string) => boolean
  readonly archiveConversations: (ids: readonly string[]) => Promise<readonly string[] | undefined>
  readonly onBotSessionCreated: (botId: string, session: SessionRecord) => void
  readonly onProjectSessionCreated: (session: SessionRecord) => void
}

export interface ShellOverlay {
  readonly id: string
  readonly render: (ctx: ShellOverlayContext) => ReactNode
}

export interface ShellSessionDetailContext {
  readonly session: SessionRecord
  readonly parentSessionId?: string
  readonly canMutate: boolean
  readonly onOpen?: (sessionId: string) => void
}

export interface ShellSessionDetailSection {
  readonly id: string
  readonly order: number
  readonly render: (ctx: ShellSessionDetailContext) => ReactNode
}

export interface ShellComposerPerchItem {
  readonly sessionId: string
  readonly title: string
  readonly status: AgentStatus
  readonly dispatchStatus?: string
  readonly pendingApprovalCount: number
  readonly updatedAtMs: number
  readonly scopeKind: 'project' | 'bot'
  readonly scopeLabel: string
  readonly scopeIcon?: string | null
  readonly scopeSeed?: string
  readonly agentKind?: string | null
  readonly relativeTime: string
  readonly archived?: boolean
}

export const ComposerPerchAction = createContext<ReactNode>(null)

export interface ShellComposerPerchContext {
  readonly workers: readonly ShellComposerPerchItem[]
  readonly currentSessionId: string
  readonly isInsideChildWorker: boolean
  readonly parentSession?: { readonly sessionId: string; readonly title: string }
  readonly onOpenSession: (sessionId: string) => void
}

export interface ShellBotEmptyStateContext {
  readonly canEdit?: boolean
  readonly initialEditor?: 'profile' | 'soul' | 'memory' | 'run'
  readonly onEditorOpened?: () => void
  readonly bot?: BotRecord
  readonly hostLabel?: string
  readonly leading?: ReactNode
  readonly hideTitle?: boolean
  readonly hostOffline?: boolean
}

export const SessionHostStatusContext = createContext<
  (sessionId: string) => { readonly hostOffline?: boolean }
>(() => ({}))

export interface WorkbenchPluginAction {
  readonly id: string
  readonly label: string
  readonly onSelect: () => void
}

export const WorkbenchPluginActionsContext = createContext<{
  readonly actions: readonly WorkbenchPluginAction[]
  readonly disabled: boolean
}>({ actions: [], disabled: false })

export interface BotContextMentionTarget {
  readonly kind: 'project' | 'bot'
  readonly id: string
  readonly name: string
  readonly detail?: string
  readonly path?: string
}

export interface CreateSideChatInput {
  readonly parentSessionId: SessionId
  readonly title?: string
  readonly agentKind?: AgentKind
  readonly model?: string
  readonly effort?: string
  readonly speed?: string
}

export interface ChatSessionPresentation {
  /** Unlike the write gate, this only marks a disconnected peer. */
  readonly historyOffline?: boolean
  readonly onProjectStarted?: (record: SessionRecord) => void
  readonly runDefaults?: { model?: string; effort?: string; safetyMode?: PermissionTier }
  readonly remoteCatalog?: readonly AgentCatalogEntry[]
  readonly modelOptions?: readonly AgentModelOptions[]
  readonly hostOffline?: boolean
  readonly visible?: boolean
  readonly focused?: boolean
  readonly record?: SessionRecord
  readonly sessionTitle?: string
  readonly sessionSubtitle?: string
  readonly workspaceName?: string
  readonly extraHeaderActions?: ReactNode
  readonly composerPerch?: ReactNode
  readonly emptyDescription?: string
  readonly starterPromptKeys?: readonly I18nKey[]
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly loadLocalImageUrl?: (localPath: string, signal: AbortSignal) => Promise<string | null>
  readonly workerAction?: (worker: string) => (() => void) | undefined
  readonly onContinueInterrupted?: (resumeChat: () => void) => void
  readonly onLaunchAgent?: () => void
  readonly botMentionTargets?: readonly BotContextMentionTarget[]
  readonly sideSessions?: readonly SessionRecord[]
  readonly onCreateSideChat?: (input: CreateSideChatInput) => Promise<SessionRecord | null>
  readonly onPromoteSideChat?: (sideSessionId: SessionId) => Promise<void>
  readonly onDeleteSideChat?: (sideSessionId: SessionId) => Promise<void>
  readonly onArchiveSideChat?: (sideSessionId: SessionId) => Promise<void>
}

// Shell actions and captions are resolved for the bound session, never for the focused tab.
export const SessionPresentation = createContext<(id: string) => Partial<ChatSessionPresentation>>(
  () => ({})
)
