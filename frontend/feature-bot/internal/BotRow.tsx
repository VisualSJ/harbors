import type { AgentStatus } from '@harbor/contracts'
import type { ReactNode } from 'react'
import { agentStatusIndicator, agentStatusLabel } from '../../agent-ui/index.js'
import {
  Badge,
  DropdownMenu,
  MoreIcon,
  HostLabel,
  PinIcon,
  ScopeIcon,
  ScopeIconPicker,
  StatusIcon,
  useI18n,
  type DropdownMenuItemSpec,
  type ScopeIconKey
} from '../../design-system/index.js'

interface BotRowProps {
  name: string
  icon?: string | null
  description?: string
  status?: AgentStatus
  pending?: number
  subtitle: ReactNode
  host?: string
  hostTitle?: string
  active: boolean
  disabled?: boolean
  iconPickerOpen?: boolean
  onIconPickerOpenChange?: (open: boolean) => void
  onChangeIcon?: (icon: ScopeIconKey | null) => void
  onSelect: () => void
  items: DropdownMenuItemSpec[]
}

export function BotRow({
  name,
  icon,
  description,
  status,
  pending = 0,
  subtitle,
  host,
  hostTitle,
  active,
  disabled,
  iconPickerOpen,
  onIconPickerOpenChange,
  onChangeIcon,
  onSelect,
  items
}: BotRowProps) {
  const { t } = useI18n()
  const dot = status ? agentStatusIndicator(status) : { tone: 'muted' as const }
  const menuLabel = t('sidebar.more', { name })
  const changeIconLabel = t('scopeIcon.changeAria', { name })
  const avatarGlyph = <ScopeIcon kind="bot" icon={icon} seed={name} size={15} />
  const avatarNode = (
    <StatusIcon {...dot} title={status && agentStatusLabel(status, t)}>
      {onChangeIcon && !disabled ? (
        <ScopeIconPicker
          kind="bot"
          value={icon}
          seed={name}
          open={iconPickerOpen}
          onOpenChange={onIconPickerOpenChange}
          onSelect={onChangeIcon}
          tooltip={changeIconLabel}
          side="right"
          align="start"
          trigger={
            <button
              type="button"
              className="hb-bot-avatar hb-sidebar__icon-trigger"
              aria-label={changeIconLabel}
              onClick={(e) => e.stopPropagation()}
            >
              {avatarGlyph}
            </button>
          }
        />
      ) : (
        <span className="hb-bot-avatar" aria-hidden="true">
          {avatarGlyph}
        </span>
      )}
    </StatusIcon>
  )
  return (
    <div className={'hb-sidebar__row' + (active ? ' hb-sidebar__row--active' : '')}>
      <div className="hb-sidebar__avatar-slot">{avatarNode}</div>
      <button
        type="button"
        className="hb-sidebar__item hb-sidebar__item--with-avatar"
        aria-current={active || undefined}
        disabled={disabled}
        onClick={onSelect}
      >
        <div className="hb-sidebar__item-main">
          <div className="hb-sidebar__item-text" title={description}>
            <span className="hb-sidebar__item-title-row">
              <span className="hb-sidebar__item-title">
                {items.some((i) => i.id === 'unpin') && <PinIcon size={11} aria-hidden />} {name}
              </span>
              {pending > 0 && <Badge variant="warning" title={t('sidebar.attention', { count: pending })}>{pending}</Badge>}
            </span>
            <span className="hb-sidebar__item-sub">{subtitle}</span>
          </div>
          {host && (
            <HostLabel name={host} title={hostTitle ?? host} />
          )}
        </div>
      </button>
      {items.length > 0 && (
        <DropdownMenu
          align="end"
          items={items}
          trigger={
            <button
              type="button"
              className="hb-sidebar__remove-btn hb-sidebar__details"
              aria-label={menuLabel}
              title={menuLabel}
            >
              <MoreIcon size={15} aria-hidden />
            </button>
          }
        />
      )}
    </div>
  )
}
