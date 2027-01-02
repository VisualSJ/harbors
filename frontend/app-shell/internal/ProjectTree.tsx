import type { ResourceBranch } from '../../plugin-api/index.js'
import type { SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { sessionAttentionCount } from '../../agent-ui/index.js'
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import {
  HostLabel,
  PinIcon,
  CopyIcon,
  showManualCopy,
  ChatIcon,
  Badge,
  Tooltip,
  MoreIcon,
  ScopeIcon,
  ScopeIconPicker,
  StatusIcon,
  DropdownMenu,
  EmptyState,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderMinusIcon,
  PlusIcon,
  TerminalIcon,
  useT,
  type DropdownMenuItemSpec,
  type HostBadgeMeta,
  type HostTone,
  type ScopeIconKey,
  type TranslatorFn
} from '../../design-system/index.js'

export interface ProjectActions {
  readonly canCreateTerminal: boolean
  readonly canCreateAgent: boolean
  readonly onTerminal: (workspaceId: string) => void
  readonly onImportExternal?: (id: string) => void
  readonly onAgent: (workspaceId: string) => void
}

interface ProjectTreeProps extends ProjectActions {
  readonly branch?: ResourceBranch
  readonly canMutate?: (id: string) => boolean
  readonly sortRows: (rows: ReactElement[]) => ReactElement[]
  readonly pinItem: (id: string) => DropdownMenuItemSpec
  readonly hostLabel?: (id: string) => string
  readonly hostBadge?: (id: string) => HostBadgeMeta | undefined
  readonly workspaces: readonly WorkspaceInfo[]
  readonly temporaryGroups?: readonly string[]
  readonly sessions: readonly SessionRecord[]
  readonly selectedId: string | null
  readonly onAdd: () => void
  readonly onSelect: (workspaceId: string) => void
  readonly onChangeIcon?: (workspace: WorkspaceInfo, icon: ScopeIconKey | null) => void
  readonly onRemove: (workspace: WorkspaceInfo) => void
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
    Array.from(byWorkspace, ([id, rows]) => {
      const activeRows = rows.filter((s) => s.management !== 'archived')
      const pending = rows.reduce((count, session) => count + sessionAttentionCount(session), 0)
      const attention =
        pending > 0 ||
        activeRows.some((s) => {
          const st = s.execution?.status ?? s.status
          return (
            st === 'waiting_approval' ||
            st === 'waiting_input' ||
            s.dispatchStatus === 'waiting_input'
          )
        })
      const running = activeRows.some((s) => (s.execution?.status ?? s.status) === 'running')
      const error = activeRows.some((s) => (s.execution?.status ?? s.status) === 'error')
      return [
        id,
        {
          running,
          pending,
          attention,
          error,
          exited: rows
            .filter(
              (session) =>
                session.status === 'exited' &&
                session.management !== 'archived' &&
                session.capabilities?.includes('archive')
            )
            .map((session) => session.sessionId)
        }
      ]
    })
  )
}

// The menu can open for an unselected row. Bind commands to that row before
// any navigation update so a previously selected workspace cannot receive them.
export function projectMenu(
  id: string,
  actions: ProjectActions,
  t: TranslatorFn,
  workspacePath?: string
): DropdownMenuItemSpec[] {
  const items: DropdownMenuItemSpec[] = [
    {
      id: 'agent',
      label: t('sidebar.addAgent'),
      icon: <ChatIcon size={14} aria-hidden />,
      disabled: !actions.canCreateAgent,
      onSelect: () => actions.onAgent(id)
    },
    {
      id: 'terminal',
      label: t('chat.openTerminal'),
      icon: <TerminalIcon size={14} aria-hidden />,
      disabled: !actions.canCreateTerminal,
      onSelect: () => actions.onTerminal(id)
    }
  ]
  if (actions.onImportExternal) {
    items.push({
      id: 'import',
      label: t('sidebar.importExternal'),
      disabled: !actions.canCreateAgent,
      onSelect: () => actions.onImportExternal?.(id)
    })
  }
  if (workspacePath) {
    items.push({
      id: 'copy-path',
      label: t('sidebar.copyPath'),
      icon: <CopyIcon size={14} aria-hidden />,
      onSelect: () => {
        if (window.__harborSession || !navigator.clipboard) return showManualCopy(workspacePath)
        void navigator.clipboard.writeText(workspacePath).catch(() => showManualCopy(workspacePath))
      }
    })
  }
  return items
}

