import { resourceHost } from '@harbor/contracts'
import type { ReactElement } from 'react'
import type { BotRecord, SessionRecord } from '@harbor/contracts'
import {
  Badge,
  BotIcon,
  Tooltip,
  PlusIcon,
  ChatIcon,
  Button,
  EmptyState,
  SettingsIcon,
  TrashIcon,
  useI18n,
  type DropdownMenuItemSpec
} from '../../design-system/index.js'
import { botConversationStatus } from './status.js'
import { BotRow } from './BotRow.js'

export interface BotSidebarSectionProps {
  readonly sortRows: (rows: ReactElement[]) => ReactElement[]
  readonly pinItem: (id: string) => DropdownMenuItemSpec
  readonly hostLabel?: (id: string) => string
  readonly bots: readonly BotRecord[]
  readonly selectedId: string | null
  readonly managedCountByBot: ReadonlyMap<string, number>
  readonly canCreateBot: boolean
  readonly supportsStructured: boolean
  readonly conversations: (botId: string) => readonly SessionRecord[]
  readonly onManageNodes: () => void
  readonly onAddBot: () => void
  readonly onSelectBot: (botId: string) => void
  readonly onOpenSettings: (bot: BotRecord) => void
  readonly onNewChat: (id: string) => void
  readonly onRemoveBot: (bot: BotRecord) => void
}

export function BotSidebarSection({
  hostLabel,
  bots,
  selectedId,
  managedCountByBot,
  canCreateBot,
  supportsStructured,
  conversations,
  onManageNodes,
  onAddBot,
  onSelectBot,
  onOpenSettings,
  onNewChat,
  sortRows,
  pinItem,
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
          <Button
            aria-label={t('sidebar.addBot')}
            size="sm"
            variant="ghost"
            disabled={!canCreateBot}
            onClick={onAddBot}
          >
            <PlusIcon size={16} aria-hidden />
          </Button>
        </Tooltip>
      </div>
      <div className="hb-sidebar__list">
        {bots.length === 0 ? (
          <EmptyState compact title={t('sidebar.noBotsTitle')} description={t('sidebar.noBotsDesc')} />
        ) : (
          sortRows(
            bots.map((bot) => {
              const botChats = conversations(bot.botId)
              const status = botConversationStatus(botChats)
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

              const remote = !!resourceHost(bot.botId)
              const items: DropdownMenuItemSpec[] = [
                {
                  id: 'new',
                  label: t('bot.newChat'),
                  icon: <ChatIcon size={14} aria-hidden />,
                  disabled: !supportsStructured,
                  onSelect: () => onNewChat(bot.botId)
                },
                {
                  id: 'settings',
                  label: t(remote ? 'nodes.manage' : 'bot.settings'),
                  icon: <SettingsIcon size={14} aria-hidden />,
                  onSelect: remote ? onManageNodes : () => onOpenSettings(bot)
                },
                pinItem(bot.botId)
              ]
              if (!remote)
                items.push({
                  id: 'remove',
                  label: t('common.remove'),
                  icon: <TrashIcon size={14} aria-hidden />,
                  danger: true,
                  onSelect: () => onRemoveBot(bot)
                })
              return (
                <BotRow
                  key={bot.botId}
                  name={bot.name}
                  description={bot.purpose}
                  status={status}
                  active={selectedId === bot.botId}
                  disabled={!supportsStructured}
                  onSelect={() => onSelectBot(bot.botId)}
                  host={hostLabel?.(bot.botId)}
                  hostTitle={resourceHost(bot.botId).slice(0, 12) || undefined}
                  items={items}
                  subtitle={
                    pending > 0 ? (
                      <Badge variant="warning">{t('history.pendingCount', { count: pending })}</Badge>
                    ) : (
                      botSubtitle
                    )
                  }
                />
              )
            })
          )
        )}
      </div>
    </div>
  )
}
