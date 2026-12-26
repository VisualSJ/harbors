import type { ComponentType, ReactNode } from 'react'
import { EmptyState, StatusIcon, useT, type StatusDotTone } from '../../design-system/index.js'
import { PageSlotPortal, usePageShellSlots, type PageSelection } from './page-slots.js'

export interface ExplorerObject extends PageSelection {
  readonly kind: string
  readonly title: string
  readonly detail?: string
  readonly tone?: StatusDotTone
  readonly commands?: readonly ExplorerCommand[]
  readonly parent?: Pick<PageSelection, 'host' | 'id'>
}

export interface ExplorerCommand {
  readonly id: string
  readonly label: string
  readonly icon?: ReactNode
  readonly disabled?: boolean
  readonly run: () => void
}

export interface Collection {
  readonly items: readonly ExplorerObject[]
  readonly empty: string
  readonly loading?: boolean
  readonly error?: string
  readonly commands?: readonly ExplorerCommand[]
}

export interface ExplorerProps extends Collection {
  readonly selection?: PageSelection
  readonly open: (item: ExplorerObject) => void
}

export interface CollectionFeature {
  readonly kind: 'collection'
  readonly icon: ReactNode
  readonly order: number
  readonly root: string
  readonly children?: readonly string[]
  readonly useCollection: () => Collection
  readonly Row?: ComponentType<{ item: ExplorerObject; selected: boolean; open: () => void }>
  readonly Toolbar?: ComponentType<ExplorerProps>
  readonly Explorer?: ComponentType<ExplorerProps>
}

export interface ObjectView {
  readonly kind: string
  readonly View: ComponentType<{ item: ExplorerObject }>
}

// Only the host knows where the explorer and object chrome are mounted.
export function FeatureContent({ explorer, toolbar, title, actions }: {
  explorer: ReactNode
  toolbar?: ReactNode
  title?: ReactNode
  actions?: ReactNode
}) {
  const slots = usePageShellSlots()
  if (!slots) return null
  return <>
    <PageSlotPortal slot={slots.sidebarHeader}>{toolbar}</PageSlotPortal>
    <PageSlotPortal slot={slots.sidebarBody}>{explorer}</PageSlotPortal>
    <PageSlotPortal slot={slots.topbarTitle}>{title}</PageSlotPortal>
    <PageSlotPortal slot={slots.topbarActions}>{actions}</PageSlotPortal>
  </>
}

export function CommandBar({ commands }: Pick<Collection, 'commands'>) {
  return commands?.map(command => (
    <v-button className={`hb-btn hb-btn--ghost hb-btn--sm ${command.icon ? undefined : 'hb-command-label'}`} key={command.id} size="sm" title={command.label} aria-label={command.label} disabled={command.disabled} onClick={command.run}>
      {command.icon ?? command.label}
    </v-button>
  ))
}

export function CollectionState({ loading, error, empty, children }: {
  loading?: boolean; error?: string; empty?: string; children: ReactNode
}) {
  const t = useT()
  if (error) return <div role="alert"><EmptyState compact title={error} /></div>
  if (loading) return <div className="hb-panel-loading" role="status">{t('workbench.loading')}</div>
  if (empty) return <EmptyState compact title={empty} />
  return children
}

export function StandardExplorer({ feature, ...props }: ExplorerProps & { feature: CollectionFeature }) {
  const { Row, Explorer } = feature
  if (Explorer) return <Explorer {...props} />
  const { items, selection, open } = props
  const key = ({ id, host }: Pick<PageSelection, 'host' | 'id'>) => JSON.stringify([host, id])
  const groups = new Map<string, ExplorerObject[]>()
  for (const item of items) {
    const parent = item.parent ? key(item.parent) : ''
    const rows = groups.get(parent) ?? []
    rows.push(item)
    groups.set(parent, rows)
  }
  const seen = new Set<string>()
  function rows(parent: string): ReactNode {
    return groups.get(parent)?.map(item => {
      const id = key(item)
      if (seen.has(id)) return null
      seen.add(id)
      const selected = !!selection && key(selection) === id
      const activate = () => open(item)
      return <div key={id}>
        {Row ? <Row item={item} selected={selected} open={activate} /> :
          <v-button type="button" className="hb-sidebar__row" aria-current={selected ? 'true' : undefined} onClick={activate}>
            <StatusIcon tone={item.tone}><span className="hb-sidebar__item-title">{item.title}</span></StatusIcon>
            {item.detail && <small>{item.detail}</small>}
          </v-button>}
        {groups.has(id) && <div className="hb-explorer-children">{rows(id)}</div>}
      </div>
    })
  }
  return <div className="hb-explorer-list">
    <CollectionState loading={props.loading} error={props.error} empty={!groups.has('') ? props.empty : undefined}>
      {rows('')}
    </CollectionState>
  </div>
}
