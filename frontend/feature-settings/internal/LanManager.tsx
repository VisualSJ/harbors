import {
  DEFAULT_DEVICE_CAPABILITIES,
  HUB_SECRET_MIN_LENGTH,
  normalizeDeviceCapabilities,
  type DeviceCapabilities,
  type HubInviteResult,
  type HubLinkState,
  type HubManageParams,
  type HubStatus,
  type HubVisibility
} from '@harbor/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Badge,
  Banner,
  Button,
  ConfirmDialog,
  CopyButton,
  Disclosure,
  Field,
  Input,
  PlusIcon,
  Select,
  SmartphoneIcon,
  StatusIcon,
  useT
} from '../../design-system/index.js'
import { settings, type ConnectionSnapshot } from '../../state-settings/index.js'
import { ConnectionPage } from './ConnectionModal.js'

const INVITE_REFRESH_THRESHOLD_MS = 15_000

function formatInviteRemaining(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}:${String(secs).padStart(2, '0')}`
}

function useInviteCountdown(
  url: string,
  expiresAtMs?: number,
  serverTimeMs?: number
): { readonly remainingMs?: number; readonly expired: boolean; readonly expiringSoon: boolean } {
  const [deadlineMs, setDeadlineMs] = useState<number | undefined>(() =>
    expiresAtMs !== undefined
      ? Date.now() + Math.max(0, expiresAtMs - (serverTimeMs ?? Date.now()))
      : undefined
  )
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const current = Date.now()
    setNowMs(current)
    if (expiresAtMs === undefined) {
      setDeadlineMs(undefined)
      return
    }
    const remaining = Math.max(0, expiresAtMs - (serverTimeMs ?? current))
    setDeadlineMs(current + remaining)
  }, [url, expiresAtMs, serverTimeMs])

  useEffect(() => {
    if (deadlineMs === undefined) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [deadlineMs])

  if (deadlineMs === undefined) {
    return { remainingMs: undefined, expired: false, expiringSoon: false }
  }
  const remainingMs = Math.max(0, deadlineMs - nowMs)
  return {
    remainingMs,
    expired: remainingMs <= 0,
    expiringSoon: remainingMs > 0 && remainingMs <= INVITE_REFRESH_THRESHOLD_MS
  }
}

function PairQrCard({
  url,
  expiresAtMs,
  serverTimeMs,
  title,
  warning,
  busy,
  onRefresh
}: {
  readonly url: string
  readonly expiresAtMs?: number
  readonly serverTimeMs?: number
  readonly title?: string
  readonly warning?: string
  readonly busy?: boolean
  readonly onRefresh?: () => Promise<string | undefined>
}) {
  const t = useT()
  const [qr, setQr] = useState<typeof import('qrcode.react') | null>()
  const [refreshCopyState, setRefreshCopyState] = useState<'idle' | 'working' | 'copied' | 'failed'>('idle')
  const copyFeedbackTimer = useRef<number | null>(null)
  const { remainingMs, expired, expiringSoon } = useInviteCountdown(url, expiresAtMs, serverTimeMs)

  useEffect(() => {
    void import('qrcode.react').then(setQr, () => setQr(null))
  }, [])

  useEffect(() => {
    return () => {
      if (copyFeedbackTimer.current !== null) window.clearTimeout(copyFeedbackTimer.current)
    }
  }, [])

  async function handleRefreshAndCopy() {
    if (!onRefresh || refreshCopyState === 'working') return
    setRefreshCopyState('working')
    try {
      const nextUrl = await onRefresh()
      if (!nextUrl) {
        setRefreshCopyState('failed')
        return
      }
      await navigator.clipboard.writeText(nextUrl)
      setRefreshCopyState('copied')
    } catch {
      setRefreshCopyState('failed')
    } finally {
      if (copyFeedbackTimer.current !== null) window.clearTimeout(copyFeedbackTimer.current)
      copyFeedbackTimer.current = window.setTimeout(() => setRefreshCopyState('idle'), 1800)
    }
  }

  return (
    <section
      className={`hb-lan-address${expired ? ' hb-lan-address--expired' : ''}`}
      data-expired={expired ? 'true' : 'false'}
    >
      {qr && (
        <div className={expired ? 'hb-lan-qr--expired' : undefined} aria-hidden={expired || undefined}>
          <qr.QRCodeSVG value={url} title={t('lan.qr')} size={148} marginSize={4} />
        </div>
      )}
      <div className="hb-lan-stack">
        <div className="hb-invite-meta">
          <strong>{title ?? t('lan.open')}</strong>
          {remainingMs !== undefined && (
            <Badge
              variant={expired ? 'danger' : expiringSoon ? 'warning' : 'neutral'}
              data-testid="invite-countdown"
            >
              {expired
                ? t('hub.inviteExpiredBadge')
                : expiringSoon
                  ? t('hub.inviteExpiringSoon', { time: formatInviteRemaining(remainingMs) })
                  : t('hub.inviteCountdown', { time: formatInviteRemaining(remainingMs) })}
            </Badge>
          )}
        </div>
        <div className={`hb-adapter-card__cmd${expired ? ' hb-adapter-card__cmd--expired' : ''}`}>
          <code>{url}</code>
          {expired ? (
            onRefresh ? (
              <Button
                size="sm"
                variant="primary"
                disabled={busy || refreshCopyState === 'working'}
                data-testid="invite-regenerate-btn"
                onClick={() => void onRefresh()}
              >
                {t('hub.inviteRegenerate')}
              </Button>
            ) : (
              <CopyButton text={url} disabled={true} />
            )
          ) : expiringSoon && onRefresh ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || refreshCopyState === 'working'}
              data-testid="invite-refresh-copy-btn"
              onClick={() => void handleRefreshAndCopy()}
            >
              {refreshCopyState === 'copied'
                ? t('hub.inviteCopyRefreshed')
                : refreshCopyState === 'failed'
                  ? t('common.copyFailed')
                  : t('hub.inviteRefreshAndCopy')}
            </Button>
          ) : (
            <CopyButton text={url} />
          )}
        </div>
        {expired ? (
          <p className="hb-invite-expired-hint" role="status">
            {t('hub.inviteExpiredHint')}
          </p>
        ) : (
          <p>{t(qr === null ? 'lan.manual' : 'lan.scan')}</p>
        )}
        {warning && (
          <Banner variant="warning" data-testid="invite-pair-web-warning">
            {warning}
          </Banner>
        )}
        <small className="hb-invite-scope-hint">{t('hub.inviteOneTimeHint')}</small>
      </div>
    </section>
  )
}

export interface HubStatusController {
  readonly status?: HubStatus
  readonly activeInvite?: HubInviteResult
  readonly error: string
  readonly busy: boolean
  runManage(params: HubManageParams): Promise<boolean>
  refreshInvite(hubId: string): Promise<string | undefined>
  clearActiveInvite(): void
}

export function useHubStatusController(enabled: boolean): HubStatusController {
  const [status, setStatus] = useState<HubStatus>()
  const [activeInvite, setActiveInvite] = useState<HubInviteResult>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const revision = useRef(0)

  const syncActiveInviteWithStatus = useCallback((next: HubStatus) => {
    setActiveInvite((prev) => {
      if (!prev) return prev
      if (prev.hubId === 'lan') {
        if (!next.allowLan) return undefined
        return next.lanInviteUrl ? undefined : prev
      }
      if (prev.hubId === 'official') {
        if (!next.allowOfficial || !next.officialOnline) return undefined
        return next.officialInviteUrl ? undefined : prev
      }
      const upstream = next.upstreams.find((u) => u.hubId === prev.hubId)
      if (!upstream || !upstream.enabled || !upstream.online) return undefined
      return prev
    })
  }, [])

  const refresh = useCallback(async () => {
    if (!enabled) return
    const ver = ++revision.current
    const res = await settings.hubStatus()
    if (ver !== revision.current) return
    if (res.ok) {
      setStatus(res.value)
      syncActiveInviteWithStatus(res.value)
      setError('')
    } else {
      setError(res.error.message)
    }
  }, [enabled, syncActiveInviteWithStatus])

  useEffect(() => {
    if (!enabled) {
      setStatus(undefined)
      setActiveInvite(undefined)
      setError('')
      return
    }
    const unsubscribe = settings.onHubChanged(() => void refresh())
    void refresh()
    return () => {
      revision.current++
      unsubscribe()
    }
  }, [enabled, refresh])

  const runManage = useCallback(
    async (params: HubManageParams): Promise<boolean> => {
      const ver = ++revision.current
      setBusy(true)
      setError('')
      const res = await settings.hubManage(params)
      setBusy(false)
      if (!res.ok) {
        setError(res.error.message)
        return false
      }
      if (ver === revision.current) {
        setStatus(res.value)
        if (res.value.invite) {
          setActiveInvite(res.value.invite)
        } else {
          syncActiveInviteWithStatus(res.value)
        }
      }
      return true
    },
    [syncActiveInviteWithStatus]
  )

  const refreshInvite = useCallback(
    async (hubId: string): Promise<string | undefined> => {
      const ver = ++revision.current
      setBusy(true)
      setError('')
      const res = await settings.hubManage({ action: 'createInvite', hubId })
      setBusy(false)
      if (!res.ok) {
        setError(res.error.message)
        return undefined
      }
      if (ver === revision.current) {
        setStatus(res.value)
        if (res.value.invite) {
          setActiveInvite(res.value.invite)
        } else {
          syncActiveInviteWithStatus(res.value)
        }
      }
      return res.value.invite?.url
    },
    [syncActiveInviteWithStatus]
  )

  return {
    status,
    activeInvite,
    error,
    busy,
    runManage,
    refreshInvite,
    clearActiveInvite: () => setActiveInvite(undefined)
  }
}

export function describeHubLinkState(
  linkState: HubLinkState | undefined,
  options: {
    readonly loaded: boolean
    readonly enabled: boolean
    readonly online: boolean
    readonly rttMs?: number
    readonly disabledKey: 'hub.lanOff' | 'hub.paused'
    readonly t: ReturnType<typeof useT>
  }
): { readonly variant: 'neutral' | 'success' | 'warning' | 'danger'; readonly label: string } {
  const { loaded, enabled, online, rttMs, disabledKey, t } = options
  if (!loaded || linkState === 'unknown') {
    return { variant: 'neutral', label: t('hub.unknown') }
  }
  const effective: HubLinkState =
    linkState ?? (!enabled ? 'disabled' : online ? 'connected' : 'reconnecting')
  switch (effective) {
    case 'disabled':
      return { variant: 'neutral', label: t(disabledKey) }
    case 'connected':
      return {
        variant: 'success',
        label: rttMs !== undefined ? t('hub.onlineRtt', { rtt: rttMs }) : t('hub.online')
      }
    case 'starting':
      return { variant: 'warning', label: t('hub.starting') }
    case 'connecting':
      return { variant: 'warning', label: t('hub.connecting') }
    case 'authenticating':
      return { variant: 'warning', label: t('hub.authenticating') }
    case 'reconnecting':
      return { variant: 'warning', label: t('hub.reconnecting') }
    case 'disconnected':
      return { variant: 'neutral', label: t('hub.disconnected') }
    case 'auth_failed':
      return { variant: 'danger', label: t('hub.authFailed') }
    case 'config_invalid':
      return { variant: 'danger', label: t('hub.configInvalid') }
    case 'failed':
      return { variant: 'danger', label: t('hub.failed') }
  }
}

export function LanManager({ onOpen, conn }: { onOpen?: () => void; conn?: ConnectionSnapshot }) {
  const t = useT()
  const controller = useHubStatusController(true)
  const status = controller.status
  const pendingCount = status?.pending.length ?? 0
  const anyOnline = Boolean(
    status?.allowLan ||
      (status?.allowOfficial && status?.officialOnline) ||
      status?.upstreams.some((u) => u.online)
  )
  const hasError = Boolean(
    controller.error ||
      status?.securityPersistenceDegraded ||
      status?.lanLinkState === 'failed' ||
      status?.officialLinkState === 'auth_failed' ||
      status?.officialLinkState === 'config_invalid' ||
      status?.officialLinkState === 'failed' ||
      status?.upstreams.some(
        (u) => u.enabled && (u.linkState === 'auth_failed' || u.linkState === 'config_invalid' || u.linkState === 'failed')
      )
  )

  if (onOpen) {
    const label =
      t('prefs.devices') +
      (hasError
        ? ' · ' + t('hub.failed')
        : anyOnline
          ? ' · ' + t('hub.online')
          : !status
            ? ' · ' + t('hub.unknown')
            : '')
    return (
      <Button
        size="sm"
        variant={pendingCount ? 'primary' : 'ghost'}
        className="hb-topbar__icon-btn"
        aria-label={label}
        title={label}
        onClick={onOpen}
      >
        <StatusIcon
          tone={hasError ? 'error' : anyOnline ? 'idle' : 'muted'}
          title={label}
        >
          <SmartphoneIcon size={15} aria-hidden />
        </StatusIcon>
        <span className="hb-lan-notice" aria-live="polite">
          {pendingCount > 0 && <Badge variant="warning">{pendingCount}</Badge>}
        </span>
      </Button>
    )
  }

  return (
    <HubGatewaySection
      conn={
        conn ?? {
          state: controller.error ? 'error' : status ? 'connected' : 'unknown',
          wsUrl: '',
          error: controller.error || null,
          serverInfo: null
        }
      }
      remote={false}
      controller={controller}
    />
  )
}

const EXTENDED_CAPABILITY_KEYS = [
  'taskExecute',
  'approvalHighRisk',
  'terminalRead',
  'terminalControl',
  'adminSettings',
  'multiHost'
] as const

type ExtendedCapKey = (typeof EXTENDED_CAPABILITY_KEYS)[number]

const CAP_LABEL_KEY: Readonly<Record<ExtendedCapKey, 'hub.cap.taskExecute' | 'hub.cap.approvalHighRisk' | 'hub.cap.terminalRead' | 'hub.cap.terminalControl' | 'hub.cap.adminSettings' | 'hub.cap.multiHost'>> = {
  taskExecute: 'hub.cap.taskExecute',
  approvalHighRisk: 'hub.cap.approvalHighRisk',
  terminalRead: 'hub.cap.terminalRead',
  terminalControl: 'hub.cap.terminalControl',
  adminSettings: 'hub.cap.adminSettings',
  multiHost: 'hub.cap.multiHost'
}

export function HubGatewaySection({
  conn,
  remote,
  controller
}: {
  readonly conn: ConnectionSnapshot
  readonly remote: boolean
  readonly controller: HubStatusController
}) {
  const t = useT()
  const { status, activeInvite, error, busy, runManage, refreshInvite } = controller
  const [addingHub, setAddingHub] = useState(false)
  const [hubName, setHubName] = useState('')
  const [hubUrl, setHubUrl] = useState('')
  const [hubSecret, setHubSecret] = useState('')
  const [hubVis, setHubVis] = useState<HubVisibility>('paired_only')
  const [pairWebDraft, setPairWebDraft] = useState('')
  const [pendingCapsByReq, setPendingCapsByReq] = useState<Record<string, Partial<Record<ExtendedCapKey, boolean>>>>({})

  useEffect(() => {
    setPairWebDraft(status?.pairWebBaseUrl ?? '')
  }, [status?.pairWebBaseUrl])

  const pending = status?.pending ?? []

  function togglePendingCap(requestId: string, cap: ExtendedCapKey) {
    setPendingCapsByReq((prev) => {
      const current = prev[requestId] ?? {}
      return {
        ...prev,
        [requestId]: { ...current, [cap]: !current[cap] }
      }
    })
  }

  function buildApprovalCaps(requestId: string): DeviceCapabilities {
    const extras = pendingCapsByReq[requestId] ?? {}
    return normalizeDeviceCapabilities({
      ...DEFAULT_DEVICE_CAPABILITIES,
      ...extras
    })
  }

  async function handleAddHub() {
    const cleanSecret = hubSecret.trim()
    if (!hubName.trim() || !hubUrl.trim() || (cleanSecret.length > 0 && cleanSecret.length < HUB_SECRET_MIN_LENGTH)) return
    const ok = await runManage({
      action: 'addUpstream',
      name: hubName.trim(),
      url: hubUrl.trim(),
      ...(cleanSecret ? { secret: cleanSecret } : {}),
      visibility: cleanSecret ? hubVis : 'paired_only'
    })
    if (ok) {
      setHubName('')
      setHubUrl('')
      setHubSecret('')
      setHubVis('paired_only')
      setAddingHub(false)
    }
  }

  return (
    <div className="hb-pref-form">
      {!remote && pending.length > 0 && (
        <section className="hb-adapters-section" aria-live="polite" data-testid="hub-pending-sas">
          <h4 className="hb-adapters-section__title hb-adapters-section__title--warning">
            {t('hub.pendingTitle', { count: pending.length })}
          </h4>
          <p>{t('hub.pendingHint')}</p>
          <div className="hb-adapters-list">
            {pending.map((req) => (
              <article key={req.requestId} className="hb-adapter-card hb-adapter-card--rejected">
                <div className="hb-adapter-card__header">
                  <div className="hb-adapter-card__title-group">
                    <span className="hb-adapter-card__name">{req.name}</span>
                    <Badge variant="warning">
                      {t(req.kind === 'device' ? 'hub.kindDevice' : 'hub.kindNode')}
                    </Badge>
                    <Badge variant="neutral">{t('hub.viaRoute', { hub: req.hubName })}</Badge>
                  </div>
                  <small>
                    {t('lan.expires', { time: new Date(req.expiresAtMs).toLocaleTimeString() })}
                  </small>
                </div>
                <div className="hb-lan-row">
                  <strong className="hb-lan-code" data-testid="sas-code">{req.code}</strong>
                  <div className="hb-adapters-toolbar__actions">
                    {req.kind === 'device' ? (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        data-testid="sas-approve-standard"
                        onClick={() => {
                          const caps = buildApprovalCaps(req.requestId)
                          void runManage({
                            action: 'decidePairing',
                            requestId: req.requestId,
                            allow: true,
                            multiHost: caps.multiHost,
                            capabilities: caps
                          })
                        }}
                      >
                        {t('hub.allowStandard')}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={() =>
                          void runManage({
                            action: 'decidePairing',
                            requestId: req.requestId,
                            allow: true
                          })
                        }
                      >
                        {t('hub.allowNode')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void runManage({
                          action: 'decidePairing',
                          requestId: req.requestId,
                          allow: false
                        })
                      }
                    >
                      {t('lan.deny')}
                    </Button>
                  </div>
                </div>
                {req.kind === 'device' && (
                  <Disclosure summary={t('hub.extendedCapsTitle')}>
                    <div className="hb-lan-stack">
                      {EXTENDED_CAPABILITY_KEYS.map((capKey) => {
                        const checked = Boolean(pendingCapsByReq[req.requestId]?.[capKey])
                        return (
                          <label key={capKey} className="hb-lan-row">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={busy}
                              data-testid={`sas-cap-${capKey}`}
                              onChange={() => togglePendingCap(req.requestId, capKey)}
                            />
                            <span>{t(CAP_LABEL_KEY[capKey])}</span>
                          </label>
                        )
                      })}
                    </div>
                  </Disclosure>
                )}
              </article>
            ))}
          </div>
        </section>
      )}

      <ConnectionPage conn={conn} remote={remote} />

      {remote ? (
        <Banner variant="info">{t('prefs.manageOnHostHint')}</Banner>
      ) : (
        <>
          {error && <Banner variant="danger">{error}</Banner>}
          {status?.securityPersistenceDegraded && (
            <Banner variant="danger" data-testid="hub-persistence-degraded-banner">
              <strong>{t('hub.persistenceDegradedTitle')}</strong>{' '}
              {status.securityPersistenceWarning || t('hub.persistenceDegradedDesc')}
            </Banner>
          )}
          {status?.restoreError && <Banner variant="warning">{status.restoreError}</Banner>}
          {status?.pairWebUrlWarning && (
            <Banner variant="warning" data-testid="hub-pair-web-warning-banner">
              {status.pairWebUrlWarning}
            </Banner>
          )}

          <article className="hb-adapter-card" data-testid="hub-pair-web-card">
            <div className="hb-adapter-card__header">
              <div className="hb-adapter-card__title-group">
                <span className="hb-adapter-card__name">{t('hub.pairWebTitle')}</span>
              </div>
            </div>
            <p className="hb-adapter-card__desc">{t('hub.pairWebDesc')}</p>
            <div className="hb-adapters-toolbar">
              <Input
                value={pairWebDraft}
                placeholder={t('hub.pairWebPlaceholder')}
                onChange={(e) => setPairWebDraft(e.target.value)}
                data-testid="hub-pair-web-input"
              />
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() =>
                  void runManage({
                    action: 'setPairWebBaseUrl',
                    url: pairWebDraft.trim() || null
                  })
                }
              >
                {t('hub.pairWebSave')}
              </Button>
              {status?.pairWebBaseUrl && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void runManage({
                      action: 'setPairWebBaseUrl',
                      url: null
                    })
                  }
                >
                  {t('hub.pairWebClear')}
                </Button>
              )}
            </div>
          </article>

          <article className="hb-adapter-card" data-testid="hub-lan-card">
            <div className="hb-adapter-card__header">
              <div className="hb-adapter-card__title-group">
                <span className="hb-adapter-card__name">{t('hub.lanTitle')}</span>
                {(() => {
                  const badge = describeHubLinkState(status?.lanLinkState, {
                    loaded: Boolean(status),
                    enabled: Boolean(status?.allowLan),
                    online: Boolean(status?.allowLan),
                    disabledKey: 'hub.lanOff',
                    t
                  })
                  return (
                    <Badge variant={badge.variant} data-testid="hub-lan-state-badge">
                      {badge.label}
                    </Badge>
                  )
                })()}
              </div>
              <Button
                size="sm"
                variant={status?.allowLan ? 'secondary' : 'primary'}
                disabled={busy || !status || status.lanLinkState === 'unknown'}
                onClick={() =>
                  void runManage({ action: 'setLan', enabled: !status?.allowLan })
                }
              >
                {t(status?.allowLan ? 'hub.lanDisable' : 'hub.lanEnable')}
              </Button>
            </div>
            <p className="hb-adapter-card__desc">{t('hub.lanDesc')}</p>
            {status?.lanLastError && !status.allowLan && (
              <small className="hb-adapter-card__reason">{status.lanLastError}</small>
            )}

            {status?.allowLan && (
              <>
                {(activeInvite?.hubId === 'lan' ? activeInvite.url : status.lanInviteUrl) ? (
                  <PairQrCard
                    url={activeInvite?.hubId === 'lan' ? activeInvite.url : status.lanInviteUrl!}
                    expiresAtMs={activeInvite?.hubId === 'lan' ? activeInvite.expiresAtMs : status.lanInviteExpiresAtMs}
                    serverTimeMs={activeInvite?.hubId === 'lan' ? activeInvite.serverTimeMs : status.serverTimeMs}
                    busy={busy}
                    onRefresh={() => refreshInvite('lan')}
                  />
                ) : null}
                <div className="hb-adapters-toolbar">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => void runManage({ action: 'createInvite', hubId: 'lan', kind: 'device' })}
                  >
                    {(activeInvite?.hubId === 'lan' ? activeInvite.url : status.lanInviteUrl)
                      ? t('hub.refreshInvite')
                      : t('hub.generateInvite')}
                  </Button>
                </div>
                {status.lanWsUrl && (
                  <Disclosure summary={t('hub.peerHubInfo')}>
                    <div className="hb-adapter-card__cmd">
                      <span className="hb-adapter-card__cmd-label">WS</span>
                      <code>{status.lanWsUrl}</code>
                      <CopyButton text={status.lanWsUrl} />
                    </div>
                    <small className="hb-adapter-card__desc">{t('hub.secretStoredInFile')}</small>
                  </Disclosure>
                )}
              </>
            )}
          </article>

          <article className="hb-adapter-card" data-testid="hub-official-card">
            <div className="hb-adapter-card__header">
              <div className="hb-adapter-card__title-group">
                <span className="hb-adapter-card__name">{t('hub.officialTitle')}</span>
                {(() => {
                  const badge = describeHubLinkState(status?.officialLinkState, {
                    loaded: Boolean(status),
                    enabled: Boolean(status?.allowOfficial),
                    online: Boolean(status?.officialOnline),
                    rttMs: status?.officialRttMs,
                    disabledKey: 'hub.lanOff',
                    t
                  })
                  return (
                    <Badge variant={badge.variant} data-testid="hub-official-state-badge">
                      {badge.label}
                    </Badge>
                  )
                })()}
                <Badge variant="neutral">{t('hub.publicModeBadge')}</Badge>
              </div>
              <Button
                size="sm"
                variant={status?.allowOfficial ? 'secondary' : 'primary'}
                disabled={busy || !status}
                onClick={() =>
                  void runManage({ action: 'setOfficial', enabled: !status?.allowOfficial })
                }
              >
                {t(status?.allowOfficial ? 'hub.officialDisable' : 'hub.officialEnable')}
              </Button>
            </div>
            <p className="hb-adapter-card__desc">{t('hub.officialDesc')}</p>
            <div className="hb-adapter-card__path">{status?.officialUrl ?? 'wss://relay.itharbors.com/ws'}</div>

            {status?.allowOfficial && status.officialLastError && !status.officialOnline && (
              <small className="hb-adapter-card__reason">{status.officialLastError}</small>
            )}

            {status?.allowOfficial && status.officialOnline && (
              <>
                {(activeInvite?.hubId === 'official' ? activeInvite.url : status.officialInviteUrl) ? (
                  <PairQrCard
                    url={activeInvite?.hubId === 'official' ? activeInvite.url : status.officialInviteUrl!}
                    expiresAtMs={activeInvite?.hubId === 'official' ? activeInvite.expiresAtMs : status.officialInviteExpiresAtMs}
                    serverTimeMs={activeInvite?.hubId === 'official' ? activeInvite.serverTimeMs : status.serverTimeMs}
                    warning={activeInvite?.hubId === 'official' ? activeInvite.pairWebWarning : status.pairWebUrlWarning}
                    busy={busy}
                    onRefresh={() => refreshInvite('official')}
                  />
                ) : null}
                <div className="hb-adapters-toolbar">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => void runManage({ action: 'createInvite', hubId: 'official', kind: 'device' })}
                  >
                    {(activeInvite?.hubId === 'official' ? activeInvite.url : status.officialInviteUrl)
                      ? t('hub.refreshInvite')
                      : t('hub.generateInvite')}
                  </Button>
                </div>
              </>
            )}
          </article>

          <section className="hb-adapters-section" data-testid="hub-upstreams-section">
            <div className="hb-adapters-toolbar">
              <div>
                <h4 className="hb-adapters-section__title">{t('hub.upstreamsTitle')}</h4>
                <p>{t('hub.upstreamsDesc')}</p>
              </div>
              <Button
                size="sm"
                variant={addingHub ? 'secondary' : 'primary'}
                disabled={busy}
                onClick={() => setAddingHub((v) => !v)}
              >
                <PlusIcon size={14} aria-hidden />
                {t('hub.addHub')}
              </Button>
            </div>

            {addingHub && (
              <div className="hb-adapters-mount-box" data-testid="hub-add-form">
                <div className="hb-settings-grid">
                  <Field label={t('hub.hubName')} htmlFor="hb-new-hub-name">
                    <Input
                      id="hb-new-hub-name"
                      value={hubName}
                      placeholder="Home NAS / Cloud Hub"
                      onChange={(e) => setHubName(e.target.value)}
                    />
                  </Field>
                  <Field label={t('hub.hubUrl')} htmlFor="hb-new-hub-url">
                    <Input
                      id="hb-new-hub-url"
                      value={hubUrl}
                      placeholder="wss://hub.example.com/ws"
                      onChange={(e) => setHubUrl(e.target.value)}
                    />
                  </Field>
                  <Field label={t('hub.hubSecret')} htmlFor="hb-new-hub-secret">
                    <Input
                      id="hb-new-hub-secret"
                      type="password"
                      value={hubSecret}
                      placeholder={t('hub.hubSecretPlaceholder')}
                      onChange={(e) => setHubSecret(e.target.value)}
                    />
                  </Field>
                  <Field label={t('hub.visibility')} htmlFor="hb-new-hub-vis">
                    <Select
                      id="hb-new-hub-vis"
                      value={hubSecret.trim() ? hubVis : 'paired_only'}
                      disabled={!hubSecret.trim()}
                      onValueChange={(v) => setHubVis(v as HubVisibility)}
                      options={[
                        { value: 'paired_only', label: t('hub.visPaired') },
                        { value: 'discoverable', label: t('hub.visDiscoverable') }
                      ]}
                    />
                  </Field>
                </div>
                <div className="hb-adapters-toolbar__actions">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={
                      busy ||
                      !hubName.trim() ||
                      !hubUrl.trim() ||
                      (hubSecret.trim().length > 0 && hubSecret.trim().length < HUB_SECRET_MIN_LENGTH)
                    }
                    onClick={() => void handleAddHub()}
                  >
                    {t('hub.saveHub')}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setAddingHub(false)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </div>
            )}

            {activeInvite && activeInvite.hubId !== 'lan' && activeInvite.hubId !== 'official' && (
              <PairQrCard
                url={activeInvite.url}
                expiresAtMs={activeInvite.expiresAtMs}
                serverTimeMs={activeInvite.serverTimeMs}
                title={`${activeInvite.hubName} · ${t('hub.remoteInvite')}`}
                warning={activeInvite.pairWebWarning ?? status?.pairWebUrlWarning}
                busy={busy}
                onRefresh={() => refreshInvite(activeInvite.hubId)}
              />
            )}

            {(status?.upstreams.length ?? 0) === 0 ? (
              <div className="hb-memory-empty">{t('hub.noUpstreams')}</div>
            ) : (
              <div className="hb-adapters-list">
                {status?.upstreams.map((u) => (
                  <article key={u.hubId} className="hb-adapter-card" data-hub-id={u.hubId}>
                    <div className="hb-adapter-card__header">
                      <div className="hb-adapter-card__title-group">
                        <span className="hb-adapter-card__name">{u.name}</span>
                        {(() => {
                          const badge = describeHubLinkState(u.linkState, {
                            loaded: true,
                            enabled: u.enabled,
                            online: u.online,
                            rttMs: u.rttMs,
                            disabledKey: 'hub.paused',
                            t
                          })
                          return (
                            <Badge variant={badge.variant} data-testid={`hub-upstream-state-${u.hubId}`}>
                              {badge.label}
                            </Badge>
                          )
                        })()}
                        <Badge variant="neutral">
                          {u.isPublic
                            ? t('hub.publicModeBadge')
                            : t(u.visibility === 'discoverable' ? 'hub.visDiscoverable' : 'hub.visPaired')}
                        </Badge>
                      </div>
                      <div className="hb-adapters-toolbar__actions">
                        {u.online && u.enabled && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy}
                            onClick={() =>
                              void runManage({ action: 'createInvite', hubId: u.hubId })
                            }
                          >
                            {t('hub.remoteInvite')}
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void runManage({
                              action: 'updateUpstream',
                              hubId: u.hubId,
                              enabled: !u.enabled
                            })
                          }
                        >
                          {t(u.enabled ? 'hub.pause' : 'hub.resume')}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void runManage({ action: 'removeUpstream', hubId: u.hubId })
                          }
                        >
                          {t('hub.remove')}
                        </Button>
                      </div>
                    </div>
                    <div className="hb-adapter-card__path">{u.url}</div>
                    {u.lastError && !u.online && u.enabled && (
                      <small className="hb-adapter-card__reason">{u.lastError}</small>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}

export function AuthorizedBrowsersSection({
  controller
}: {
  readonly controller: HubStatusController
}) {
  const t = useT()
  const { status, busy, runManage } = controller
  const devices = status?.devices ?? []
  const nowMs = status?.serverTimeMs ?? Date.now()
  const [confirmCapIncrease, setConfirmCapIncrease] = useState<{
    readonly deviceId: string
    readonly name: string
    readonly cap: ExtendedCapKey
    readonly nextCaps: DeviceCapabilities
  } | null>(null)

  function handleToggleCap(
    deviceId: string,
    name: string,
    currentCaps: DeviceCapabilities,
    cap: ExtendedCapKey
  ) {
    const enabling = !currentCaps[cap]
    const nextCaps = normalizeDeviceCapabilities({
      ...currentCaps,
      [cap]: enabling
    })
    if (enabling) {
      setConfirmCapIncrease({ deviceId, name, cap, nextCaps })
      return
    }
    void runManage({
      action: 'setDeviceCapabilities',
      deviceId,
      capabilities: nextCaps
    })
  }

  return (
    <section className="hb-adapters-section" data-testid="hub-authorized-browsers">
      <h4 className="hb-adapters-section__title">{t('hub.browsersTitle')}</h4>
      {devices.length === 0 ? (
        <div className="hb-memory-empty">{t('hub.noBrowsers')}</div>
      ) : (
        <div className="hb-adapters-list">
          {devices.map((device) => {
            const deviceCaps = normalizeDeviceCapabilities(
              device.capabilities ?? {
                ...DEFAULT_DEVICE_CAPABILITIES,
                multiHost: Boolean(device.multiHost)
              }
            )
            const graceDays =
              device.graceExpiresAtMs !== undefined
                ? Math.max(0, Math.ceil((device.graceExpiresAtMs - nowMs) / 86_400_000))
                : undefined
            const effectiveMax = device.graceExpiresAtMs ?? device.maxExpiresAtMs ?? device.expiresAtMs
            const remainingDays = Math.max(0, Math.ceil((effectiveMax - nowMs) / 86_400_000))
            const showExpiryWarn = graceDays === undefined && remainingDays <= 7

            return (
              <article key={device.deviceId} className="hb-adapter-card">
                <div className="hb-adapter-card__header">
                  <div className="hb-adapter-card__title-group">
                    <span className="hb-adapter-card__name">
                      <bdi>{device.name}</bdi>
                    </span>
                    <Badge variant="neutral">{t('hub.viaRoute', { hub: device.hubName })}</Badge>
                    <Badge variant={deviceCaps.multiHost ? 'success' : 'neutral'}>
                      {t(deviceCaps.multiHost ? 'hub.multiHostOn' : 'hub.multiHostOff')}
                    </Badge>
                    {graceDays !== undefined && (
                      <Badge variant="danger" data-testid="device-grace-badge">
                        {t('hub.graceBadge', { days: graceDays })}
                      </Badge>
                    )}
                    {showExpiryWarn && (
                      <Badge variant="warning" data-testid="device-expiry-warn-badge">
                        {t('hub.expirySoonBadge', { days: remainingDays })}
                      </Badge>
                    )}
                  </div>
                  <div className="hb-adapters-toolbar__actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        handleToggleCap(device.deviceId, device.name, deviceCaps, 'multiHost')
                      }
                    >
                      {t('hub.multiHostToggle')}
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onClick={() =>
                        void runManage({
                          action: 'revokeDevice',
                          deviceId: device.deviceId
                        })
                      }
                    >
                      {t('hub.revokeBrowser')}
                    </Button>
                  </div>
                </div>
                <small className="hb-adapter-card__path">
                  ID: {device.deviceId.slice(0, 16)} ·{' '}
                  {t('lan.approved', {
                    approved: new Date(device.approvedAtMs).toLocaleDateString(),
                    expires: new Date(device.expiresAtMs).toLocaleDateString()
                  })}
                </small>
                <Disclosure summary={t('hub.extendedCapsTitle')}>
                  <div className="hb-lan-stack">
                    {EXTENDED_CAPABILITY_KEYS.map((capKey) => (
                      <label key={capKey} className="hb-lan-row">
                        <input
                          type="checkbox"
                          checked={deviceCaps[capKey]}
                          disabled={busy}
                          onChange={() =>
                            handleToggleCap(device.deviceId, device.name, deviceCaps, capKey)
                          }
                        />
                        <span>{t(CAP_LABEL_KEY[capKey])}</span>
                      </label>
                    ))}
                  </div>
                </Disclosure>
              </article>
            )
          })}
        </div>
      )}
      {confirmCapIncrease && (
        <ConfirmDialog
          title={t('hub.capIncreaseTitle')}
          confirmLabel={t('hub.capIncreaseConfirm')}
          onClose={() => setConfirmCapIncrease(null)}
          onConfirm={() => {
            const target = confirmCapIncrease
            setConfirmCapIncrease(null)
            void runManage({
              action: 'setDeviceCapabilities',
              deviceId: target.deviceId,
              capabilities: target.nextCaps
            })
          }}
        >
          <p className="hb-confirm-copy">
            {t('hub.capIncreaseDesc', {
              name: confirmCapIncrease.name,
              cap: t(CAP_LABEL_KEY[confirmCapIncrease.cap])
            })}
          </p>
        </ConfirmDialog>
      )}
    </section>
  )
}
