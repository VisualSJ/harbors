import { createContext, type ReactNode } from 'react'
import type { AgentStatus, BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import type { HostBadgeMeta } from '../../design-system/index.js'
import type { SettingsLocation } from './settings.js'

export interface ShellHostOption {
  readonly id: string
  readonly name: string
  readonly offline?: boolean
}

export interface ShellWidgetContext {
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
  readonly area: 'footer' | 'topbar'
  readonly render: (ctx: ShellWidgetContext) => ReactNode
}

export interface ShellSidebarContext {
  readonly connectionKey: string
  readonly connected: boolean
  readonly compact: boolean
  readonly bots: readonly BotRecord[]
  readonly activeBotId: string | null
  readonly supportsStructured: boolean
  readonly hostLabel?: (id: string) => string
  readonly hostBadge?: (id: string) => HostBadgeMeta | undefined
  readonly canMutateHost: (id?: string | null) => boolean
  readonly conversations: (botId: string) => readonly SessionRecord[]
  readonly onSelectBot: (botId: string) => void
  readonly onNewBotChat: (botId: string) => void
  readonly openSettings: (location: SettingsLocation) => void
}

export interface ShellSidebarSection {
  readonly id: string
  readonly order: number
  readonly render: (ctx: ShellSidebarContext) => ReactNode
}

export interface ShellOverlayContext {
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
  readonly agentKind?: string | null
  readonly relativeTime: string
  readonly archived?: boolean
}

export interface ShellComposerPerchContext {
  readonly workers: readonly ShellComposerPerchItem[]
  readonly currentSessionId: string
  readonly isInsideChildWorker: boolean
  readonly parentSession?: { readonly sessionId: string; readonly title: string }
  readonly onOpenSession: (sessionId: string) => void
}

export interface ShellBotEmptyStateContext {
  readonly bot?: BotRecord
  readonly hostLabel?: string
  readonly leading?: ReactNode
  readonly hideTitle?: boolean
  readonly hasSessions?: boolean
  readonly hostOffline?: boolean
  readonly canCreate?: boolean
  readonly onNewChat: () => void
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
