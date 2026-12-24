import { type ComponentType, type ReactNode, Suspense, useEffect, useState } from 'react'
import type { Result, SessionRecord, TaskSessionMirror } from '@harbor/contracts'
import { EmptyState, PluginBoundary, useT } from '../../design-system/index.js'
import type { OpenSessionOutcome, PeerHost, SettingsLocation } from '../../plugin-api/index.js'
import type { WorkbenchPlugin } from '../../workbench/index.js'

export interface PageAssigneeOption {
  readonly id: string
  readonly name: string
  readonly host: string
}

export interface PageWorkspaceOption {
  readonly id: string
  readonly name: string
  readonly host: string
}

export interface PageCreateSessionRequest {
  readonly targetType: 'bot' | 'project' | 'terminal'
  readonly targetId: string
  readonly title: string
  readonly prefillPrompt?: string
}

export interface PageSessionOption {
  readonly id: string
  readonly host: string
  readonly title: string
  readonly scopeName: string
  readonly kind: 'project' | 'bot' | 'worker' | 'terminal'
  readonly updatedAtMs: number
  readonly mirror: TaskSessionMirror
}

interface PageProps {
  storageKey?: string
  active: boolean
  onAttentionChange?: (count: number) => void
  request?: { id: string; host?: string }
  hosts?: readonly PeerHost[]
  localName?: string
  localNodeId?: string
  defaultHost?: string
  assignees?: readonly PageAssigneeOption[]
  workspaces?: readonly PageWorkspaceOption[]
  sessions?: readonly PageSessionOption[]
  onOpenSession?: (sessionId: string) => OpenSessionOutcome | void
  onCreateSession?: (request: PageCreateSessionRequest) => Promise<Result<SessionRecord>>
  onSessionPrefill?: (sessionId: string, prompt: string | null, options?: { readonly consume?: boolean }) => void
  onOpenSettings?: (section: string) => void
  resolveSessionMirror?: (sessionId: string) => TaskSessionMirror | undefined
}

export interface Page {
  Entry: ComponentType<{ attentionCount?: number; compact?: boolean; active: boolean; onSelect: () => void; hosts?: PageProps['hosts'] }>
  View: ComponentType<PageProps>
  search?: ComponentType<{ hosts: PageProps['hosts']; query: string; selected: number; open: (id: string, host?: string) => void }>
}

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
  readonly openSettings: (location: SettingsLocation) => void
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

export interface ShellPlugin extends WorkbenchPlugin {
  readonly page?: Page
  readonly sidebar?: readonly ShellSidebarSection[]
  readonly chromeWidgets?: readonly ShellChromeWidget[]
  readonly overlays?: readonly ShellOverlay[]
  readonly sessionDetails?: readonly ShellSessionDetailSection[]
}

export type PagePlugin = ShellPlugin & { page: Page }

// Load on first visit. Keep the hidden page mounted so switching tabs preserves drafts.
export function PluginPage({ plugin, ...props }: { plugin: PagePlugin } & PageProps) {
  const t = useT()
  const [visited, setVisited] = useState(false)
  useEffect(() => {
    if (props.active) setVisited(true)
  }, [props.active])
  // Keep Suspense mounted so a transition can retain the previous page during the first import.
  const View = plugin.page.View
  const failure = props.active && <EmptyState title={t('workbench.failed', { label: t(plugin.label) })} />
  return (
    <PluginBoundary fallback={failure}>
      <Suspense fallback={props.active && <div className="hb-panel-loading" role="status">{t('workbench.loading')}</div>}>
        {(props.active || visited) && <View {...props} />}
      </Suspense>
    </PluginBoundary>
  )
}
