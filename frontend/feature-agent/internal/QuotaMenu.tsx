import type { AgentQuotaSnapshot, AgentQuotaStatus, AgentQuotaWindow } from '@harbor/contracts'
import { useMemo } from 'react'
import {
  Badge,
  RefreshIcon,
  t as translate,
  type HarborLocale,
  type StatusDotTone,
  type TranslatorFn
} from '../../design-system/index.js'
import type { HostQuotaState } from '../../state-agents/index.js'
import './quota-menu.css'

export const QUOTA_RING_RADIUS = 15
export const QUOTA_RING_CIRCUMFERENCE = Number((2 * Math.PI * QUOTA_RING_RADIUS).toFixed(2))

export function computeQuotaRingMetrics(remainingPercent: number | undefined): {
  readonly clampedPercent: number
  readonly circumference: number
  readonly dashOffset: number
} {
  const raw =
    remainingPercent !== undefined && Number.isFinite(remainingPercent) ? remainingPercent : 0
  const clampedPercent = Math.min(100, Math.max(0, raw))
  const dashOffset = Number(
    (QUOTA_RING_CIRCUMFERENCE * (1 - clampedPercent / 100)).toFixed(2)
  )
  return {
    clampedPercent,
    circumference: QUOTA_RING_CIRCUMFERENCE,
    dashOffset
  }
}

export function computeQuotaAlertTone(
  quotasByHost: Readonly<Record<string, HostQuotaState>>,
  preferredHost?: string
): Extract<StatusDotTone, 'warning' | 'error'> | null {
  const hostKeys = preferredHost !== undefined ? [preferredHost] : Object.keys(quotasByHost)
  let tone: Extract<StatusDotTone, 'warning' | 'error'> | null = null
  for (const key of hostKeys) {
    const entry = quotasByHost[key]
    if (!entry) continue
    for (const snapshot of entry.items) {
      if (snapshot.status !== 'available') continue
      for (const win of snapshot.windows) {
        if (win.state === 'exhausted') return 'error'
        if (win.state === 'warning') tone = 'warning'
      }
    }
  }
  return tone
}

export function formatQuotaPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export function formatRelativeDuration(diffMs: number, locale: HarborLocale): string {
  const totalMins = Math.max(1, Math.round(diffMs / 60_000))
  const days = Math.floor(totalMins / 1440)
  const hours = Math.floor((totalMins % 1440) / 60)
  const mins = totalMins % 60
  if (days > 0) {
    return hours > 0
      ? translate('quota.durationDaysHours', { days, hours }, locale)
      : translate('quota.durationDays', { days }, locale)
  }
  if (hours > 0) {
    return mins > 0
      ? translate('quota.durationHoursMins', { hours, mins }, locale)
      : translate('quota.durationHours', { hours }, locale)
  }
  return translate('quota.durationMins', { mins }, locale)
}

function formatResetLabel(
  resetsAtMs: number | undefined,
  nowMs: number,
  locale: HarborLocale,
  t: TranslatorFn
): string | null {
  if (resetsAtMs === undefined || !Number.isFinite(resetsAtMs)) return null
  const diff = resetsAtMs - nowMs
  if (diff <= 60_000) return t('quota.resetsSoon')
  return t('quota.resetsIn', { time: formatRelativeDuration(diff, locale) })
}

function formatUpdatedLabel(
  updatedAtMs: number,
  nowMs: number,
  locale: HarborLocale,
  t: TranslatorFn
): string {
  const diff = Math.max(0, nowMs - updatedAtMs)
  if (diff < 60_000) return t('quota.updatedJustNow')
  return t('quota.updatedAgo', { time: formatRelativeDuration(diff, locale) })
}

function statusFallbackText(status: AgentQuotaStatus, t: TranslatorFn): string {
  switch (status) {
    case 'awaiting_turn':
      return t('quota.awaitingTurn')
    case 'unauthenticated':
      return t('quota.unauthenticated')
    case 'not_applicable':
      return t('quota.notApplicable')
    case 'unsupported':
      return t('quota.unsupported')
    case 'unavailable':
    default:
      return t('quota.unavailable')
  }
}

export function groupQuotaWindows(
  windows: readonly AgentQuotaWindow[]
): readonly { readonly group?: string; readonly windows: readonly AgentQuotaWindow[] }[] {
  const groups: Array<{ readonly group?: string; readonly windows: AgentQuotaWindow[] }> = []
  const byName = new Map<string, { readonly group?: string; readonly windows: AgentQuotaWindow[] }>()
  for (const win of windows) {
    const key = win.group ?? ''
    let bucket = byName.get(key)
    if (!bucket) {
      bucket = { ...(win.group ? { group: win.group } : {}), windows: [] }
      byName.set(key, bucket)
      groups.push(bucket)
    }
    bucket.windows.push(win)
  }
  return groups
}

