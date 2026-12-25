import { Fragment, type ReactNode } from 'react'
import {
  ChevronRightIcon,
  Badge,
  SearchIcon,
  SettingsIcon,
  SidebarIcon,
  StatusIcon,
  Tooltip,
  useI18n,
  type StatusDotTone
} from '../../design-system/index.js'
import { HarborMark } from './shell-status.js'

export interface ScopeRailItemStatus {
  readonly pending?: boolean
  readonly running?: boolean
  readonly error?: boolean
}

function resolveRailStatusDot(
  stat: ScopeRailItemStatus
): { readonly tone?: StatusDotTone; readonly pulse?: boolean } {
  if (stat.pending) return { tone: 'warning', pulse: true }
  if (stat.running) return { tone: 'running', pulse: true }
  if (stat.error) return { tone: 'error', pulse: false }
  return {}
}

export type RailEntry = { id: string; order?: number } & (
  | { content: ReactNode }
  | StandardEntry
)

interface StandardEntry extends ScopeRailItemStatus {
  readonly label: string
  readonly icon: ReactNode
  readonly count?: number
  readonly active?: boolean
  readonly select: () => void
}

export interface ScopeRailProps {
  readonly entries: readonly RailEntry[]
  readonly extraFooterActions?: ReactNode
  readonly onExpandSidebar: () => void
  readonly onSearch: () => void
  readonly onOpenSettings: () => void
}

export function ScopeRail({
  entries,
  extraFooterActions,
  onExpandSidebar,
  onSearch,
  onOpenSettings
}: ScopeRailProps) {
  const { t } = useI18n()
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
      </div>
      <div className="hb-rail-scroll">
        {[...entries].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity)).map(entry => {
          if ('content' in entry) return <Fragment key={entry.id}>{entry.content}</Fragment>
          const hint = entry.count ? entry.label + ' · ' + t('sidebar.attention', { count: entry.count }) : entry.label
          return <Tooltip key={entry.id} content={hint} side="right">
            <button type="button" className="hb-rail-btn" aria-current={entry.active || undefined}
              aria-label={entry.label} title={hint} onClick={entry.select}>
              <StatusIcon {...resolveRailStatusDot(entry)}>{entry.icon}</StatusIcon>
              {!!entry.count && <Badge variant="warning">{entry.count}</Badge>}
            </button>
          </Tooltip>
        })}
      </div>

      <div className="hb-rail-footer">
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
