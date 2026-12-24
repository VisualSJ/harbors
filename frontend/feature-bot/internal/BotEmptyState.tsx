import type { ReactNode } from 'react'
import type { BotRecord } from '@harbor/contracts'
import {
  Banner,
  BotIcon,
  Button,
  EmptyState,
  PlusIcon,
  ScopeIcon,
  useI18n
} from '../../design-system/index.js'

export interface BotEmptyStateProps {
  readonly bot?: BotRecord
  readonly hostLabel?: string
  readonly leading?: ReactNode
  readonly hideTitle?: boolean
  readonly hasSessions?: boolean
  readonly hostOffline?: boolean
  readonly canCreate?: boolean
  readonly onNewChat: () => void
}

export function BotEmptyState({
  bot,
  hostLabel,
  leading,
  hideTitle = false,
  hasSessions = false,
  hostOffline = false,
  canCreate = false,
  onNewChat
}: BotEmptyStateProps) {
  const { t } = useI18n()
  const title = bot?.name ?? t('sidebar.bots')
  const description = hasSessions
    ? t('session.reopenHint')
    : bot?.purpose?.trim() || t('bot.emptyDesc')
  const showHeaderContent = !hideTitle || Boolean(hostLabel)

  return (
    <>
      <div className="hb-dock-bar" data-focused="true">
        {leading && (
          <>
            <div className="hb-dock-bar__leading">{leading}</div>
            {showHeaderContent ? <span className="hb-dock-bar__divider" aria-hidden="true" /> : null}
          </>
        )}
        {showHeaderContent ? (
          <div className="hb-dock-header" title={hostLabel ? `${title} · ${hostLabel}` : title}>
            {!hideTitle ? <span className="hb-dock-header__title">{title}</span> : null}
            {hostLabel ? <span className="hb-dock-header__meta">{hostLabel}</span> : null}
          </div>
        ) : null}
      </div>
      {hostOffline ? (
        <Banner layout="strip" variant="info">
          {t('nodes.hostOfflineReadonly')}
        </Banner>
      ) : null}
      <div className="hb-welcome">
        <EmptyState
          icon={
            bot ? (
              <ScopeIcon kind="bot" icon={bot.icon} seed={bot.name || bot.botId} size={32} />
            ) : (
              <BotIcon size={32} aria-hidden />
            )
          }
          title={t(hasSessions ? 'session.tabsClosed' : 'projectEmpty.noSessionTitle')}
          description={description}
          actions={
            <div className="hb-welcome__actions">
              <Button size="sm" variant="primary" disabled={!canCreate} onClick={onNewChat}>
                <PlusIcon size={16} aria-hidden /> {t('bot.newChat')}
              </Button>
            </div>
          }
        />
      </div>
    </>
  )
}
