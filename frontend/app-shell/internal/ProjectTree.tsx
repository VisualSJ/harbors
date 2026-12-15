import type { SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import {
  Badge,
  BotIcon,
  Tooltip,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  Disclosure,
  DropdownMenu,
  EmptyState,
  FolderIcon,
  PlusIcon,
  TerminalIcon,
  useT,
  type DropdownMenuItemSpec,
  type TranslatorFn
} from '../../design-system/index.js'
import { WorkerGroup } from '../../agent-ui/index.js'
import { groupSessions } from './app-shell-helpers.js'

interface ProjectActions {
  readonly canCreateTerminal: boolean
  readonly canCreateAgent: boolean
  readonly onTerminal: (workspaceId: string) => void
  readonly onAgent: (workspaceId: string) => void
}

interface ProjectTreeProps extends ProjectActions {
  readonly workspaces: readonly WorkspaceInfo[]
  readonly sessions: readonly SessionRecord[]
  readonly selectedId: string | null
  readonly archiving: boolean
  readonly onAdd: () => void
  readonly onSelect: (workspaceId: string) => void
  readonly onRemove: (workspace: WorkspaceInfo) => void
  readonly onArchive: (sessionIds: readonly string[]) => void
  readonly renderSession: (session: SessionRecord) => ReactNode
}

export function projectSessionsByWorkspace(sessions: readonly SessionRecord[]) {
  const byWorkspace = new Map<string, SessionRecord[]>()
  for (const session of sessions) {
    if (session.botId) continue
    const rows = byWorkspace.get(session.workspaceId)
    if (rows) rows.push(session)
    else byWorkspace.set(session.workspaceId, [session])
  }
  return new Map(Array.from(byWorkspace, ([id, rows]) => [id, {
    groups: groupSessions(rows.filter(s=>!s.createdByBotId||s.management==='archived')),
    workers:rows.filter(s=>s.createdByBotId&&s.management!=='archived'),
    pending: rows.reduce((count, session) => count + (session.pendingApprovalCount ??
      (session.status === 'waiting_approval' ? 1 : 0)), 0),
    exited: rows.filter(session => session.status === 'exited' && session.management !== 'archived' &&
      session.capabilities?.includes('archive')).map(session => session.sessionId)
  }]))
}

// The menu can open for an unselected row. Bind commands to that row before
// any navigation update so a previously selected workspace cannot receive them.
export function projectMenu(id: string, actions: ProjectActions, t: TranslatorFn): DropdownMenuItemSpec[] {
  return [
    {
      id: 'terminal', label: t('sidebar.addTerm'), icon: <TerminalIcon size={14} />,
      disabled: !actions.canCreateTerminal, onSelect: () => actions.onTerminal(id)
    },
    {
      id: 'agent', label: t('sidebar.addAgent'), icon: <BotIcon size={14} />,
      disabled: !actions.canCreateAgent, onSelect: () => actions.onAgent(id)
    }
  ]
}

export function ProjectTree(props: ProjectTreeProps) {
  const t = useT()
  const listId = useId()
  const [collapsed, setCollapsed] = useState(false)
  const byWorkspace = useMemo(() => projectSessionsByWorkspace(props.sessions), [props.sessions])
  const pending = Array.from(byWorkspace.values()).reduce((sum, row) => sum + row.pending, 0)
  const Arrow = collapsed ? ChevronRightIcon : ChevronDownIcon
  return (
    <section className="hb-sidebar__section hb-projects" data-collapsed={collapsed}>
      <div className="hb-sidebar__header">
        <button type="button" className="hb-sidebar__heading hb-projects__toggle"
          aria-expanded={!collapsed} aria-controls={listId} onClick={() => setCollapsed(value => !value)}>
          <Arrow size={14} aria-hidden />
          <span>{t('sidebar.projects')}</span>
          <span className="hb-sidebar__count hb-tabular">{props.workspaces.length}</span>
          {collapsed && pending > 0 && <Badge variant="warning">{t('history.pendingCount', { count: pending })}</Badge>}
        </button>
        <Tooltip content={t('sidebar.addProject')}>
          <Button aria-label={t('sidebar.addProject')} size="sm" variant="ghost" onClick={() => { setCollapsed(false); props.onAdd() }}>
            <PlusIcon size={16} aria-hidden />
          </Button>
        </Tooltip>
      </div>
      <div id={listId} className="hb-sidebar__list" hidden={collapsed}>
        {props.workspaces.length === 0 && (
          <EmptyState compact title={t('sidebar.noProjectsTitle')} description={t('sidebar.noProjectsDesc')} />
        )}
        {props.workspaces.map(workspace => (
          <ProjectBranch key={workspace.workspaceId} workspace={workspace}
            rows={byWorkspace.get(workspace.workspaceId)} tree={props} />
        ))}
      </div>
    </section>
  )
}

function ProjectBranch({ workspace, rows, tree }: {
  workspace: WorkspaceInfo
  rows?: { workers:SessionRecord[]; pending: number; groups: ReturnType<typeof groupSessions>, exited: readonly string[] }
  tree: ProjectTreeProps
}) {
  const t = useT()
  const id = useId()
  const active = workspace.workspaceId === tree.selectedId
  const [expanded, setExpanded] = useState(active)
  useEffect(() => { if (active) setExpanded(true) }, [active])
  const description = [workspace.name, workspace.branch, workspace.isMainWorktree && t('sidebar.mainBadge'), workspace.path]
    .filter(Boolean).join(' · ')
  const Arrow = expanded ? ChevronDownIcon : ChevronRightIcon
  const toggle = t(expanded ? 'sidebar.projectCollapse' : 'sidebar.projectExpand', { name: workspace.name })
  const add = t('sidebar.projectNewSession', { name: workspace.name })

  return (
    <div className="hb-project" role="group" aria-label={workspace.name}>
      <div className={`hb-sidebar__row${active ? ' hb-sidebar__row--active' : ''}`}>
        <button type="button" className="hb-sidebar__item" aria-current={active || undefined}
          title={description} aria-label={description} onClick={() => { setExpanded(true); tree.onSelect(workspace.workspaceId) }}>
          <FolderIcon size={15} aria-hidden />
          <span className="hb-sidebar__item-title">{workspace.name}</span>
          {!!rows?.pending && <Badge variant="warning">{t('history.pendingCount', { count: rows.pending })}</Badge>}
        </button>
        <button type="button" className="hb-sidebar__remove-btn"
          aria-label={t('sidebar.removeProjectAria', { name: workspace.name })}
          title={t('sidebar.removeProjectTitle', { name: workspace.name })}
          onClick={() => tree.onRemove(workspace)}>×</button>
        <div className="hb-project__actions">
          <DropdownMenu trigger={
            <Button size="sm" variant="ghost" title={add} aria-label={add}>
              <PlusIcon size={16} aria-hidden />
            </Button>
          } items={projectMenu(workspace.workspaceId, {
            ...tree,
            onTerminal: target => { setExpanded(true); tree.onTerminal(target) },
            onAgent: target => { setExpanded(true); tree.onAgent(target) }
          }, t)} />
          {rows && <Button size="sm" variant="ghost" title={toggle} aria-label={toggle}
            aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(value => !value)}>
            <Arrow size={16} aria-hidden />
          </Button>}
        </div>
      </div>
      <div id={id} className="hb-project__sessions" hidden={!expanded || !rows}>
        {rows && rows.exited.length > 0 && (
          <div className="hb-sidebar__subbar">
            <span className="hb-tabular">{t('sidebar.exitedCount', { count: rows.exited.length })}</span>
            <Button size="sm" variant="ghost" className="hb-sidebar__subbar-btn"
              disabled={tree.archiving} onClick={() => tree.onArchive(rows.exited)}>
              {t('sidebar.archiveExited')}
            </Button>
          </div>
        )}
        {expanded && rows?.groups.agent.map(tree.renderSession)}
        {expanded && !!rows?.workers.length && <Disclosure defaultOpen className="hb-session-group"
          summary="Workers" trailing={rows.workers.length}>
          <WorkerGroup sessions={rows.workers} render={tree.renderSession}/>
        </Disclosure>}
        {expanded && rows?.groups.terminal.map(tree.renderSession)}
        {expanded && !!rows?.groups.archived.length && (
          <Disclosure defaultOpen className="hb-session-group"
            summary={t('session.archived')} trailing={rows.groups.archived.length}>
            {rows.groups.archived.map(tree.renderSession)}
          </Disclosure>
        )}
      </div>
    </div>
  )
}
