import type { ResourceBranch } from '../../plugin-api/index.js'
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
  type HostBadgeMeta,
  type ScopeIconKey
} from '../../design-system/index.js'
import { sessionAttentionCount } from '../../agent-ui/index.js'
import { botConversationStatus } from './status.js'
import { BotRow } from './BotRow.js'

export interface BotSidebarSectionProps {
  readonly branch?: ResourceBranch
  readonly canMutate?: (id: string) => boolean
  readonly sortRows: (rows: ReactElement[]) => ReactElement[]
  readonly pinItem: (id: string) => DropdownMenuItemSpec
  readonly hostLabel?: (id: string) => string
  readonly hostBadge?: (id: string) => HostBadgeMeta | undefined
  readonly bots: readonly BotRecord[]
  readonly selectedId: string | null
  readonly managedCountByBot?: ReadonlyMap<string, number>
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
  branch,
  canMutate,
  hostLabel,
  hostBadge,
  bots,
  selectedId,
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
      {!branch && <div className="hb-sidebar__header">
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
      </div>}
      <div className="hb-sidebar__list">
        {bots.length === 0 ? (
          <EmptyState compact title={t('sidebar.noBotsTitle')} description={t('sidebar.noBotsDesc')} />
        ) : (
          sortRows(
            bots.map((bot) => {
              const botChats = conversations(bot.botId)
              const stat = branch?.status(bot.botId)
              const writable = canMutate?.(bot.botId) ?? true
              const canCreate = writable && supportsStructured
              const status = stat?.pending ? 'waiting_approval' : stat?.running ? 'running' :
                stat?.error ? 'error' : botConversationStatus(botChats)
              const pending = stat?.count ?? botChats.reduce((n, s) => n + sessionAttentionCount(s), 0)
              const badge = hostBadge?.(bot.botId)
              const resolvedHost = badge?.name ?? hostLabel?.(bot.botId)

              const items: DropdownMenuItemSpec[] = [
                {
                  id: 'new',
                  label: t('bot.newChat'),
                  icon: <ChatIcon size={14} aria-hidden />,
                  disabled: !canCreate,
                  onSelect: () => onNewChat(bot.botId)
                }
              ]
              if (onChangeIcon && writable) {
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
                  disabled: !writable,
                  onSelect: () => onRemoveBot(bot)
                }
              )
              const row = (
                <BotRow
                  key={bot.botId}
                  name={bot.name}
                  icon={bot.icon}
                  description={bot.purpose}
                  agentKind={bot.agentKind}
                  status={status}
                  active={selectedId === bot.botId}
                  iconPickerOpen={iconPickerBotId === bot.botId}
                  onIconPickerOpenChange={(open) => setIconPickerBotId(open ? bot.botId : null)}
                  onChangeIcon={writable && onChangeIcon ? (nextIcon) => onChangeIcon(bot, nextIcon) : undefined}
                  onSelect={() => onSelectBot(bot.botId)}
                  host={resolvedHost}
                  hostTitle={resolvedHost}
                  hostTone={badge?.tone}
                  hostOffline={badge?.offline}
                  items={items}
                  pending={pending}
                />
              )
              return branch?.wrap(bot.botId, bot.name, row,
                <Button variant="ghost" size="sm" disabled={!canCreate}
                  title={t('bot.newChat')} aria-label={t('bot.newChat') + ' · ' + bot.name}
                  onClick={() => onNewChat(bot.botId)}><PlusIcon size={15} /></Button>
              ) ?? row
            })
          )
        )}
      </div>
    </div>
  )
}
