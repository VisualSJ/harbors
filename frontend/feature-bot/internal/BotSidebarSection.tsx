import { useState, type ReactElement } from 'react'
import type { BotRecord, SessionRecord } from '@harbor/contracts'
import {
  BotIcon,
  Tooltip,
  PlusIcon,
  ChatIcon,
  Button,
  EmptyState,
  ScopeIcon,
  SettingsIcon,
  TrashIcon,
  useI18n,
  type DropdownMenuItemSpec,
  type ScopeIconKey
} from '../../design-system/index.js'
import { sessionAttentionCount } from '../../agent-ui/index.js'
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
  readonly onAddBot: () => void
  readonly onSelectBot: (botId: string) => void
  readonly onOpenSettings: (bot: BotRecord) => void
  readonly onChangeIcon?: (bot: BotRecord, icon: ScopeIconKey | null) => void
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
  onAddBot,
  onSelectBot,
  onOpenSettings,
  onChangeIcon,
  onNewChat,
  sortRows,
  pinItem,
  onRemoveBot
}: BotSidebarSectionProps) {
  const { t } = useI18n()
  const [iconPickerBotId, setIconPickerBotId] = useState<string | null>(null)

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
              const pending = botChats.reduce((n, s) => n + sessionAttentionCount(s), 0)
              const botSubtitle =
                managedCount > 0
                  ? t('sidebar.botManagedCount', {
                      chats: botChats.length,
                      count: managedCount
                    })
                  : t('sidebar.botSubtitleIdle', { chats: botChats.length })

              const items: DropdownMenuItemSpec[] = [
                {
                  id: 'new',
                  label: t('bot.newChat'),
                  icon: <ChatIcon size={14} aria-hidden />,
                  disabled: !supportsStructured,
                  onSelect: () => onNewChat(bot.botId)
                }
              ]
              if (onChangeIcon) {
                items.push({
                  id: 'change-icon',
                  label: t('scopeIcon.changeMenu'),
                  icon: <ScopeIcon kind="bot" icon={bot.icon} seed={bot.name} size={14} />,
                  onSelect: () => setIconPickerBotId(bot.botId)
                })
              }
              items.push(
                {
                  id: 'settings',
                  label: t('bot.settings'),
                  icon: <SettingsIcon size={14} aria-hidden />,
                  onSelect: () => onOpenSettings(bot)
                },
                pinItem(bot.botId),
                {
                  id: 'remove',
                  label: t('common.remove'),
                  icon: <TrashIcon size={14} aria-hidden />,
                  danger: true,
                  onSelect: () => onRemoveBot(bot)
                }
              )
              return (
                <BotRow
                  key={bot.botId}
                  name={bot.name}
                  icon={bot.icon}
                  description={bot.purpose}
                  status={status}
                  active={selectedId === bot.botId}
                  disabled={!supportsStructured}
                  iconPickerOpen={iconPickerBotId === bot.botId}
                  onIconPickerOpenChange={(open) => setIconPickerBotId(open ? bot.botId : null)}
                  onChangeIcon={onChangeIcon ? (nextIcon) => onChangeIcon(bot, nextIcon) : undefined}
                  onSelect={() => onSelectBot(bot.botId)}
                  host={hostLabel?.(bot.botId)}
                  hostTitle={hostLabel?.(bot.botId)}
                  items={items}
                  pending={pending}
                  subtitle={botSubtitle}
                />
              )
            })
          )
        )}
      </div>
    </div>
  )
}