function QuotaRingGauge({
  win,
  nowMs,
  locale,
  t
}: {
  readonly win: AgentQuotaWindow
  readonly nowMs: number
  readonly locale: HarborLocale
  readonly t: TranslatorFn
}) {
  const hasPercent = win.remainingPercent !== undefined && Number.isFinite(win.remainingPercent)
  const stateLabel =
    win.state === 'exhausted'
      ? t('quota.statusExhausted')
      : win.state === 'warning'
        ? t('quota.statusWarning')
        : t('quota.statusOk')
  const syntheticPercent =
    win.state === 'exhausted' ? 0 : win.state === 'warning' ? 25 : 100
  const metrics = computeQuotaRingMetrics(hasPercent ? win.remainingPercent : syntheticPercent)
  const centerText = hasPercent
    ? `${formatQuotaPercent(metrics.clampedPercent)}%`
    : win.state === 'exhausted'
      ? '✕'
      : win.state === 'warning'
        ? '!'
        : '✓'
  const valueDescription = hasPercent
    ? t('quota.remaining', { percent: formatQuotaPercent(metrics.clampedPercent) })
    : stateLabel
  const resetLabel = formatResetLabel(win.resetsAtMs, nowMs, locale, t)
  const exactReset =
    win.resetsAtMs !== undefined && Number.isFinite(win.resetsAtMs)
      ? new Date(win.resetsAtMs).toLocaleString()
      : undefined
  const ariaParts = [win.label, valueDescription, resetLabel, win.detail].filter(Boolean)
  const titleParts = [win.label, valueDescription, resetLabel, win.detail, exactReset].filter(
    Boolean
  )

  return (
    <div
      className="hb-quota__ring hb-quota__window"
      data-state={win.state}
      data-has-percent={hasPercent ? 'true' : 'false'}
      role="img"
      aria-label={ariaParts.join(' · ')}
      title={titleParts.join(' · ')}
    >
      <div className="hb-quota__ring-box">
        <svg className="hb-quota__ring-svg" viewBox="0 0 36 36" aria-hidden="true">
          <circle
            className="hb-quota__ring-track"
            cx="18"
            cy="18"
            r={QUOTA_RING_RADIUS}
          />
          <circle
            className="hb-quota__ring-fill"
            data-state={win.state}
            cx="18"
            cy="18"
            r={QUOTA_RING_RADIUS}
            strokeDasharray={metrics.circumference}
            strokeDashoffset={metrics.dashOffset}
          />
        </svg>
        <span className="hb-quota__ring-value hb-tabular" data-state={win.state}>
          {centerText}
        </span>
      </div>
      <span className="hb-quota__ring-label" title={win.label}>
        {win.label}
      </span>
    </div>
  )
}