export function ProjectTree(props: ProjectTreeProps) {
  const t = useT()
  const [collapsed, setCollapsed] = useState(false)
  const DisclosureIcon = collapsed ? ChevronRightIcon : ChevronDownIcon
  const byWorkspace = useMemo(() => projectSessionsByWorkspace(props.sessions), [props.sessions])
  const [iconPickerWorkspaceId, setIconPickerWorkspaceId] = useState<string | null>(null)
  useEffect(() => {
    if (iconPickerWorkspaceId && props.canMutate?.(iconPickerWorkspaceId) === false) setIconPickerWorkspaceId(null)
  }, [iconPickerWorkspaceId, props.canMutate])
  return (
    <section className="hb-sidebar__section hb-projects" data-collapsed={collapsed}>
      {!props.branch && <div className="hb-sidebar__header">
        <v-button
          type="button"
          className="hb-sidebar__heading"
          aria-expanded={String(!collapsed)}
          onClick={() => setCollapsed(value => !value)}
        >
          <DisclosureIcon aria-hidden size={12} strokeWidth={1.9} />
          <span>{t('sidebar.projects')}</span>
          <span className="hb-sidebar__count hb-tabular">{props.workspaces.length}</span>
        </v-button>
        <Tooltip content={t('sidebar.addProject')}>
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm" aria-label={t('sidebar.addProject')} size="sm" onClick={props.onAdd}>
            <PlusIcon size={16} aria-hidden />
          </v-button>
        </Tooltip>
      </div>}
      <div className="hb-sidebar__list" hidden={collapsed}>
        {props.temporaryGroups?.map(id => {
          const name = t('projectModal.noProject')
          const badge = props.hostBadge?.(id)
          return props.branch?.wrap(id, name, <ProjectRow name={name} items={[]}
            host={badge?.name ?? props.hostLabel?.(id)} hostTone={badge?.tone} hostOffline={badge?.offline}
            active={id === props.selectedId} onSelect={() => props.onSelect(id)} />)
        })}
        {!props.temporaryGroups?.length && props.workspaces.length === 0 && (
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
            const stat = props.branch?.status(id)
            const writable = props.canMutate?.(id) ?? true
            const actions = {
              ...props,
              canCreateAgent: writable && props.canCreateAgent,
              canCreateTerminal: writable && props.canCreateTerminal,
            }
            const items = projectMenu(id, actions, t, workspace.path)
            if (writable && props.onChangeIcon) {
              items.push({
                id: 'change-icon',
                label: t('scopeIcon.changeMenu'),
                icon: <ScopeIcon kind="project" icon={workspace.icon} seed={name} size={14} />,
                onSelect: () => setIconPickerWorkspaceId(id)
              })
            }
            items.push(props.pinItem(id))
            items.push({
              id: 'remove',
              label: t('sidebar.removeProjectAria', { name }),
              icon: <FolderMinusIcon size={14} aria-hidden />,
              danger: true,
              disabled: !writable,
              onSelect: () => props.onRemove(workspace)
            })
            const badge = props.hostBadge?.(id)
            const host = badge?.name ?? props.hostLabel?.(id)
            const row = (
              <ProjectRow
                key={id}
                name={name}
                branch={workspace.branch}
                icon={workspace.icon}
                host={host}
                hostTone={badge?.tone}
                hostOffline={badge?.offline}
                active={id === props.selectedId}
                description={[
                  name,
                  workspace.branch,
                  workspace.branch && workspace.isMainWorktree && t('sidebar.mainBadge'),
                  workspace.path
                ]
                  .filter(Boolean)
                  .join(' · ')}
                running={stat?.running ?? rows?.running}
                pending={stat?.count ?? rows?.pending}
                attention={stat?.pending ?? rows?.attention}
                error={stat?.error ?? rows?.error}
                items={items}
                iconPickerOpen={iconPickerWorkspaceId === id}
                onIconPickerOpenChange={(open) => setIconPickerWorkspaceId(open ? id : null)}
                onChangeIcon={writable && props.onChangeIcon ? (nextIcon) => props.onChangeIcon!(workspace, nextIcon) : undefined}
                onSelect={() => props.onSelect(id)}
              />
            )
            return props.branch?.wrap(id, name, row) ?? row
          })
        )}
      </div>
    </section>
  )
}

