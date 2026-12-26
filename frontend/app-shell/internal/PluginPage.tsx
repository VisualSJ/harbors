import { type ComponentType, type ReactNode, Suspense, useEffect, useState } from 'react'
import type { Result, SessionRecord, TaskSessionMirror } from '@harbor/contracts'
import { EmptyState, PluginBoundary, reloadCurrentPage, useT } from '../../design-system/index.js'
import type {
  OpenSessionOutcome,
  PeerHost,
  ShellBotEmptyStateContext,
  ShellChromeWidget,
  ShellComposerPerchContext,
  ShellComposerPerchItem,
  ShellHostOption,
  ShellOverlay,
  ShellOverlayContext,
  ShellSessionDetailContext,
  ShellSessionDetailSection,
  SessionExplorerContext,
  SessionFeature,
  ShellWidgetContext
} from '../../plugin-api/index.js'
import type { CollectionFeature, ObjectView } from '../../plugin-api/index.js'
import { FeatureView, type WorkbenchPlugin } from '../../workbench/index.js'

export type {
  ShellBotEmptyStateContext,
  ShellChromeWidget,
  ShellComposerPerchContext,
  ShellComposerPerchItem,
  ShellHostOption,
  ShellOverlay,
  ShellOverlayContext,
  ShellSessionDetailContext,
  ShellSessionDetailSection,
  SessionExplorerContext,
  SessionFeature,
  ShellWidgetContext
}

export interface PageAssigneeOption {
  readonly id: string
  readonly name: string
  readonly host: string
  readonly icon?: string | null
}

export interface PageWorkspaceOption {
  readonly id: string
  readonly name: string
  readonly host: string
  readonly icon?: string | null
}

export interface PageCreateSessionRequest {
  readonly targetType: 'bot' | 'project' | 'terminal'
  readonly targetId: string
  readonly title: string
  readonly prefillPrompt?: string
  readonly safetyMode?: import('@harbor/contracts').PermissionTier
  readonly nativeLaunchMode?: { readonly agent: string; readonly value: string }
}

export interface PageSessionOption {
  readonly archived?: boolean
  readonly project?: { id: string; name: string }
  readonly bot?: { id: string; name: string }
  readonly agentKind?: string
  readonly id: string
  readonly host: string
  readonly title: string
  readonly scopeName: string
  readonly kind: 'project' | 'bot' | 'worker' | 'terminal'
  readonly updatedAtMs: number
  readonly mirror: TaskSessionMirror
  readonly parentSessionId?: string
}

interface PageProps {
  views?: readonly ObjectView[]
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
  readonly order?: number
  Entry: ComponentType<{
    attentionCount?: number
    compact?: boolean
    active: boolean
    onSelect: () => void
    hosts?: PageProps['hosts']
  }>
  View: ComponentType<PageProps>
  search?: ComponentType<{
    hosts: PageProps['hosts']
    query: string
    /** Results expose data-page, data-id, optional data-host and unique data-value. */
    page: string
  }>
}

export interface ShellPlugin extends WorkbenchPlugin {
  readonly page?: Page
  readonly feature?: SessionFeature | CollectionFeature | (Page & {
    readonly kind: 'custom'
    readonly root: string
    readonly children: readonly string[]
  })
  readonly chromeWidgets?: readonly ShellChromeWidget[]
  readonly overlays?: readonly ShellOverlay[]
  readonly sessionDetails?: readonly ShellSessionDetailSection[]
  readonly renderComposerPerch?: (ctx: ShellComposerPerchContext) => ReactNode
  readonly renderBotEmptyState?: (ctx: ShellBotEmptyStateContext) => ReactNode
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
  const failure = props.active && (
    <EmptyState title={t('workbench.failed', { label: t(plugin.label) })} />
  )
  const staleFailure = props.active && (
    <EmptyState
      title={t('workbench.staleChunkTitle', { label: t(plugin.label) })}
      description={t('workbench.staleChunkDesc')}
      actions={
        <v-button className="hb-btn hb-btn--primary hb-btn--md" onClick={() => reloadCurrentPage()}>
          {t('conn.refresh')}
        </v-button>
      }
    />
  )
  return (
    <PluginBoundary fallback={failure} staleChunkFallback={staleFailure}>
      <Suspense
        fallback={
          props.active && (
            <div className="hb-panel-loading" role="status">
              {t('workbench.loading')}
            </div>
          )
        }
      >
        {(props.active || visited) && <View {...props} />}
      </Suspense>
    </PluginBoundary>
  )
}

// Adapt declarative features once per registration. Page identity owns history and drafts.
const bound = new WeakMap<ShellPlugin, ShellPlugin>()
export function bindFeature(plugin: ShellPlugin): ShellPlugin {
  const existing = bound.get(plugin)
  if (existing) return existing
  const adapted = adaptFeature(plugin)
  bound.set(plugin, adapted)
  return adapted
}

function adaptFeature(plugin: ShellPlugin): ShellPlugin {
  const feature = plugin.feature
  if (!feature || feature.kind === 'sessions' || feature === plugin.page) return plugin
  if (feature.kind === 'custom') return { ...plugin, page: feature }
  return {
    ...plugin,
    page: {
      Entry({ active, onSelect }) {
        const t = useT()
        return <v-button type="button" className="hb-rail-btn" title={t(plugin.label)}
          aria-label={t(plugin.label)} aria-current={active ? 'true' : undefined} onClick={onSelect}>
          {feature.icon}
        </v-button>
      },
      View({ active, request, views = [] }) {
        return <FeatureView feature={feature} views={views} active={active} request={request} />
      },
      search({ query, page }) {
        const { items } = feature.useCollection()
        return <>{items.filter(row => row.title.toLowerCase().includes(query)).map(row =>
          <div key={JSON.stringify([row.host, row.id])} data-page={page} data-id={row.id}
            data-host={row.host} data-value={JSON.stringify([page, row.host, row.id])}>
            {row.title}
          </div>)}</>
      }
    }
  }
}
