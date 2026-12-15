import { type ComponentType, Suspense, useEffect, useState } from 'react'
import type { BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { EmptyState, useT } from '../../design-system/index.js'
import type { WorkbenchPlugin } from '../../workbench/index.js'
import { PluginBoundary } from '../../design-system/index.js'

interface PageProps {
  active: boolean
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
  Entry: ComponentType<{ active: boolean; onSelect: () => void; hosts?: PageProps['hosts'] }>
  View: ComponentType<PageProps>
  interruptedTask?: (session: string) => Promise<number | undefined>
  Accessory?: ComponentType<{ session: string; bot: string; machine: string; show: (id: number) => void }>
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
  if (!props.active && !visited) return null
  const View = plugin.page.View
  const failure = props.active && <EmptyState title={t('workbench.failed', { label: t(plugin.label) })} />
  return (
    <PluginBoundary fallback={failure}>
      <Suspense fallback={props.active && <div role="status">{t('workbench.loading')}</div>}>
        <View {...props} />
      </Suspense>
    </PluginBoundary>
  )
}