export function ProjectRow({
  branch,
  name,
  icon,
  host,
  hostTone,
  hostOffline,
  description,
  active,
  running,
  pending,
  attention,
  error,
  items,
  iconPickerOpen,
  onIconPickerOpenChange,
  onChangeIcon,
  onSelect
}: {
  name: string
  branch?: string
  icon?: string | null
  host?: string
  hostTone?: HostTone
  hostOffline?: boolean
  description?: string
  active?: boolean
  running?: boolean
  pending?: number
  attention?: boolean
  error?: boolean
  items: DropdownMenuItemSpec[]
  iconPickerOpen?: boolean
  onIconPickerOpenChange?: (open: boolean) => void
  onChangeIcon?: (icon: ScopeIconKey | null) => void
  onSelect?: () => void
}) {
  const t = useT()
  const more = t('sidebar.more', { name })
  const changeIconLabel = t('scopeIcon.changeAria', { name })
  const isDisabled = !onSelect
  const trimmedHost = host?.trim() || undefined
  const rowTooltip = [
    description || name,
    trimmedHost && (!description || !description.split(' · ').includes(trimmedHost))
      ? trimmedHost
      : undefined
  ]
    .filter(Boolean)
    .join(' · ')
  const glyph = <ScopeIcon kind="project" icon={icon} seed={name} size={15} />
  const hasAttention = Boolean(attention || (pending && pending > 0))
  const statusDot = hasAttention
    ? { tone: 'warning' as const, pulse: true }
    : running
      ? { tone: 'running' as const, pulse: true }
      : error
        ? { tone: 'error' as const, pulse: false }
        : {}
  const iconNode = (
    <StatusIcon {...statusDot}>
      {onChangeIcon && !isDisabled ? (
        <ScopeIconPicker
          kind="project"
          value={icon}
          seed={name}
          open={iconPickerOpen}
          onOpenChange={onIconPickerOpenChange}
          onSelect={onChangeIcon}
          tooltip={changeIconLabel}
          side="right"
          align="start"
          trigger={
            <v-button
              type="button"
              className="hb-project-avatar hb-sidebar__icon-trigger"
              aria-label={changeIconLabel}
              onClick={(e) => e.stopPropagation()}
            >
              {glyph}
            </v-button>
          }
        />
      ) : (
        <span className="hb-project-avatar" aria-hidden="true">
          {glyph}
        </span>
      )}
    </StatusIcon>
  )
  return (
    <div className="hb-project" role="group" aria-label={name}>
      <div className={'hb-sidebar__row' + (active ? ' hb-sidebar__row--active' : '')}>
        <div className="hb-sidebar__avatar-slot">{iconNode}</div>
        <v-button
          type="button"
          className="hb-sidebar__item hb-sidebar__item--with-avatar"
          aria-current={active ? 'true' : undefined}
          title={rowTooltip || undefined}
          disabled={isDisabled}
          onClick={onSelect}
        >
          <div className="hb-sidebar__item-main">
            <div className="hb-sidebar__item-text">
              <span className="hb-sidebar__item-title-row hb-project__title-row">
                <span className="hb-sidebar__item-title">
                  {items.some((i) => i.id === 'unpin') && <PinIcon size={11} aria-hidden />} {name}
                </span>
                {!!pending && (
                  <Badge variant="warning" title={t('sidebar.attention', { count: pending })}>
                    {pending}
                  </Badge>
                )}
              </span>
              {branch && <span className="hb-sidebar__item-sub">{branch}</span>}
              {trimmedHost ? (
                <span className="hb-project__meta">
                  <HostLabel
                    name={trimmedHost}
                    title={trimmedHost}
                    tone={hostTone}
                    offline={hostOffline}
                  />
                </span>
              ) : null}
            </div>
          </div>
        </v-button>
        {items.length > 0 && (
          <DropdownMenu
            align="end"
            items={items}
            trigger={
              <v-button
                type="button"
                className="hb-sidebar__remove-btn hb-sidebar__details"
                aria-label={more}
                title={more}
              >
                <MoreIcon size={15} aria-hidden />
              </v-button>
            }
          />
        )}
      </div>
    </div>
  )
}
