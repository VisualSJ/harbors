import { Fragment, type ReactNode } from 'react'
import {
  Badge,
  SearchIcon,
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
  readonly onSearch?: (trigger: HTMLElementTagNameMap['v-button']) => void
  readonly extraFooterActions?: ReactNode
}

export function ScopeRail({
  entries,
  onSearch,
  extraFooterActions,
}: ScopeRailProps) {
  const { t } = useI18n()
  return (
    <div className="hb-scope-rail" role="navigation" aria-label={t('nav.allScopes')}>
      <div className="hb-scope-rail__top">
        <span className="hb-rail-brand" role="img" aria-label="Harbors">
          <HarborMark size={20} />
        </span>
        {onSearch && <Tooltip content={t('tools.search')} side="right">
          <v-button type="button" className="hb-rail-btn hb-rail-search"
            aria-label={t('tools.search')} aria-haspopup="dialog"
            aria-keyshortcuts="Control+k Meta+k" onClick={event => onSearch(event.currentTarget as HTMLElementTagNameMap['v-button'])}>
            <SearchIcon size={17} aria-hidden />
          </v-button>
        </Tooltip>}
      </div>
      <div className="hb-rail-scroll">
        {[...entries].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity)).map(entry => {
          if ('content' in entry) return <Fragment key={entry.id}>{entry.content}</Fragment>
          const hint = entry.count ? entry.label + ' · ' + t('sidebar.attention', { count: entry.count }) : entry.label
          return <Tooltip key={entry.id} content={hint} side="right">
            <v-button type="button" className="hb-rail-btn" aria-current={entry.active ? 'true' : undefined}
              aria-label={entry.label} title={hint} onClick={entry.select}>
              <StatusIcon {...resolveRailStatusDot(entry)}>{entry.icon}</StatusIcon>
              {!!entry.count && <Badge variant="warning">{entry.count}</Badge>}
            </v-button>
          </Tooltip>
        })}
      </div>

      <div className="hb-rail-footer">
        {extraFooterActions}
      </div>
    </div>
  )
}
