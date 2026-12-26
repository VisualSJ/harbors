import type { AgentStatus } from '@harbor/contracts'
import type { ReactNode } from 'react'
import { agentStatusIndicator, agentStatusLabel, formatAgentShortLabel } from '../../agent-ui/index.js'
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
  type HostTone,
  type ScopeIconKey
} from '../../design-system/index.js'

export interface BotRowProps {
  name: string
  icon?: string | null
  description?: string
  agentKind?: string | null
  status?: AgentStatus
  pending?: number
  subtitle?: ReactNode
  host?: string
  hostTitle?: string
  hostTone?: HostTone
  hostOffline?: boolean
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
  agentKind,
  status,
  pending = 0,
  subtitle,
  host,
  hostTitle,
  hostTone,
  hostOffline,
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
  const trimmedHost = host?.trim() || undefined
  const engineLabel = formatAgentShortLabel(agentKind)
  const trimmedPurpose = description?.trim() || undefined
  const hasStructuredMeta = Boolean(trimmedHost || engineLabel || trimmedPurpose)
  const rowTooltip = [name, trimmedHost, engineLabel, trimmedPurpose].filter(Boolean).join(' · ')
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
            <v-button
              type="button"
              className="hb-bot-avatar hb-sidebar__icon-trigger"
              aria-label={changeIconLabel}
              onClick={(e) => e.stopPropagation()}
            >
              {avatarGlyph}
            </v-button>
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
    <div className={'hb-sidebar__row hb-bot-row' + (active ? ' hb-sidebar__row--active' : '')}>
      <div className="hb-sidebar__avatar-slot">{avatarNode}</div>
      <v-button
        type="button"
        className="hb-sidebar__item hb-sidebar__item--with-avatar"
        aria-current={active ? 'true' : undefined}
        disabled={disabled}
        title={rowTooltip}
        onClick={onSelect}
      >
        <div className="hb-sidebar__item-main">
          <div className="hb-sidebar__item-text">
            <span className="hb-sidebar__item-title-row hb-bot-row__title-row">
              <span className="hb-sidebar__item-title">
                {items.some((i) => i.id === 'unpin') && <PinIcon size={11} aria-hidden />} {name}
              </span>
              {pending > 0 && (
                <Badge variant="warning" title={t('sidebar.attention', { count: pending })}>
                  {pending}
                </Badge>
              )}
            </span>
            {hasStructuredMeta ? (
              <span className="hb-bot-row__meta">
                {trimmedHost ? (
                  <HostLabel
                    name={trimmedHost}
                    title={hostTitle ?? trimmedHost}
                    tone={hostTone}
                    offline={hostOffline}
                  />
                ) : null}
                {engineLabel ? <span className="hb-bot-row__chip">{engineLabel}</span> : null}
                {!trimmedHost && trimmedPurpose ? (
                  <span className="hb-bot-row__purpose">{trimmedPurpose}</span>
                ) : null}
              </span>
            ) : subtitle ? (
              <span className="hb-sidebar__item-sub">{subtitle}</span>
            ) : null}
          </div>
        </div>
      </v-button>
      {items.length > 0 && (
        <DropdownMenu
          align="end"
          items={items}
          trigger={
            <v-button
              type="button"
              className="hb-sidebar__remove-btn hb-sidebar__details"
              aria-label={menuLabel}
              title={menuLabel}
            >
              <MoreIcon size={15} aria-hidden />
            </v-button>
          }
        />
      )}
    </div>
  )
}
