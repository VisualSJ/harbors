import type { BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import {
  Badge,
  Select,
  BotIcon,
  Button,
  LayersIcon,
  Popover,
  StatusIcon,
  TerminalIcon,
  useI18n
} from '../../design-system/index.js'
import { WorkerGroup, agentStatusIndicator, agentStatusLabel, sessionPurpose } from '../../agent-ui/index.js'

export interface BotHeaderActionsProps {
  readonly bot: BotRecord
  readonly managedSessions: readonly SessionRecord[]
  readonly workspacesById: ReadonlyMap<string, WorkspaceInfo>
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onHibernateSession: (sessionId: string) => void
  readonly onStart?: (workspace: string) => void
  readonly onInspect?: (id: string) => void
  readonly onOpenSession: (sessionId: string) => void
}

export function BotHeaderActions({
  managedSessions,
  workspacesById,
  open,
  onOpenChange,
  onHibernateSession,
  onStart,
  onInspect,
  onOpenSession
}: BotHeaderActionsProps) {
  const { t } = useI18n()
  if (!onStart && managedSessions.length === 0) return null

  return (
    <>
      <Popover
        open={open}
        onOpenChange={onOpenChange}
        align="end"
        side="bottom"
        className="hb-bot-managed-popover"
        trigger={
          <Button
            size="sm"
            variant="ghost"
            className="hb-worker-trigger"
            title={t('bot.managedButton', { count: managedSessions.length })}
            aria-label={t('bot.managedButton', { count: managedSessions.length })}
          >
            <LayersIcon size={16} strokeWidth={1.8} aria-hidden />
            <span aria-hidden>{managedSessions.length}</span>
          </Button>
        }
      >
        <div className="hb-bot-managed">
          <div className="hb-bot-managed__header">
            <span>{t('bot.managedTitle')}</span>
            <Badge variant="neutral">{managedSessions.length}</Badge>
          </div>
          {onStart && (
            <Select
              ariaLabel={t('bot.startWorker')}
              value=""
              placeholder={'＋ ' + t('bot.startWorker')}
              disabled={!workspacesById.size}
              onValueChange={(id) => {
                onOpenChange(false)
                onStart(id)
              }}
              options={Array.from(workspacesById.values(), (w) => ({ value: w.workspaceId, label: w.name }))}
            />
          )}
          {managedSessions.length === 0 ? (
            <p className="hb-bot-managed__empty">{t('bot.managedEmpty')}</p>
          ) : (
            <div className="hb-bot-managed__list">
              <WorkerGroup
                sessions={managedSessions}
                render={(ms) => {
                  const Icon = sessionPurpose(ms) === 'terminal' ? TerminalIcon : BotIcon
                  const dot = agentStatusIndicator(ms.execution?.status ?? ms.status)
                  const statusText = agentStatusLabel(ms.execution?.status ?? ms.status, t)
                  const project = workspacesById.get(ms.workspaceId)
                  const canHibernateChild = ms.capabilities?.includes('hibernate')

                  return (
                    <div key={ms.sessionId} className="hb-bot-managed__row">
                      <div className="hb-bot-managed__meta">
                        <div className="hb-bot-managed__title-row">
                          <StatusIcon {...dot} title={statusText}>
                            <Icon size={15} aria-hidden />
                          </StatusIcon>
                          <span className="hb-bot-managed__title" title={ms.title}>
                            {ms.title || ms.sessionId}
                          </span>
                        </div>
                        <span className="hb-bot-managed__sub">
                          {project?.name ?? ms.workspaceId} · {statusText}
                        </span>
                      </div>
                      <div className="hb-bot-managed__actions">
                        {onInspect && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              onOpenChange(false)
                              onInspect(ms.sessionId)
                            }}
                          >
                            {t('session.details')}
                          </Button>
                        )}
                        {canHibernateChild ? (
                          <Button size="sm" variant="ghost" onClick={() => onHibernateSession(ms.sessionId)}>
                            {t('chat.hibernate')}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            onOpenChange(false)
                            onOpenSession(ms.sessionId)
                          }}
                        >
                          {t('common.open')}
                        </Button>
                      </div>
                    </div>
                  )
                }}
              />
            </div>
          )}
        </div>
      </Popover>
    </>
  )
}
