import type { AgentStatus } from '@harbor/contracts'
import type { ReactNode } from 'react'
import { agentStatusIndicator, agentStatusLabel } from '../../agent-ui/index.js'
import {
  Badge,
  DropdownMenu,
  MoreIcon,
  HostLabel,
  PinIcon,
  StatusIcon,
  useI18n,
  type DropdownMenuItemSpec
} from '../../design-system/index.js'

interface BotRowProps {
  name: string
  description?: string
  status?: AgentStatus
  pending?: number
  subtitle: ReactNode
  host?: string
  hostTitle?: string
  active: boolean
  disabled?: boolean
  onSelect: () => void
  items: DropdownMenuItemSpec[]
}

export function BotRow({
  name,
  description,
  status,
  pending = 0,
  subtitle,
  host,
  hostTitle,
  active,
  disabled,
  onSelect,
  items
}: BotRowProps) {
  const { t } = useI18n()
  const dot = status ? agentStatusIndicator(status) : { tone: 'muted' as const }
  const menuLabel = t('sidebar.more', { name })
  return (
    <div className={'hb-sidebar__row' + (active ? ' hb-sidebar__row--active' : '')}>
      <button
        type="button"
        className="hb-sidebar__item"
        aria-current={active || undefined}
        disabled={disabled}
        onClick={onSelect}
      >
        <div className="hb-sidebar__item-main">
          <StatusIcon {...dot} title={status && agentStatusLabel(status, t)}>
            <span className="hb-bot-avatar" aria-hidden="true">
              {Array.from(name.trim())[0]?.toUpperCase()}
            </span>
          </StatusIcon>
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
