import type { BotRecord, WorkspaceInfo } from '@harbor/contracts'
import type { ReactNode } from 'react'
import {
  ChevronRightIcon,
  ScopeIcon,
  SearchIcon,
  SettingsIcon,
  SidebarIcon,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import { HarborMark } from './shell-status.js'

export interface ScopeRailItemStatus {
  readonly pending?: boolean
  readonly running?: boolean
}

export interface ScopeRailProps {
  readonly bots: readonly BotRecord[]
  readonly showBots: boolean
  readonly workspaces: readonly WorkspaceInfo[]
  readonly activePageActive: boolean
  readonly activeBotId: string | null
  readonly activeWorkspaceId: string | null
  readonly hostLabel?: (id: string) => string
  readonly getBotStatus: (botId: string) => ScopeRailItemStatus
  readonly getWorkspaceStatus: (workspaceId: string) => ScopeRailItemStatus
  readonly pluginEntries?: ReactNode
  readonly quotaAction?: ReactNode
  readonly statusAction?: ReactNode
  readonly extraFooterActions?: ReactNode
  readonly onExpandSidebar: () => void
  readonly onSearch: () => void
  readonly onSelectBot: (botId: string, alreadySelected: boolean) => void
  readonly onSelectWorkspace: (workspaceId: string, alreadySelected: boolean) => void
  readonly onOpenSettings: () => void
}

export function ScopeRail({
  bots,
  showBots,
  workspaces,
  activePageActive,
  activeBotId,
  activeWorkspaceId,
  hostLabel,
  getBotStatus,
  getWorkspaceStatus,
  pluginEntries,
  quotaAction,
  statusAction,
  extraFooterActions,
  onExpandSidebar,
  onSearch,
  onSelectBot,
  onSelectWorkspace,
  onOpenSettings
}: ScopeRailProps) {
  const { t } = useI18n()
  const hasBots = showBots && bots.length > 0
  const hasProjects = workspaces.length > 0

  return (
    <div className="hb-scope-rail" role="navigation" aria-label={t('nav.allScopes')}>
      <div className="hb-scope-rail__top">
        <Tooltip content={`Harbors · ${t('layout.expand')}`} side="right">
          <button
            type="button"
            className="hb-rail-btn hb-rail-brand-btn"
            aria-label={`Harbors · ${t('layout.expand')}`}
            onClick={onExpandSidebar}
          >
            <span className="hb-rail-brand-btn__logo" aria-hidden>
              <HarborMark size={20} />
            </span>
            <span className="hb-rail-brand-btn__expand" aria-hidden>
              <SidebarIcon size={17} strokeWidth={1.75} />
            </span>
            <span className="hb-rail-brand-btn__touch-hint" aria-hidden>
              <ChevronRightIcon size={9} strokeWidth={2.5} />
            </span>
          </button>
        </Tooltip>
        <Tooltip content={t('tools.search')} side="right">
          <button
            type="button"
            className="hb-rail-btn"
            aria-label={t('tools.search')}
            onClick={onSearch}
          >
            <SearchIcon size={17} strokeWidth={1.75} aria-hidden />
          </button>
        </Tooltip>
        {pluginEntries}
      </div>

      <div className="hb-rail-scroll">
        {hasBots && (
          <div className="hb-rail-group">
            <span className="hb-rail-heading">{t('sidebar.bots')}</span>
            {bots.map((bot) => {
              const isSelected = !activePageActive && activeBotId === bot.botId
              const stat = getBotStatus(bot.botId)
              const host = hostLabel?.(bot.botId)
              const tooltip = host ? `${bot.name} · ${host}` : bot.name
              return (
                <Tooltip key={bot.botId} content={tooltip} side="right">
                  <button
                    type="button"
                    className="hb-rail-btn"
                    aria-current={isSelected ? 'true' : undefined}
                    aria-label={bot.name}
                    onClick={() => onSelectBot(bot.botId, isSelected)}
                  >
                    <span className="hb-rail-btn__icon">
                      <ScopeIcon kind="bot" icon={bot.icon} seed={bot.name || bot.botId} size={17} />
                      {stat.pending ? (
                        <span className="hb-rail-btn__dot" data-tone="warning" aria-hidden />
                      ) : stat.running ? (
                        <span className="hb-rail-btn__dot" data-tone="running" aria-hidden />
                      ) : null}
                    </span>
                  </button>
                </Tooltip>
              )
            })}
          </div>
        )}

        {hasBots && hasProjects && <div className="hb-rail-divider" />}

        {hasProjects && (
          <div className="hb-rail-group">
            <span className="hb-rail-heading">{t('sidebar.projects')}</span>
            {workspaces.map((ws) => {
              const isSelected = !activePageActive && !activeBotId && activeWorkspaceId === ws.workspaceId
              const stat = getWorkspaceStatus(ws.workspaceId)
              const host = hostLabel?.(ws.workspaceId)
              const tooltip = host ? `${ws.name} · ${host}` : ws.name
              return (
                <Tooltip key={ws.workspaceId} content={tooltip} side="right">
                  <button
                    type="button"
                    className="hb-rail-btn"
                    aria-current={isSelected ? 'true' : undefined}
                    aria-label={ws.name}
                    onClick={() => onSelectWorkspace(ws.workspaceId, isSelected)}
                  >
                    <span className="hb-rail-btn__icon">
                      <ScopeIcon kind="project" icon={ws.icon} seed={ws.name || ws.workspaceId} size={17} />
                      {stat.pending ? (
                        <span className="hb-rail-btn__dot" data-tone="warning" aria-hidden />
                      ) : stat.running ? (
                        <span className="hb-rail-btn__dot" data-tone="running" aria-hidden />
                      ) : null}
                    </span>
                  </button>
                </Tooltip>
              )
            })}
          </div>
        )}
      </div>

      <div className="hb-rail-footer">
        {quotaAction}
        {statusAction}
        {extraFooterActions}
        <Tooltip content={t('settings.title')} side="right">
          <button
            type="button"
            className="hb-rail-btn"
            aria-label={t('settings.title')}
            onClick={onOpenSettings}
          >
            <SettingsIcon size={17} strokeWidth={1.75} aria-hidden />
          </button>
        </Tooltip>
      </div>
    </div>
  )
}
