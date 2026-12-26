import type { ShellBotEmptyStateContext } from '../../plugin-api/index.js'
import { Banner, BotIcon, EmptyState, useI18n } from '../../design-system/index.js'
import { BotHome } from './BotHome.js'

export type BotEmptyStateProps = ShellBotEmptyStateContext

export function BotEmptyState(props: BotEmptyStateProps) {
  const { bot, hostLabel, leading, hideTitle, hostOffline } = props
  const { t } = useI18n()
  const title = bot ? t('bot.home') : t('sidebar.bots')
  const showHeaderContent = !hideTitle || Boolean(hostLabel)

  const heading = (<>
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
    </>)
  return bot ? <BotHome key={bot.botId} {...props} bot={bot} heading={heading} /> : (
    <>{heading}
        <div className="hb-welcome">
          <EmptyState icon={<BotIcon size={32} aria-hidden />} title={title} description={t('bot.emptyDesc')} />
        </div>
    </>
  )
}
