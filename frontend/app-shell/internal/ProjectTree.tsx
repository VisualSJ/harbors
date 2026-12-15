import { resourceHost } from '@harbor/contracts'
import type { SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { useMemo, type ReactElement } from 'react'
import {
  PinIcon,
  SettingsIcon,
  Badge,
  BotIcon,
  Tooltip,
  Button,
  MoreIcon,
  StatusIcon,
  DropdownMenu,
  EmptyState,
  FolderIcon,
  FolderMinusIcon,
  PlusIcon,
  TerminalIcon,
  useT,
  type DropdownMenuItemSpec,
  type TranslatorFn
} from '../../design-system/index.js'

interface ProjectActions {
  readonly canCreateTerminal: boolean
  readonly canCreateAgent: boolean
  readonly onTerminal: (workspaceId: string) => void
  readonly onAgent: (workspaceId: string) => void
}

interface ProjectTreeProps extends ProjectActions {
  readonly sortRows: (rows: ReactElement[]) => ReactElement[]
  readonly pinItem: (id: string) => DropdownMenuItemSpec
  readonly hostLabel?: (id: string) => string
  readonly workspaces: readonly WorkspaceInfo[]
  readonly sessions: readonly SessionRecord[]
  readonly selectedId: string | null
  readonly onAdd: () => void
  readonly onSelect: (workspaceId: string) => void
  readonly onRemove: (workspace: WorkspaceInfo) => void
  readonly onSettings: (id: string) => void
}

export function projectSessionsByWorkspace(sessions: readonly SessionRecord[]) {
  const byWorkspace = new Map<string, SessionRecord[]>()
  for (const session of sessions) {
    if (session.botId) continue
    const rows = byWorkspace.get(session.workspaceId)
    if (rows) rows.push(session)
    else byWorkspace.set(session.workspaceId, [session])
  }
  return new Map(
    Array.from(byWorkspace, ([id, rows]) => [
      id,
      {
        running: rows.some((s) => s.status === 'running' && s.management !== 'archived'),
        pending: rows.reduce(
          (count, session) =>
            session.management === 'archived'
              ? count
              : count + (session.pendingApprovalCount ?? (session.status === 'waiting_approval' ? 1 : 0)),
          0
        ),
        exited: rows
          .filter(
            (session) =>
              session.status === 'exited' &&
              session.management !== 'archived' &&
              session.capabilities?.includes('archive')
          )
          .map((session) => session.sessionId)
      }
    ])
  )
}

// The menu can open for an unselected row. Bind commands to that row before
// any navigation update so a previously selected workspace cannot receive them.
export function projectMenu(id: string, actions: ProjectActions, t: TranslatorFn): DropdownMenuItemSpec[] {
  return [
    {
      id: 'agent',
      label: t('sidebar.addAgent'),
      icon: <BotIcon size={14} />,
      disabled: !actions.canCreateAgent,
      onSelect: () => actions.onAgent(id)
    },
    {
      id: 'terminal',
      label: t('sidebar.addTerm'),
      icon: <TerminalIcon size={14} />,
      disabled: !actions.canCreateTerminal,
      onSelect: () => actions.onTerminal(id)
    }
  ]
}

export function ProjectTree(props: ProjectTreeProps) {
  const t = useT()
  const byWorkspace = useMemo(() => projectSessionsByWorkspace(props.sessions), [props.sessions])
  return (
    <section className="hb-sidebar__section hb-projects">
      <div className="hb-sidebar__header">
        <span className="hb-sidebar__heading">
          <FolderIcon size={12} strokeWidth={1.9} />
          <span>{t('sidebar.projects')}</span>
          <span className="hb-sidebar__count hb-tabular">{props.workspaces.length}</span>
        </span>
        <Tooltip content={t('sidebar.addProject')}>
          <Button aria-label={t('sidebar.addProject')} size="sm" variant="ghost" onClick={props.onAdd}>
            <PlusIcon size={16} aria-hidden />
          </Button>
        </Tooltip>
      </div>
      <div className="hb-sidebar__list">
        {props.workspaces.length === 0 && (
          <EmptyState
            compact
            title={t('sidebar.noProjectsTitle')}
            description={t('sidebar.noProjectsDesc')}
          />
        )}
        {props.sortRows(
          props.workspaces.map((workspace) => {
            const { workspaceId: id, name } = workspace
            const rows = byWorkspace.get(id)
            const items = projectMenu(id, props, t)
            items.push(
              {
                id: 'settings',
                label: t(resourceHost(id) ? 'nodes.manage' : 'tools.project'),
                icon: <SettingsIcon size={14} aria-hidden />,
                onSelect: () => props.onSettings(id)
              },
              props.pinItem(id)
            )
            if (!resourceHost(id))
              items.push({
                id: 'remove',
                label: t('sidebar.removeProjectAria', { name }),
                icon: <FolderMinusIcon size={14} aria-hidden />,
                danger: true,
                onSelect: () => props.onRemove(workspace)
              })
            return (
              <ProjectRow
                key={id}
                name={name}
                host={props.hostLabel?.(id)}
                active={id === props.selectedId}
                description={[
                  name,
                  workspace.branch,
                  workspace.isMainWorktree && t('sidebar.mainBadge'),
                  workspace.path
                ]
                  .filter(Boolean)
                  .join(' · ')}
                running={rows?.running}
                pending={rows?.pending}
                items={items}
                onSelect={() => props.onSelect(id)}
              />
            )
          })
        )}
      </div>
    </section>
  )
}

export function ProjectRow({
  name,
  host,
  description,
  active,
  running,
  pending,
  items,
  onSelect
}: {
  name: string
  host?: string
  description?: string
  active?: boolean
  running?: boolean
  pending?: number
  items: DropdownMenuItemSpec[]
  onSelect?: () => void
}) {
  const t = useT()
  const more = t('sidebar.more', { name })
  return (
    <div className="hb-project" role="group" aria-label={name}>
      <div className={'hb-sidebar__row' + (active ? ' hb-sidebar__row--active' : '')}>
        <button
          type="button"
          className="hb-sidebar__item"
          aria-current={active || undefined}
          title={description}
          disabled={!onSelect}
          onClick={onSelect}
        >
          <StatusIcon tone={running ? 'running' : undefined}>
            <FolderIcon size={16} aria-hidden />
          </StatusIcon>
          <span className="hb-sidebar__item-title">
            {items.some((i) => i.id === 'unpin') && <PinIcon size={11} aria-hidden />} {name}
          </span>
          {!!pending && <Badge variant="warning">{t('history.pendingCount', { count: pending })}</Badge>}
          {host && (
            <small className="hb-node-label" title={host}>
              {host}
            </small>
          )}
        </button>
        <DropdownMenu
          align="end"
          items={items}
          trigger={
            <button
              type="button"
              className="hb-sidebar__remove-btn hb-sidebar__details"
              aria-label={more}
              title={more}
            >
              <MoreIcon size={15} aria-hidden />
            </button>
          }
        />
      </div>
    </div>
  )
}
