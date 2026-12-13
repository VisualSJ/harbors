import type { BotRecord, SessionRecord } from '@harbor/contracts'
import {
  Badge,
  BotIcon,
  Button,
  Disclosure,
  EmptyState,
  SettingsIcon,
  StatusDot,
  useI18n
} from '../../design-system/index.js'
import { agentStatusIndicator, agentStatusLabel } from './shell-status.js'

export interface BotSidebarSectionProps {
  readonly bots: readonly BotRecord[]
  readonly botArchives: readonly SessionRecord[]
  readonly sessionsById: ReadonlyMap<string, SessionRecord>
  readonly botsBySession: ReadonlyMap<string, BotRecord>
  readonly managedCountByBot: ReadonlyMap<string, number>
  readonly focusedSessionId: string | undefined
  readonly canCreateBot: boolean
  readonly supportsStructured: boolean
  readonly conversations: (botId: string) => readonly SessionRecord[]
  readonly onAddBot: () => void
  readonly onSelectBot: (botId: string) => void
  readonly onOpenSettings: (bot: BotRecord) => void
  readonly onInspectSession: (sessionId: string) => void
  readonly onRemoveBot: (bot: BotRecord) => void
}

export function BotSidebarSection({
  bots,
  botArchives,
  sessionsById,
  botsBySession,
  managedCountByBot,
  focusedSessionId,
  canCreateBot,
  supportsStructured,
  conversations,
  onAddBot,
  onSelectBot,
  onOpenSettings,
  onInspectSession,
  onRemoveBot
}: BotSidebarSectionProps) {
  const { t } = useI18n()

  return (
    <div className="hb-sidebar__section">
      <div className="hb-sidebar__header">
        <span className="hb-sidebar__heading">
          <BotIcon size={12} strokeWidth={1.9} />
          <span>{t('sidebar.bots')}</span>
          <span className="hb-sidebar__count hb-tabular">{bots.length}</span>
        </span>
        <Button size="sm" variant="ghost" disabled={!canCreateBot} onClick={onAddBot}>
          {t('sidebar.addBot')}
        </Button>
      </div>
      <div className="hb-sidebar__list">
        {bots.length === 0 && !botArchives.length ? (
          <EmptyState
            compact
            title={t('sidebar.noBotsTitle')}
            description={t('sidebar.noBotsDesc')}
          />
        ) : (
          bots.map((bot) => {
            const botChats = conversations(bot.botId)
            const botSessionRecord =
              botChats.find((s) => s.sessionId === focusedSessionId) ??
              sessionsById.get(bot.mainSessionId)
            const status = botSessionRecord?.status ?? 'idle'
            const dot = agentStatusIndicator(status)
            const statusTitle = agentStatusLabel(status, t)
            const managedCount = managedCountByBot.get(bot.botId) ?? 0
            const pending = botChats.reduce(
              (n, s) => n + (s.pendingApprovalCount ?? (s.status === 'waiting_approval' ? 1 : 0)),
              0
            )
            const botSubtitle =
              managedCount > 0
                ? t('sidebar.botManagedCount', {
                    agentKind: bot.agentKind,
                    count: managedCount
                  })
                : t('sidebar.botSubtitleIdle', { agentKind: bot.agentKind })

            return (
              <div
                key={bot.botId}
                className={`hb-sidebar__row${
                  botsBySession.get(focusedSessionId ?? '')?.botId === bot.botId
                    ? ' hb-sidebar__row--active'
                    : ''
                }`}
              >
                <button
                  type="button"
                  className="hb-sidebar__item"
                  disabled={!supportsStructured}
                  onClick={() => onSelectBot(bot.botId)}
                >
                  <div className="hb-sidebar__item-main">
                    <StatusDot tone={dot.tone} pulse={dot.pulse} title={statusTitle} />
                    <div className="hb-sidebar__item-text" title={bot.purpose}>
                      <span className="hb-sidebar__item-title">{bot.name}</span>
                      <span className="hb-sidebar__item-sub">
                        {pending > 0 ? (
                          <Badge variant="warning">
                            {t('history.pendingCount', { count: pending })}
                          </Badge>
                        ) : (
                          botSubtitle
                        )}
                      </span>
                    </div>
                  </div>
                </button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="hb-bot-settings-button"
                  aria-label={t('bot.settingsTitle', { name: bot.name })}
                  title={t('bot.settings')}
                  onClick={() => onOpenSettings(bot)}
                >
                  <SettingsIcon size={15} aria-hidden />
                </Button>
                {botSessionRecord && (
                  <button
                    type="button"
                    className="hb-sidebar__remove-btn hb-sidebar__details"
                    aria-label={t('session.manage', { title: bot.name })}
                    title={t('session.details')}
                    onClick={() => onInspectSession(botSessionRecord.sessionId)}
                  >
                    •••
                  </button>
                )}
                <button
                  type="button"
                  className="hb-sidebar__remove-btn"
                  aria-label={t('sidebar.removeBotAria', { name: bot.name })}
                  title={t('sidebar.removeBotTitle', { name: bot.name })}
                  onClick={() => onRemoveBot(bot)}
                >
                  ×
                </button>
              </div>
            )
          })
        )}
        {botArchives.length > 0 && (
          <Disclosure summary={t('session.archivedBots')} trailing={botArchives.length}>
            {botArchives.map((session) => (
              <div className="hb-sidebar__row" key={session.sessionId}>
                <button
                  className="hb-sidebar__item"
                  onClick={() => onInspectSession(session.sessionId)}
                >
                  <span className="hb-sidebar__item-title">
                    {botsBySession.get(session.sessionId)?.name ?? session.botId} · {session.title}
                  </span>
                </button>
              </div>
            ))}
          </Disclosure>
        )}
      </div>
    </div>
  )
}
