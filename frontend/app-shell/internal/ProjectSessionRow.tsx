import type { BotRecord, SessionRecord } from '@harbor/contracts'
import {
  Badge,
  DropdownMenu,
  MoreIcon,
  SplitRightIcon,
  StatusDot,
  Tooltip,
  useI18n,
  type DropdownMenuItemSpec
} from '../../design-system/index.js'
import { formatRelativeTime, formatSessionSubtitle } from './app-shell-helpers.js'
import { agentStatusIndicator, agentStatusLabel } from './shell-status.js'

export interface ProjectSessionRowProps {
  readonly session: SessionRecord
  readonly active: boolean
  readonly available: boolean
  readonly nowMs: number
  readonly sessionsById: ReadonlyMap<string, SessionRecord>
  readonly botsById: ReadonlyMap<string, BotRecord>
  readonly onSelect: (sessionId: string, beside?: boolean) => void
  readonly onInspect: (sessionId: string) => void
}

export function ProjectSessionRow({
  session,
  active,
  available,
  nowMs,
  sessionsById,
  botsById,
  onSelect,
  onInspect
}: ProjectSessionRowProps) {
  const { locale, t } = useI18n()
  const archived = session.management === 'archived'
  const status = session.status
  const isExited = status === 'exited'
  const dot = agentStatusIndicator(status)
  const statusTitle = agentStatusLabel(status, t)
  const pendingCount = session.pendingApprovalCount ?? (status === 'waiting_approval' ? 1 : 0)
  const sessionTitle = session.title || session.agentKind || session.sessionId
  const subtitle = formatSessionSubtitle(session, status, locale)
  const relativeTime = formatRelativeTime(session.updatedAtMs || session.createdAtMs, nowMs, locale)
  const origin = session.createdBySessionId && sessionsById.get(session.createdBySessionId)
  const creatorBot = session.createdByBotId ? botsById.get(session.createdByBotId) : undefined

  return (
    <div
      className={`hb-sidebar__row${active ? ' hb-sidebar__row--active' : ''}${
        isExited ? ' hb-sidebar__row--exited' : ''
      }`}
    >
      <button
        type="button"
        className="hb-sidebar__item"
        title={sessionTitle + ' · ' + subtitle + ' · ' + statusTitle}
        disabled={!archived && !available}
        onClick={(event) =>
          archived ? onInspect(session.sessionId) : onSelect(session.sessionId, event.shiftKey)
        }
      >
        <div className="hb-sidebar__item-main">
          <StatusDot tone={dot.tone} pulse={dot.pulse} title={statusTitle} />
          <div className="hb-sidebar__item-text">
            <div className="hb-sidebar__item-title-row">
              <span className="hb-sidebar__item-title">{sessionTitle}</span>
              <span className="hb-sidebar__item-time hb-tabular">{relativeTime}</span>
            </div>
          </div>
        </div>
        <div className="hb-sidebar__item-badges">
          {session.createdByBotId ? (
            <Tooltip
              content={t('sidebar.createdByBotTooltip', {
                name:
                  (creatorBot?.name ?? session.createdByBotId) +
                  ' · ' +
                  (origin ? origin.title : session.createdBySessionId ?? t('bot.unknownOrigin'))
              })}
            >
              <span>
                <Badge variant="accent">{t('sidebar.createdByBotBadge')}</Badge>
              </span>
            </Tooltip>
          ) : null}
          {!archived && pendingCount > 0 ? (
            <span title={t('history.pendingCount', { count: pendingCount })}>
              <Badge variant="warning">{pendingCount}</Badge>
            </span>
          ) : null}
        </div>
      </button>
      <DropdownMenu
        align="end"
        trigger={
          <button
            type="button"
            className="hb-sidebar__remove-btn hb-sidebar__details"
            aria-label={t('session.manage', { title: sessionTitle })}
            title={t('session.manage', { title: sessionTitle })}
          >
            <MoreIcon size={15} aria-hidden />
          </button>
        }
        items={[
          ...(!archived
            ? [
                {
                  id: 'beside',
                  label: t('layout.beside'),
                  icon: <SplitRightIcon size={14} aria-hidden />,
                  disabled: !available,
                  onSelect: () => onSelect(session.sessionId, true)
                } satisfies DropdownMenuItemSpec
              ]
            : []),
          {
            id: 'details',
            label: t('session.details'),
            onSelect: () => onInspect(session.sessionId)
          }
        ]}
      />
    </div>
  )
}
