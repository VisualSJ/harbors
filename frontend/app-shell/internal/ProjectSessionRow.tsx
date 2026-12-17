import type { BotRecord, SessionRecord } from '@harbor/contracts'
import {
  Badge,
  BotIcon,
  ChatIcon,
  PinIcon,
  PinOffIcon,
  FileTextIcon,
  StatusIcon,
  TerminalIcon,
  useI18n
} from '../../design-system/index.js'
import { formatRelativeTime, formatSessionSubtitle } from './app-shell-helpers.js'
import { agentStatusIndicator, agentStatusLabel, sessionAttentionCount, sessionPurpose } from '../../agent-ui/index.js'

export interface ProjectSessionRowProps {
  readonly session: SessionRecord
  readonly workspaceName?: string
  readonly active: boolean
  readonly available: boolean
  readonly nowMs: number
  readonly sessionsById: ReadonlyMap<string, SessionRecord>
  readonly botsById: ReadonlyMap<string, BotRecord>
  readonly onSelect: (sessionId: string, beside: boolean) => void
  readonly hiddenFromTabs?: boolean
  readonly onToggleTab?: (sessionId: string) => void
  readonly onInspect: (sessionId: string) => void
}

export function ProjectSessionRow({
  session,
  workspaceName,
  active,
  available,
  nowMs,
  sessionsById,
  botsById,
  onSelect,
  hiddenFromTabs,
  onToggleTab,
  onInspect
}: ProjectSessionRowProps) {
  const { locale, t } = useI18n()
  const archived = session.management === 'archived'
  const Pin = hiddenFromTabs ? PinIcon : PinOffIcon
  const toggleLabel = t(hiddenFromTabs ? 'tabs.showSession' : 'tabs.hideSession')
  const status = session.execution?.status ?? session.status
  const isExited = status === 'exited'
  const Icon = session.createdByBotId
      ? BotIcon
      : sessionPurpose(session) === 'terminal'
        ? TerminalIcon
        : ChatIcon
  const dot = agentStatusIndicator(status)
  const statusTitle = agentStatusLabel(status, t)
  const pendingCount = sessionAttentionCount(session)
  const title = session.title || session.agentKind || session.sessionId
  const sessionTitle = title
  const subtitle = formatSessionSubtitle(session, status, locale)
  const relativeTime = formatRelativeTime(session.updatedAtMs || session.createdAtMs, nowMs, locale)
  const origin = session.createdBySessionId && sessionsById.get(session.createdBySessionId)
  const creatorBot = session.createdByBotId ? botsById.get(session.createdByBotId) : undefined

  const context = session.createdByBotId
    ? [session.agentKind, workspaceName, statusTitle].filter(Boolean).join(' · ')
    : undefined
  const source =
    session.createdByBotId &&
    t('sidebar.createdByBotTooltip', {
      name: [creatorBot?.name ?? session.createdByBotId, origin ? origin.title : t('bot.unknownOrigin')].join(
        ' · '
      )
    })

  return (
    <div
      className={`hb-sidebar__row${active ? ' hb-sidebar__row--active' : ''}${
        isExited ? ' hb-sidebar__row--exited' : ''
      }`}
    >
      <button
        type="button"
        className="hb-sidebar__item"
        aria-current={active || undefined}
        title={[sessionTitle, context ?? subtitle, source].filter(Boolean).join(' · ')}
        disabled={!archived && !available}
        onClick={e => archived ? onInspect(session.sessionId) : onSelect(session.sessionId, e.shiftKey)}
      >
        <div className="hb-sidebar__item-main">
          <StatusIcon {...dot} title={statusTitle}>
            <Icon size={16} aria-hidden />
          </StatusIcon>
          <div className="hb-sidebar__item-text">
            <div className="hb-sidebar__item-title-row">
              <span className="hb-sidebar__item-title">{sessionTitle}</span>
              {pendingCount > 0 && (
                <Badge variant="warning" title={t('sidebar.attention', { count: pendingCount })}>{pendingCount}</Badge>
              )}
              <span className="hb-sidebar__item-time hb-tabular">{relativeTime}</span>
            </div>
            {context && <span className="hb-sidebar__item-sub">{context}</span>}
            {source && <span className="hb-sidebar__item-sub">{source}</span>}
          </div>
        </div>
      </button>
      {!archived && onToggleTab && (
        <button
          type="button"
          className="hb-sidebar__remove-btn hb-sidebar__details"
          aria-pressed={!hiddenFromTabs}
          aria-label={toggleLabel + ' · ' + sessionTitle}
          title={toggleLabel}
          onClick={() => onToggleTab(session.sessionId)}
        >
          <Pin size={14} aria-hidden />
        </button>
      )}
      <button
        type="button"
        className="hb-sidebar__remove-btn hb-sidebar__details"
        aria-label={t('session.details') + ' · ' + sessionTitle}
        title={t('session.details')}
        onClick={() => onInspect(session.sessionId)}
      >
        <FileTextIcon size={14} aria-hidden />
      </button>
    </div>
  )
}
