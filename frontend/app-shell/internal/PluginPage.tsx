import { type ComponentType, type ReactNode, Suspense, useEffect, useState } from 'react'
import type { BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { EmptyState, useT } from '../../design-system/index.js'
import type { WorkbenchPlugin } from '../../workbench/index.js'
import { PluginBoundary } from '../../design-system/index.js'

interface PageProps {
  storageKey?: string
  active: boolean
  onAttentionChange?: (count: number) => void
  request?: { id: number; host?:string }
  hosts?: readonly import('../../plugin-api/index.js').TaskHost[]
  localName?: string
  defaultHost?: string
  sessions: readonly SessionRecord[]
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  openSession: (bot: string, id: string) => void
}

export interface Page {
  Entry: ComponentType<{ attentionCount?: number; compact?: boolean; active: boolean; onSelect: () => void; hosts?: PageProps['hosts'] }>
  View: ComponentType<PageProps>
  search?: ComponentType<{hosts: PageProps['hosts']; query: string; selected: number; open: (id: number, host?: string) => void}>
  interruptedTask?: (session: string) => Promise<number | undefined>
  Accessory?: ComponentType<{ guard?: import('../../plugin-api/index.js').ChatSendGuard; record?: SessionRecord; fallback?: ReactNode; disabled?: boolean; session: string; bot: string; machine: string; show: (id: number) => void }>
}

export interface ShellPlugin extends WorkbenchPlugin {
  readonly page?: Page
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
