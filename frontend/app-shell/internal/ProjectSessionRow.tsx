import { resourceHost, type BotRecord, type SessionRecord } from '@harbor/contracts'
import {
  Badge,
  DropdownMenu,
  FileTextIcon,
  MoreIcon,
  PinIcon,
  SessionTreeRow,
  useI18n,
  type DropdownMenuItemSpec,
  type SessionKind
} from '../../design-system/index.js'
import {
  delegationOrigin,
  formatParentActiveWorkerSummary,
  formatRelativeTime,
  formatSessionSubtitle
} from './app-shell-helpers.js'
import { agentStatusIndicator, agentStatusLabel, sessionAttentionCount, sessionPurpose } from '../../agent-ui/index.js'

export interface ProjectSessionRowProps {
  readonly session: SessionRecord
  readonly workspaceName?: string
  readonly localNodeId?: string
  readonly hostLabel?: (id: string) => string
  readonly active: boolean
  readonly available: boolean
  readonly nowMs: number
  readonly sessionsById: ReadonlyMap<string, SessionRecord>
  readonly botsById: ReadonlyMap<string, BotRecord>
  readonly childWorkers?: readonly SessionRecord[]
  readonly onSelect: (sessionId: string) => void
  readonly pinned?: boolean
  readonly pinItem?: DropdownMenuItemSpec
  readonly onRegister?: () => void
  readonly temporary?: boolean
  readonly onArchive?: () => void
  readonly onInspect: (sessionId: string) => void
}

export function ProjectSessionRow({
  session,
  workspaceName,
  localNodeId,
  hostLabel,
  active,
  available,
  nowMs,
  sessionsById,
  botsById,
  childWorkers,
  onSelect,
  pinned,
  pinItem,
  onRegister, temporary, onArchive,
  onInspect
}: ProjectSessionRowProps) {
  const { locale, t } = useI18n()
  const archived = session.management === 'archived'
  const status = session.execution?.status ?? session.status
  const isExited = status === 'exited'
  const delegator = delegationOrigin(session, localNodeId)
  const sessionIconKind: SessionKind =
    sessionPurpose(session) === 'terminal'
      ? 'terminal'
      : delegator
        ? 'worker'
        : session.botId
          ? 'bot'
          : 'project'
  const dot = agentStatusIndicator(status)
  const statusTitle = agentStatusLabel(status, t)
  const pendingCount = sessionAttentionCount(session)
  const title = session.title || session.agentKind || session.sessionId
  const sessionTitle = title
  const subtitle = formatSessionSubtitle(session, status, locale)
  const relativeTime = formatRelativeTime(session.updatedAtMs || session.createdAtMs, nowMs, locale)
  const origin = delegator?.parentSessionId ? sessionsById.get(delegator.parentSessionId) : undefined
  const creatorBot = delegator ? botsById.get(delegator.parentBotId) : undefined
  const targetBot = session.botId ? botsById.get(session.botId) : undefined
  const targetHostName = resourceHost(session.sessionId) ? hostLabel?.(session.sessionId) : undefined
  const targetLabel = session.botId
    ? targetBot
      ? targetHostName
        ? `@${targetHostName} / ${targetBot.name}`
        : targetBot.name
      : undefined
    : workspaceName

  const context = delegator
    ? [session.agentKind, targetLabel, statusTitle].filter(Boolean).join(' · ')
    : undefined
  const terminalHint =
    !delegator && !archived && !isExited && sessionPurpose(session) === 'terminal' && session.agentKind
      ? t('session.detectedCli', { name: session.agentKind })
      : undefined
  const originHostName =
    delegator?.hostName ||
    (delegator && resourceHost(delegator.parentBotId) ? hostLabel?.(delegator.parentBotId) : undefined)
  const parentBotLabel = delegator
    ? originHostName && delegator.hostId
      ? `@${originHostName} / ${creatorBot?.name ?? delegator.botName ?? delegator.parentBotId}`
      : (creatorBot?.name ?? delegator.botName ?? delegator.parentBotId)
    : undefined
  const source =
    delegator &&
    t('sidebar.createdByBotTooltip', {
      name: [parentBotLabel, origin ? origin.title : undefined].filter(Boolean).join(' · ')
    })
  const activeWorkerSummary =
    !archived && childWorkers && childWorkers.length > 0
      ? formatParentActiveWorkerSummary(childWorkers, t)
      : undefined

  const menuItems: DropdownMenuItemSpec[] = []
  if (!archived && onRegister) {
    menuItems.push({ id: 'register', label: t('projectModal.promote'), onSelect: onRegister })
  }
  if (!archived && pinItem) {
    menuItems.push(pinItem)
  }
  if (!archived && onArchive && session.capabilities?.includes('archive')) {
    menuItems.push({ id: 'archive', label: t('session.archive'), onSelect: onArchive })
  }
  menuItems.push({
    id: 'details',
    label: t('session.details'),
    icon: <FileTextIcon size={14} aria-hidden />,
    onSelect: () => onInspect(session.sessionId)
  })
  const moreLabel = t('sidebar.more', { name: sessionTitle })

  return (
    <div
      className={`hb-sidebar__row hb-tree-row${active ? ' hb-sidebar__row--active' : ''}${
        isExited ? ' hb-sidebar__row--exited' : ''
      }`}
    >
      <SessionTreeRow
        kind={sessionIconKind} tone={dot.tone} pulse={dot.pulse} statusTitle={statusTitle}
        className="hb-sidebar__item"
        aria-current={active ? 'true' : undefined}
        title={[sessionTitle, temporary && session.cwd, activeWorkerSummary?.text ?? context ?? subtitle, source]
          .filter(Boolean)
          .join(' · ')}
        disabled={!archived && !available}
        onClick={() => archived ? onInspect(session.sessionId) : onSelect(session.sessionId)}
      >
        <div className="hb-sidebar__item-text">
          <div className="hb-sidebar__item-title-row">
            <span className="hb-sidebar__item-title">
              {pinned && <PinIcon size={11} aria-hidden />} {sessionTitle}
            </span>
            {pendingCount > 0 && (
              <Badge variant="warning" title={t('sidebar.attention', { count: pendingCount })}>{pendingCount}</Badge>
            )}
            <span className="hb-sidebar__item-time hb-tabular">{relativeTime}</span>
          </div>
          {activeWorkerSummary && (
            <span
              className={`hb-sidebar__item-sub hb-sidebar__item-sub--${activeWorkerSummary.tone}`}
            >
              {activeWorkerSummary.text}
            </span>
          )}
          {temporary && <span className="hb-sidebar__item-sub">{session.cwd}</span>}
          {context && <span className="hb-sidebar__item-sub">{context}</span>}
          {terminalHint && <span className="hb-sidebar__item-sub">{terminalHint}</span>}
          {source && <span className="hb-sidebar__item-sub">{source}</span>}
        </div>
      </SessionTreeRow>
      {menuItems.length > 1 ? (
        <DropdownMenu
          align="end"
          items={menuItems}
          trigger={
            <v-button
              type="button"
              className="hb-sidebar__remove-btn hb-sidebar__details"
              aria-label={moreLabel}
              title={moreLabel}
            >
              <MoreIcon size={14} aria-hidden />
            </v-button>
          }
        />
      ) : (
        <v-button
          type="button"
          className="hb-sidebar__remove-btn hb-sidebar__details"
          aria-label={t('session.details') + ' · ' + sessionTitle}
          title={t('session.details')}
          onClick={() => onInspect(session.sessionId)}
        >
          <FileTextIcon size={14} aria-hidden />
        </v-button>
      )}
    </div>
  )
}