function WindowResetSummaryLine({
  windows,
  nowMs,
  locale,
  t
}: {
  readonly windows: readonly AgentQuotaWindow[]
  readonly nowMs: number
  readonly locale: HarborLocale
  readonly t: TranslatorFn
}) {
  const entries = windows
    .map((win) => {
      const resetLabel = formatResetLabel(win.resetsAtMs, nowMs, locale, t)
      const exactReset =
        win.resetsAtMs !== undefined && Number.isFinite(win.resetsAtMs)
          ? new Date(win.resetsAtMs).toLocaleString()
          : undefined
      const body = [resetLabel, win.detail].filter(Boolean).join(' · ')
      if (!body) return null
      const text = windows.length > 1 ? `${win.label}: ${body}` : `${win.label}: ${body}`
      return { id: win.id, text, exactReset }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)

  if (entries.length === 0) return null

  return (
    <div className="hb-quota__meta-line hb-tabular">
      {entries.map((entry, idx) => (
        <span key={entry.id} className="hb-quota__reset" title={entry.exactReset ?? entry.text}>
          {idx > 0 ? ' · ' : ''}
          {entry.text}
        </span>
      ))}
    </div>
  )
}

export function QuotaCard({
  snapshot,
  nowMs,
  refreshing,
  disabled,
  locale,
  t,
  onRefresh
}: {
  readonly snapshot: AgentQuotaSnapshot
  readonly nowMs: number
  readonly refreshing: boolean
  readonly disabled: boolean
  readonly locale: HarborLocale
  readonly t: TranslatorFn
  readonly onRefresh: () => void
}) {
  const grouped = useMemo(() => groupQuotaWindows(snapshot.windows), [snapshot.windows])
  const hasWindows = snapshot.windows.length > 0
  const hasCredits = Boolean(snapshot.credits && snapshot.credits.length > 0)
  const hasContent = hasWindows || hasCredits
  const isSingleUngrouped = hasWindows && grouped.length === 1 && !grouped[0]!.group
  const displayName = snapshot.displayName ?? snapshot.agentKind

  const creditSegments = (snapshot.credits ?? []).map((credit) => {
    const val = credit.unlimited ? t('quota.unlimited') : (credit.balanceText ?? '—')
    return `${credit.label} ${val}`
  })
  const updatedSegments =
    snapshot.status === 'available'
      ? [
          formatUpdatedLabel(snapshot.updatedAtMs, nowMs, locale, t),
          ...(snapshot.source === 'passive' ? [t('quota.sourcePassive')] : [])
        ]
      : []

  const refreshBtn = snapshot.supportsActiveRefresh ? (
    <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-quota__icon-btn hb-quota__icon-btn--inline"
      size="sm"
      disabled={disabled || refreshing}
      aria-label={`${t('quota.refresh')} ${displayName}`}
      title={t('quota.refresh')}
      onClick={onRefresh}
    >
      <RefreshIcon
        size={12}
        className={refreshing ? 'hb-quota__spin' : undefined}
        aria-hidden
      />
    </v-button>
  ) : null

  const titleBadges = (
    <>
      <strong className="hb-quota__name" title={displayName}>
        {t('quota.title')}
      </strong>
      {snapshot.planLabel ? <Badge variant="neutral">{snapshot.planLabel}</Badge> : null}
      {snapshot.stale ? <Badge variant="warning">{t('quota.stale')}</Badge> : null}
    </>
  )

  // Case C: No quota windows & no credits (awaiting_turn / unauthenticated / unsupported)
  if (!hasContent) {
    return (
      <section
        className="hb-quota__card hb-quota__card--empty"
        data-agent-kind={snapshot.agentKind}
      >
        <header className="hb-quota__card-head">
          <div className="hb-quota__card-title">{titleBadges}</div>
          {refreshBtn}
        </header>
        <p className="hb-quota__empty-card" title={snapshot.reason}>
          {statusFallbackText(snapshot.status, t)}
        </p>
      </section>
    )
  }

  // Case A: Single ungrouped Agent (e.g. Codex / Claude 5h + 7d) -> 1 compact horizontal row
  if (isSingleUngrouped) {
    const singleGroup = grouped[0]!
    const microMeta = [...creditSegments, ...updatedSegments].join(' · ')
    return (
      <section
        className="hb-quota__card hb-quota__card--single"
        data-agent-kind={snapshot.agentKind}
      >
        <div className="hb-quota__row">
          <div className="hb-quota__info">
            <div className="hb-quota__card-title">
              {titleBadges}
              {refreshBtn}
            </div>
            <WindowResetSummaryLine
              windows={singleGroup.windows}
              nowMs={nowMs}
              locale={locale}
              t={t}
            />
            {microMeta ? (
              <div
                className="hb-quota__meta-line hb-quota__meta-line--sub hb-tabular"
                title={microMeta}
              >
                {microMeta}
              </div>
            ) : null}
          </div>
          <div className="hb-quota__rings">
            {singleGroup.windows.map((win) => (
              <QuotaRingGauge key={win.id} win={win} nowMs={nowMs} locale={locale} t={t} />
            ))}
          </div>
        </div>
      </section>
    )
  }

  // Case B: Multi-model / named-group Agent (or credits-only snapshot)
  const headerMeta = updatedSegments.join(' · ')
  const creditsLine = creditSegments.join(' · ')

  return (
    <section
      className="hb-quota__card hb-quota__card--grouped"
      data-agent-kind={snapshot.agentKind}
    >
      <header className="hb-quota__card-head">
        <div className="hb-quota__card-title">{titleBadges}</div>
        {headerMeta || refreshBtn ? (
          <div className="hb-quota__head-trailing">
            {headerMeta ? (
              <span className="hb-quota__head-updated hb-tabular" title={headerMeta}>
                {headerMeta}
              </span>
            ) : null}
            {refreshBtn}
          </div>
        ) : null}
      </header>

      {creditsLine ? (
        <div
          className="hb-quota__meta-line hb-quota__meta-line--sub hb-tabular"
          title={creditsLine}
        >
          {creditsLine}
        </div>
      ) : null}

      {hasWindows ? (
        <div className="hb-quota__groups">
          {grouped.map((entry, idx) => (
            <div key={entry.group ?? `ungrouped-${idx}`} className="hb-quota__group">
              <div className="hb-quota__divider" aria-hidden="true" />
              <div className="hb-quota__row">
                <div className="hb-quota__info">
                  {entry.group ? (
                    <div className="hb-quota__group-name" title={entry.group}>
                      {entry.group}
                    </div>
                  ) : null}
                  <WindowResetSummaryLine
                    windows={entry.windows}
                    nowMs={nowMs}
                    locale={locale}
                    t={t}
                  />
                </div>
                <div className="hb-quota__rings">
                  {entry.windows.map((win) => (
                    <QuotaRingGauge key={win.id} win={win} nowMs={nowMs} locale={locale} t={t} />
                  ))}
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  )
}
