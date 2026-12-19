import type { AgentQuotaSnapshot, AgentQuotaStatus, AgentQuotaWindow } from '@harbor/contracts'
import { useEffect, useMemo, useState } from 'react'
import {
  Badge,
  Button,
  GaugeIcon,
  Popover,
  RefreshIcon,
  Select,
  StatusIcon,
  useI18n,
  type HarborLocale,
  type StatusDotTone,
  type TranslatorFn
} from '../../design-system/index.js'
import { useAgentsStore, type HostQuotaState } from '../../state-agents/index.js'
import './quota-menu.css'

export interface QuotaHostOption {
  readonly id: string
  readonly name: string
  readonly offline?: boolean
}

export interface QuotaMenuProps {
  readonly hosts: readonly QuotaHostOption[]
  readonly defaultHost?: string
  readonly compact?: boolean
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
  if (locale === 'zh') {
    if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`
    if (hours > 0) return mins > 0 ? `${hours}小时${mins}分` : `${hours}小时`
    return `${mins}分钟`
  }
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  return `${mins}m`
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

function QuotaCard({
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
  const hasContent = snapshot.windows.length > 0 || (snapshot.credits && snapshot.credits.length > 0)

  return (
    <section className="hb-quota__card" data-agent-kind={snapshot.agentKind}>
      <header className="hb-quota__card-head">
        <div className="hb-quota__card-title">
          <strong>{snapshot.displayName ?? snapshot.agentKind}</strong>
          {snapshot.planLabel ? <Badge variant="neutral">{snapshot.planLabel}</Badge> : null}
          {snapshot.stale ? <Badge variant="warning">{t('quota.stale')}</Badge> : null}
        </div>
        {snapshot.supportsActiveRefresh ? (
          <Button
            size="sm"
            variant="ghost"
            className="hb-quota__icon-btn"
            disabled={disabled || refreshing}
            aria-label={`${t('quota.refresh')} ${snapshot.displayName ?? snapshot.agentKind}`}
            title={t('quota.refresh')}
            onClick={onRefresh}
          >
            <RefreshIcon
              size={13}
              className={refreshing ? 'hb-quota__spin' : undefined}
              aria-hidden
            />
          </Button>
        ) : null}
      </header>

      {hasContent ? (
        <div className="hb-quota__groups">
          {grouped.map((entry, idx) => (
            <div key={entry.group ?? `ungrouped-${idx}`} className="hb-quota__group">
              {entry.group ? <div className="hb-quota__group-name">{entry.group}</div> : null}
              {entry.windows.map((win) => {
                const resetLabel = formatResetLabel(win.resetsAtMs, nowMs, locale, t)
                const exactReset =
                  win.resetsAtMs !== undefined ? new Date(win.resetsAtMs).toLocaleString() : undefined
                const badgeVariant =
                  win.state === 'exhausted'
                    ? 'danger'
                    : win.state === 'warning'
                      ? 'warning'
                      : 'success'
                const stateLabel =
                  win.state === 'exhausted'
                    ? t('quota.statusExhausted')
                    : win.state === 'warning'
                      ? t('quota.statusWarning')
                      : t('quota.statusOk')
                return (
                  <div key={win.id} className="hb-quota__window" data-state={win.state}>
                    <div className="hb-quota__window-row">
                      <span className="hb-quota__window-label">{win.label}</span>
                      <span className="hb-quota__window-meta hb-tabular">
                        {win.remainingPercent !== undefined ? (
                          <span className="hb-quota__percent" data-state={win.state}>
                            {t('quota.remaining', {
                              percent: formatQuotaPercent(win.remainingPercent)
                            })}
                          </span>
                        ) : (
                          <Badge variant={badgeVariant}>{stateLabel}</Badge>
                        )}
                      </span>
                    </div>
                    {win.remainingPercent !== undefined ? (
                      <div className="hb-quota__bar" aria-hidden="true">
                        <div
                          className="hb-quota__bar-fill"
                          data-state={win.state}
                          style={{ width: `${Math.min(100, Math.max(0, win.remainingPercent))}%` }}
                        />
                      </div>
                    ) : null}
                    {resetLabel || win.detail ? (
                      <div className="hb-quota__subrow">
                        {resetLabel ? (
                          <span className="hb-quota__reset" title={exactReset}>
                            {resetLabel}
                          </span>
                        ) : null}
                        {win.detail ? <span className="hb-quota__detail">{win.detail}</span> : null}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ))}
          {snapshot.credits && snapshot.credits.length > 0 ? (
            <div className="hb-quota__credits">
              {snapshot.credits.map((credit, idx) => (
                <div key={`${credit.label}-${idx}`} className="hb-quota__credit-row hb-tabular">
                  <span>{credit.label}</span>
                  <strong>{credit.unlimited ? t('quota.unlimited') : credit.balanceText ?? '—'}</strong>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="hb-quota__empty-card" title={snapshot.reason}>
          {statusFallbackText(snapshot.status, t)}
        </p>
      )}

      {snapshot.status === 'available' ? (
        <footer className="hb-quota__card-foot">
          <span>{formatUpdatedLabel(snapshot.updatedAtMs, nowMs, locale, t)}</span>
          {snapshot.source === 'passive' ? (
            <span>· {t('quota.sourcePassive')}</span>
          ) : null}
        </footer>
      ) : null}
    </section>
  )
}

export function QuotaMenu({ hosts, defaultHost = '', compact = false }: QuotaMenuProps) {
  const { locale, t } = useI18n()
  const [open, setOpen] = useState(false)
  const [selectedHost, setSelectedHost] = useState(defaultHost)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const quotasByHost = useAgentsStore((s) => s.quotasByHost)
  const loadQuotas = useAgentsStore((s) => s.loadQuotas)

  const resolvedDefault = hosts.some((h) => h.id === defaultHost) ? defaultHost : (hosts[0]?.id ?? '')
  const activeHost = hosts.some((h) => h.id === selectedHost) ? selectedHost : resolvedDefault
  const activeHostOption = hosts.find((h) => h.id === activeHost)
  const isOffline = activeHostOption?.offline === true

  const hostState = quotasByHost[activeHost]
  const items = hostState?.items ?? []
  const loading = hostState?.loading === true
  const refreshingKind = hostState?.refreshingKind ?? null
  const error = hostState?.error ?? null
  const hasAnyActiveRefresh = items.some((item) => item.supportsActiveRefresh)

  const alertTone = useMemo(
    () => computeQuotaAlertTone(quotasByHost, resolvedDefault),
    [quotasByHost, resolvedDefault]
  )

  useEffect(() => {
    if (!open) return
    setNowMs(Date.now())
  }, [open, hostState?.fetchedAtMs, items])

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen)
    if (nextOpen) {
      setSelectedHost(resolvedDefault)
      const target = hosts.find((h) => h.id === resolvedDefault)
      if (!target?.offline) {
        void loadQuotas(resolvedDefault)
      }
    }
  }

  const handleHostChange = (value: string) => {
    const nextHost = value === '__local__' ? '' : value
    setSelectedHost(nextHost)
    const target = hosts.find((h) => h.id === nextHost)
    if (!target?.offline) {
      void loadQuotas(nextHost)
    }
  }

  const icon = alertTone ? (
    <StatusIcon tone={alertTone} title={t('quota.buttonAria')}>
      <GaugeIcon size={compact ? 17 : 16} strokeWidth={compact ? 1.75 : undefined} aria-hidden />
    </StatusIcon>
  ) : (
    <GaugeIcon size={compact ? 17 : 16} strokeWidth={compact ? 1.75 : undefined} aria-hidden />
  )

  return (
    <Popover
      open={open}
      onOpenChange={handleOpenChange}
      side={compact ? 'right' : 'top'}
      align="start"
      className="hb-quota-popover"
      trigger={
        compact ? (
          <button
            type="button"
            className="hb-rail-btn hb-quota-trigger"
            aria-label={t('quota.buttonAria')}
            title={t('quota.buttonAria')}
          >
            {icon}
          </button>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            className="hb-quota-trigger"
            aria-label={t('quota.buttonAria')}
            title={t('quota.buttonAria')}
          >
            {icon}
          </Button>
        )
      }
    >
      <div className="hb-quota">
        <header className="hb-quota__header">
          <strong className="hb-quota__title">{t('quota.title')}</strong>
          <Button
            size="sm"
            variant="ghost"
            className="hb-quota__icon-btn"
            disabled={isOffline || loading || (items.length > 0 && !hasAnyActiveRefresh)}
            aria-label={t('quota.refreshAll')}
            title={t('quota.refreshAll')}
            onClick={() => void loadQuotas(activeHost, { refresh: true })}
          >
            <RefreshIcon size={14} className={loading ? 'hb-quota__spin' : undefined} aria-hidden />
          </Button>
        </header>

        {hosts.length > 1 ? (
          <div className="hb-quota__host-row">
            <Select
              aria-label={t('quota.hostLabel')}
              value={activeHost || '__local__'}
              options={hosts.map((h) => ({
                value: h.id || '__local__',
                label: h.offline ? `${h.name} (${t('nodes.offline')})` : h.name
              }))}
              onValueChange={handleHostChange}
            />
          </div>
        ) : null}

        <div className="hb-quota__body">
          {isOffline ? (
            <p className="hb-quota__status-msg">{t('quota.hostOffline')}</p>
          ) : loading && items.length === 0 ? (
            <p className="hb-quota__status-msg" role="status">
              {t('quota.loading')}
            </p>
          ) : error && items.length === 0 ? (
            <p className="hb-quota__status-msg hb-quota__status-msg--error" role="alert">
              {error}
            </p>
          ) : items.length === 0 ? (
            <p className="hb-quota__status-msg">{t('quota.empty')}</p>
          ) : (
            items.map((snapshot) => (
              <QuotaCard
                key={snapshot.agentKind}
                snapshot={snapshot}
                nowMs={nowMs}
                refreshing={loading || refreshingKind === snapshot.agentKind}
                disabled={isOffline}
                locale={locale}
                t={t}
                onRefresh={() =>
                  void loadQuotas(activeHost, { refresh: true, agentKind: snapshot.agentKind })
                }
              />
            ))
          )}
        </div>
      </div>
    </Popover>
  )
}
