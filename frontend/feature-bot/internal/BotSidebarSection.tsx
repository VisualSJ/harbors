import { Fragment } from 'react'
import type { BotRecord, SessionRecord } from '@harbor/contracts'
import {
  Badge,
  BotIcon,
  Tooltip,
  PlusIcon,
  Button,
  Disclosure,
  DropdownMenu,
  EmptyState,
  MoreIcon,
  SettingsIcon,
  StatusIcon,
  useI18n,
  type DropdownMenuItemSpec
} from '../../design-system/index.js'
import { botConversationStatus } from './status.js'
import { WorkerGroup, agentStatusIndicator, agentStatusLabel } from '../../agent-ui/index.js'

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
  readonly onOpenSettings: (bot: BotRecord, tab?: string) => void
  readonly onOpenWorker?:(id:string)=>void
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
  onOpenWorker,onInspectSession,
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
        <Tooltip content={t('sidebar.addBot')}>
          <Button aria-label={t('sidebar.addBot')} size="sm" variant="ghost" disabled={!canCreateBot} onClick={onAddBot}>
            <PlusIcon size={16} aria-hidden />
          </Button>
        </Tooltip>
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
            const detailsSession =
              botChats.find((s) => s.sessionId === focusedSessionId) ??
              sessionsById.get(bot.mainSessionId)
            const status = botConversationStatus(botChats)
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

            const workers=Array.from(sessionsById.values()).filter(s=>s.createdByBotId===bot.botId&&s.management!=='archived')
            return (
              <Fragment key={bot.botId}>
              <div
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
                    <StatusIcon {...dot} title={statusTitle}>
                      <span className="hb-bot-avatar" aria-hidden="true">
                        {Array.from(bot.name.trim())[0]?.toUpperCase()}
                      </span>
                    </StatusIcon>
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
                <DropdownMenu
                  align="end"
                  trigger={
                    <button
                      type="button"
                      className="hb-sidebar__remove-btn hb-sidebar__details"
                      aria-label={t('session.manage', { title: bot.name })}
                      title={t('session.manage', { title: bot.name })}
                    >
                      <MoreIcon size={15} aria-hidden />
                    </button>
                  }
                  items={[
                    {
                      id: 'settings',
                      label: t('bot.settings'),
                      icon: <SettingsIcon size={14} aria-hidden />,
                      onSelect: () => onOpenSettings(bot)
                    },
                    {
                      id: 'memory',
                      label: t('bot.memoryButton'),
                      onSelect: () => onOpenSettings(bot, 'memory')
                    },
                    ...(detailsSession
                      ? [
                          {
                            id: 'details',
                            label: t('session.details'),
                            onSelect: () => onInspectSession(detailsSession.sessionId)
                          } satisfies DropdownMenuItemSpec
                        ]
                      : []),
                    {
                      id: 'remove',
                      label: t('common.remove'),
                      danger: true,
                      onSelect: () => onRemoveBot(bot)
                    }
                  ]}
                />
              </div>
              {!!workers.length&&onOpenWorker&&<Disclosure className="hb-session-group" summary="Workers" trailing={workers.length}>
                {botChats.map(chat=>{
                  const children=workers.filter(s=>s.createdBySessionId===chat.sessionId)
                  if(!children.length)return null
                  const busy=children.filter(s=>s.status==='running').length
                  return <Disclosure key={chat.sessionId} className="hb-session-group" defaultOpen={busy>0}
                    summary={chat.title} trailing={busy+'/'+children.length}>
                    <WorkerGroup sessions={children} render={s=><button key={s.sessionId} type="button"
                      className="hb-sidebar__item" onClick={()=>onOpenWorker(s.sessionId)}>
                      <span className="hb-sidebar__item-title">{s.title}</span>
                      <Badge>{agentStatusLabel(s.status,t)}</Badge>
                    </button>}/>
                  </Disclosure>
                })}
              </Disclosure>}
              </Fragment>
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
