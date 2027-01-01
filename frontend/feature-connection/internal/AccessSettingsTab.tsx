import { CurrentConnection, Networks } from './ConnectionOverview.js'
import {
  HUB_SECRET_MIN_LENGTH,
  OFFICIAL_HUB_URL,
  officialBrowserOrigin,
  type HubStatus,
  type DaemonAutostartResult,
  type HubUpstreamStatus,
  type HubVisibility
} from '@harbor/contracts'
import { useEffect, useRef, useState } from 'react'
import {
  Badge,
  Banner,
  ConfirmDialog,
  CopyButton,
  Disclosure,
  Field,
  PlusIcon,
  useT
} from '../../design-system/index.js'
import {
  browserStunConsent,
  setBrowserStunConsent,
  connectionService,
  type ConnectionSnapshot,
  type HubStatusController
} from '../../state-connection/index.js'
import { describeHubLinkState } from './connection-helpers.js'
import { PairQrCard } from './PairQrCard.js'

export function DaemonAutostartSection({
  conn,
  host = '',
  onBusyChange
}: {
  readonly conn: ConnectionSnapshot
  readonly host?: string
  readonly onBusyChange?: (busy: boolean) => void
}) {
  const t = useT()
  const connected = conn.state === 'connected'
  const connBusy =
    conn.state === 'connecting' ||
    conn.state === 'authenticating' ||
    conn.state === 'reconnecting'
  const isFatalConnError = Boolean(
    conn.revoked ||
      conn.authFailed ||
      conn.versionMismatch ||
      conn.compatError ||
      conn.state === 'revoked' ||
      conn.state === 'auth_failed'
  )
  const connBadgeVariant: 'success' | 'warning' | 'danger' | 'neutral' =
    connected
      ? 'success'
      : isFatalConnError
        ? 'danger'
        : conn.state === 'unknown'
          ? 'neutral'
          : 'warning'
  const connBadgeLabel =
    connected
      ? t('conn.connected')
      : conn.state === 'reconnecting'
        ? t('conn.reconnecting')
        : connBusy
          ? t('conn.connecting')
          : conn.state === 'host_offline'
            ? t('conn.hostOffline')
            : conn.state === 'revoked'
              ? t('conn.revoked')
              : conn.state === 'auth_failed'
                ? t('conn.authFailed')
                : conn.state === 'error'
                  ? t('conn.error')
                  : conn.state === 'unknown'
                    ? t('conn.unknown')
                    : t('conn.disconnected')
  const connHintKey =
    conn.state === 'revoked'
      ? 'conn.revokedHint'
      : conn.state === 'host_offline'
        ? 'conn.hostOfflineHint'
        : conn.state === 'auth_failed'
          ? 'conn.authFailedHint'
          : conn.state === 'unknown'
            ? 'conn.unknownHint'
            : conn.needsLaunch
              ? 'conn.launch'
              : 'conn.retrying'

  const [autostart, setAutostart] = useState<DaemonAutostartResult | null>(null)
  const [autostartBusy, setAutostartBusy] = useState(false)
  const [autostartError, setAutostartError] = useState('')
  const mountedRef = useRef(true)
  const seqRef = useRef(0)
  const hostRef = useRef(host)
  hostRef.current = host

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    onBusyChange?.(autostartBusy)
  }, [autostartBusy, onBusyChange])

  useEffect(() => {
    const reqId = ++seqRef.current
    const targetHost = host
    setAutostartBusy(false)
    setAutostartError('')
    if (!connected) {
      setAutostart(null)
      return
    }
    setAutostart(null)
    void connectionService.autostart('status', targetHost).then((res) => {
      if (!mountedRef.current || reqId !== seqRef.current || hostRef.current !== targetHost) return
      if (res.ok) {
        setAutostart(res.value)
        setAutostartError('')
      } else {
        setAutostartError(res.error.message)
      }
    })
  }, [connected, host])

  async function toggleAutostart() {
    if (!autostart?.supported || autostartBusy) return
    const targetHost = host
    const nextAction = autostart.enabled ? 'disable' : 'enable'
    const reqId = ++seqRef.current
    setAutostartBusy(true)
    setAutostartError('')
    try {
      const res = await connectionService.autostart(nextAction, targetHost)
      if (!mountedRef.current || reqId !== seqRef.current || hostRef.current !== targetHost) return
      if (res.ok) setAutostart(res.value)
      else setAutostartError(res.error.message)
    } finally {
      if (mountedRef.current && reqId === seqRef.current && hostRef.current === targetHost) {
        setAutostartBusy(false)
      }
    }
  }

  return (
    <section className="hb-pref-section">
      <div className="hb-lan-row">
        <strong>{t('conn.local')}</strong>
        <Badge variant={connBadgeVariant} data-testid="connection-state-badge">
          {connBadgeLabel}
        </Badge>
        {!connected && !connBusy && !conn.revoked && conn.state !== 'revoked' && (
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
            size="sm"
            onClick={() =>
              void connectionService.connect({
                manual: true,
                reconnecting: Boolean(conn.serverInfo)
              })
            }
          >
            {t('conn.reconnect')}
          </v-button>
        )}
      </div>
      {!connected && !connBusy && (
        conn.versionMismatch ? (
          <Banner variant="danger" data-testid="connection-version-mismatch-banner">
            {t('conn.versionMismatch')}
            {conn.error && (
              <>
                {' '}
                <small>{t('conn.versionMismatchDetail', { detail: conn.error })}</small>
              </>
            )}
          </Banner>
        ) : (
          <Banner variant={connBadgeVariant === 'danger' ? 'danger' : 'warning'}>
            {t(connHintKey)}
          </Banner>
        )
      )}
      {connected && (
        <div className="hb-lan-card hb-lan-row" data-autostart-card="true">
          <div className="hb-lan-stack">
            <strong>{t('conn.autostart.label')}</strong>
            <small>
              {autostart && !autostart.supported
                ? t('conn.autostart.unsupported')
                : t('conn.autostart.hint')}
            </small>
            {autostart?.servicePath && <small><code>{autostart.servicePath}</code></small>}
          </div>
          {autostart && (
            <Badge
              variant={
                autostart.state === 'error'
                  ? 'danger'
                  : autostart.state === 'unknown'
                    ? 'neutral'
                    : autostart.enabled
                      ? 'success'
                      : 'neutral'
              }
              data-testid="autostart-state-badge"
            >
              {autostart.state === 'error'
                ? t('conn.autostart.error')
                : autostart.state === 'unknown'
                  ? t('conn.autostart.unknown')
                  : t(autostart.enabled ? 'conn.autostart.enabled' : 'conn.autostart.disabled')}
            </Badge>
          )}
          {autostart?.supported && (
            <v-button className={`hb-btn hb-btn--${autostart.enabled ? 'secondary' : 'primary'} hb-btn--sm`}
              size="sm"
              disabled={autostartBusy}
              onClick={() => void toggleAutostart()}
            >
              {t(autostart.enabled ? 'conn.autostart.disable' : 'conn.autostart.enable')}
            </v-button>
          )}
        </div>
      )}
      {autostartError && <Banner variant="danger">{autostartError}</Banner>}
      {(autostart?.lastError || autostart?.reason) && autostart.supported && (
        <Banner variant={autostart.state === 'error' ? 'danger' : 'warning'}>
          {autostart.lastError || autostart.reason}
        </Banner>
      )}
    </section>
  )
}

function BrowserStun({ enabled, busy }: { enabled: boolean; busy: boolean }) {
  const t = useT()
  const [failed, setFailed] = useState(false)
  const allowed = browserStunConsent()
  if (!enabled && !allowed) return null
  return (
    <>
      <p className="hb-pref-card__desc">{t('hub.stunSession')}</p>
      <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy}
        onClick={() => {
          if (!setBrowserStunConsent(!allowed)) {
            setFailed(true)
            return
          }
          window.alert(t('hub.stunReload'))
          window.location.reload()
        }}>
        {t(allowed ? 'hub.stunRevoke' : 'hub.stunAllow')}
      </v-button>
      {failed && <Banner variant="danger">{t('hub.stunFailed')}</Banner>}
    </>
  )
}

function DirectDetails({ diagnostics }: { diagnostics: NonNullable<HubStatus['directDiagnostics']> }) {
  const t = useT()
  const { attempts, hostProvider, browserProvider, lastFailure } = diagnostics
  const providers = ['Cloudflare', 'Twilio', 'Google']
  const failure = {
    timeout: 'hub.stunTimeout', negotiation: 'hub.stunNegotiation',
    disconnected: 'hub.stunDisconnected', delivery: 'hub.stunDelivery'
  } as const
  return (
    <div className="hb-pref-card__desc" data-testid="direct-diagnostics">
      {Number.isSafeInteger(attempts) && <div>{t('hub.directAttempts', { count: attempts })}</div>}
      {hostProvider && providers.includes(hostProvider) && <div>{t('hub.stunHost', { provider: hostProvider })}</div>}
      {browserProvider && providers.includes(browserProvider) && <div>{t('hub.stunBrowser', { provider: browserProvider })}</div>}
      {lastFailure && Object.hasOwn(failure, lastFailure) && <div>{t(failure[lastFailure])}</div>}
    </div>
  )
}

export function AccessSettingsTab({
  conn,
  children,
  unified = false,
  showAccess = true,
  remote = false,
  controller,
  host = '',
  onReviewPendingSas,
  onStateChange
}: {
  readonly conn: ConnectionSnapshot
  readonly children?: React.ReactNode
  readonly unified?: boolean
  readonly showAccess?: boolean
  readonly remote?: boolean
  readonly controller: HubStatusController
  readonly host?: string
  readonly onReviewPendingSas?: () => void
  readonly onStateChange?: (dirty: boolean, busy: boolean) => void
}) {
  const t = useT()
  const { status, activeInvite, error, busy, runManage, refreshInvite } = controller
  const browserEnabled = showAccess && (status?.accessEnabled?.device ?? true)
  const [directFailure, setDirectFailure] = useState(false)
  const deviceIp = status?.inviteHosts?.device
  const missingIp = Boolean(deviceIp && !status?.lanInterfaces?.some(i => i.address === deviceIp))
  const directSeq = useRef(0)
  const [editing, setEditing] = useState<string>()
  const [addingHub, setAddingHub] = useState(false)
  const [hubName, setHubName] = useState('')
  const [hubUrl, setHubUrl] = useState('')
  const [hubSecret, setHubSecret] = useState('')
  const [hubVis, setHubVis] = useState<HubVisibility>('paired_only')
  const [confirmRemoveHub, setConfirmRemoveHub] = useState<HubUpstreamStatus | null>(null)
  const [pairWebDraft, setPairWebDraft] = useState('')
  const [pairWebSaved, setPairWebSaved] = useState(false)
  const mountedRef = useRef(true)
  const hostRef = useRef(host)
  hostRef.current = host

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    directSeq.current++
    setDirectFailure(false)
    setPairWebSaved(false)
    setConfirmRemoveHub(null)
  }, [host])

  const savedPairWebUrl = status?.pairWebBaseUrl ?? ''
  useEffect(() => {
    setPairWebDraft(savedPairWebUrl)
  }, [host, savedPairWebUrl])

  const pairWebDirty = Boolean(status) && pairWebDraft.trim() !== savedPairWebUrl.trim()
  useEffect(() => {
    onStateChange?.(pairWebDirty, busy)
  }, [pairWebDirty, busy, onStateChange])

  const cleanSecret = hubSecret.trim()
  const original = status?.upstreams.find(u => u.hubId === editing)
  const privateHub = !!cleanSecret || !!(original && !original.isPublic)
  const needsSecret = !!(original && !original.isPublic && original.url !== hubUrl.trim() && !cleanSecret)
  const secretTooShort = cleanSecret.length > 0 && cleanSecret.length < HUB_SECRET_MIN_LENGTH
  const pendingCount = onReviewPendingSas ? status?.pending.length ?? 0 : 0

  async function handleSavePairWeb(nextUrl: string | null) {
    const targetHost = host
    setPairWebSaved(false)
    const ok = await runManage({
      action: 'setPairWebBaseUrl',
      url: nextUrl
    })
    if (!mountedRef.current || hostRef.current !== targetHost) return
    if (ok) {
      if (nextUrl === null) setPairWebDraft('')
      setPairWebSaved(true)
    }
  }

  async function handleAddHub() {
    if (!hubName.trim() || !hubUrl.trim() || secretTooShort || needsSecret) return
    const targetHost = host
    const ok = await runManage({
      ...(editing ? {action:'updateUpstream' as const, hubId:editing} : {action:'addUpstream' as const}),
      name: hubName.trim(),
      url: hubUrl.trim(),
      ...(cleanSecret ? { secret: cleanSecret } : {}),
      visibility: privateHub ? hubVis : 'paired_only'
    })
    if (!mountedRef.current || hostRef.current !== targetHost) return
    if (ok) {
      setHubName('')
      setHubUrl('')
      setHubSecret('')
      setHubVis('paired_only')
      setEditing(undefined)
      setAddingHub(false)
    }
  }

  const lanCard = (
      <article className="hb-pref-card" data-testid="hub-lan-card">
        <div className="hb-pref-card__header">
          <div className="hb-pref-card__title-group">
            <span className="hb-pref-card__title">{t('hub.lanTitle')}</span>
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
          <v-button className={`hb-btn hb-btn--${status?.allowLan ? 'secondary' : 'primary'} hb-btn--sm`}
            size="sm"
            disabled={busy || !status || status.lanLinkState === 'unknown' ||
              (!status.allowLan && !!status.accessEnabled && !status.accessEnabled.node && !status.accessEnabled.device)}
            onClick={() => void runManage({ action: 'setLan', enabled: !status?.allowLan })}
          >
            {t(status?.allowLan ? 'hub.lanDisable' : 'hub.lanEnable')}
          </v-button>
        </div>
        <p className="hb-pref-card__desc">{t('hub.lanDesc')}</p>
        {status?.lanLastError && !status.allowLan && (
          <small className="hb-pref-card__desc">{status.lanLastError}</small>
        )}

      </article>
  )
  const website = (
      <article className="hb-pref-card" data-testid="hub-pair-web-card">
        <div className="hb-pref-card__header">
          <div className="hb-pref-card__title-group">
            <span className="hb-pref-card__title">{t('hub.pairWebTitle')}</span>
            {pairWebSaved && !pairWebDirty && (
              <span className="hb-pref-saved-status" role="status" data-testid="pair-web-saved">
                {t('common.saved')}
              </span>
            )}
          </div>
        </div>
        <p className="hb-pref-card__desc">{t('hub.pairWebDesc')}</p>
        <div className="hb-pref-card__header">
          <v-input className="hb-input"
            value={pairWebDraft}
            placeholder={t('hub.pairWebPlaceholder')}
            oninput={(e) => {
              setPairWebDraft(e.detail.value)
              setPairWebSaved(false)
            }}
            data-testid="hub-pair-web-input"
          />
          <v-button className="hb-btn hb-btn--primary hb-btn--sm"
            size="sm"
            disabled={busy || !status || !pairWebDirty}
            onClick={() => void handleSavePairWeb(pairWebDraft.trim() || null)}
          >
            {t('hub.pairWebSave')}
          </v-button>
          {status?.pairWebBaseUrl && (
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
              size="sm"
              disabled={busy}
              onClick={() => void handleSavePairWeb(null)}
            >
              {t('hub.pairWebClear')}
            </v-button>
          )}
        </div>
      </article>

  )
  const localAdmin = !host && !remote && status?.canEnableDirect === true
  const officialBrowser = !host && remote && !conn.endpointKind && status?.officialUrl === OFFICIAL_HUB_URL &&
    (status.connectionPath === 'official' || status.connectionPath === 'p2p' || status.connectionPath === 'p2p-lan') &&
    /^[a-f0-9]{64}$/.test(status.nodeId) && window.location.origin === officialBrowserOrigin(status.nodeId)
  function changeDirect(enabled: boolean, publicStun = false) {
    if (busy || (publicStun && !localAdmin)) return
    const target = host
    const seq = ++directSeq.current
    setDirectFailure(false)
    void runManage({ action: 'setDirect', enabled, ...(publicStun && { publicStun: true }) }).then(ok => {
      if (mountedRef.current && directSeq.current === seq && hostRef.current === target) setDirectFailure(!ok)
    })
  }

  const official = (
      <article className="hb-pref-card" data-testid="hub-official-card">
        <div className="hb-pref-card__header">
          <div className="hb-pref-card__title-group">
            <span className="hb-pref-card__title">{t('hub.officialTitle')}</span>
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
          <v-button className={`hb-btn hb-btn--${status?.allowOfficial ? 'secondary' : 'primary'} hb-btn--sm`}
            size="sm"
            disabled={busy || !status}
            onClick={() =>
              void runManage({ action: 'setOfficial', enabled: !status?.allowOfficial })
            }
          >
            {t(status?.allowOfficial ? 'hub.officialDisable' : 'hub.officialEnable')}
          </v-button>
        </div>
        <p className="hb-pref-card__desc">{t('hub.officialDesc')}</p>
        <div className="hb-pref-card__meta">{status?.officialUrl ?? 'wss://relay.itharbors.com/ws'}</div>

        {browserEnabled && status?.allowOfficial && status.directEnabled !== undefined && (
          <div className="hb-pref-card__meta">
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy || (!status.directEnabled && status.canEnableDirect !== true)}
              onClick={() => changeDirect(!status.directEnabled)}>
              {t(status.directEnabled ? 'hub.directOff' : 'hub.directOn')}
            </v-button>
            <p className="hb-pref-card__desc">{t('hub.directHint')}</p>
            {typeof status.publicStunEnabled === 'boolean' && (localAdmin || officialBrowser) && (
              <>
                <p className="hb-pref-card__desc">{t('hub.stunPrivacy')}</p>
                {localAdmin && (status.publicStunEnabled
                  ? <p className="hb-pref-card__desc">{t('hub.stunEnabled')}</p>
                  : <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy}
                      onClick={() => changeDirect(true, true)}>
                      {t(status.directEnabled ? 'hub.stunEnable' : 'hub.stunEnableBoth')}
                    </v-button>)}
                {officialBrowser && <BrowserStun key={status.nodeId} enabled={status.directEnabled && status.publicStunEnabled} busy={busy} />}
              </>
            )}
            {!host && status.directDiagnostics && <DirectDetails diagnostics={status.directDiagnostics} />}
            {directFailure && <Banner variant="danger">{t('hub.directFailed')}</Banner>}
          </div>
        )}
        {browserEnabled && status?.allowOfficial && status.officialWebUrl && (
          <div className="hb-pref-card__meta">
            {t('hub.browserAddress')} <span style={{ overflowWrap: 'anywhere' }}>{status.officialWebUrl}</span>
            <CopyButton text={status.officialWebUrl} />
          </div>
        )}
        {status?.allowOfficial && status.officialLastError && !status.officialOnline && (
          <small className="hb-pref-card__desc">{status.officialLastError}</small>
        )}

        {!unified && browserEnabled && status?.allowOfficial && status.officialOnline && (
          <>
            {(activeInvite?.hubId === 'official' ? activeInvite.url : status.officialInviteUrl) ? (
              <PairQrCard
                url={
                  activeInvite?.hubId === 'official'
                    ? activeInvite.url
                    : status.officialInviteUrl!
                }
                expiresAtMs={
                  activeInvite?.hubId === 'official'
                    ? activeInvite.expiresAtMs
                    : status.officialInviteExpiresAtMs
                }
                serverTimeMs={
                  activeInvite?.hubId === 'official'
                    ? activeInvite.serverTimeMs
                    : status.serverTimeMs
                }
                warning={
                  activeInvite?.hubId === 'official'
                    ? activeInvite.pairWebWarning
                    : status.pairWebUrlWarning
                }
                busy={busy}
                onRefresh={() => refreshInvite('official')}
              />
            ) : null}
            <div className="hb-pref-card__header">
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void runManage({ action: 'createInvite', hubId: 'official', kind: 'device' })
                }
              >
                {(activeInvite?.hubId === 'official' ? activeInvite.url : status.officialInviteUrl)
                  ? t('hub.refreshInvite')
                  : t('hub.generateInvite')}
              </v-button>
            </div>
          </>
        )}
      </article>

  )
  const custom = (
      <section className="hb-pref-section" data-testid="hub-upstreams-section">
        <div className="hb-pref-card__header">
          <div>
            <h4 className="hb-pref-section__title">{t('hub.upstreamsTitle')}</h4>
            <p>{t('hub.upstreamsDesc')}</p>
          </div>
          <v-button className={`hb-btn hb-btn--${addingHub ? 'secondary' : 'primary'} hb-btn--sm`}
            size="sm"
            disabled={busy}
            onClick={() => {
              setEditing(undefined)
              setHubName('')
              setHubUrl('')
              setHubSecret('')
              setHubVis('paired_only')
              setAddingHub(v => !v)
            }}
          >
            <PlusIcon size={14} aria-hidden />
            {t('hub.addHub')}
          </v-button>
        </div>

        {addingHub && (
          <div className="hb-pref-card" data-testid="hub-add-form">
            <div className="hb-settings-grid">
              <Field label={t('hub.hubName')} htmlFor="hb-new-hub-name">
                <v-input className="hb-input"
                  id="hb-new-hub-name"
                  value={hubName}
                  placeholder="Home NAS / Cloud Hub"
                  oninput={(e) => setHubName(e.detail.value)}
                />
              </Field>
              <Field label={t('hub.hubUrl')} htmlFor="hb-new-hub-url">
                <v-input className="hb-input"
                  id="hb-new-hub-url"
                  value={hubUrl}
                  placeholder="wss://hub.example.com/ws"
                  oninput={(e) => setHubUrl(e.detail.value)}
                />
              </Field>
              <Field label={t('hub.hubSecret')} htmlFor="hb-new-hub-secret">
                <v-input className="hb-input"
                  id="hb-new-hub-secret"
                  type="password"
                  value={hubSecret}
                  placeholder={t('hub.hubSecretPlaceholder')}
                  aria-invalid={secretTooShort ? 'true' : undefined}
                  oninput={(e) => setHubSecret(e.detail.value)}
                />
              </Field>
              <Field label={t('hub.visibility')} htmlFor="hb-new-hub-vis">
                <v-select className="hb-select hb-select--default"
                  id="hb-new-hub-vis"
                  value={privateHub ? hubVis : 'paired_only'}
                  disabled={!privateHub}
                  onchange={({ detail: { value: v } }) => setHubVis(v as HubVisibility)}
                  options={[
                    { value: 'paired_only', label: t('hub.visPaired') },
                    { value: 'discoverable', label: t('hub.visDiscoverable') }
                  ]}
                />
              </Field>
            </div>
            {needsSecret && <Banner variant="warning">{t('hub.replaceSecret')}</Banner>}
            {secretTooShort && (
              <p
                className="hb-pref-validation-error"
                role="alert"
                data-testid="hub-secret-length-error"
              >
                {t('hub.hubSecretTooShort', { min: HUB_SECRET_MIN_LENGTH })}
              </p>
            )}
            <div className="hb-pref-card__actions">
              <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                size="sm"
                disabled={busy || !hubName.trim() || !hubUrl.trim() || secretTooShort || needsSecret}
                onClick={() => void handleAddHub()}
              >
                {t('hub.saveHub')}
              </v-button>
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => setAddingHub(false)}>
                {t('common.cancel')}
              </v-button>
            </div>
          </div>
        )}

        {!unified && browserEnabled && activeInvite && activeInvite.hubId !== 'lan' && activeInvite.hubId !== 'official' && (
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
          <div className="hb-pref-empty">{t('hub.noUpstreams')}</div>
        ) : (
          <div className="hb-pref-section">
            {status?.upstreams.map((u) => (
              <article key={u.hubId} className="hb-pref-card" data-hub-id={u.hubId}>
                <div className="hb-pref-card__header">
                  <div className="hb-pref-card__title-group">
                    <span className="hb-pref-card__title">{u.name}</span>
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
                        <Badge
                          variant={badge.variant}
                          data-testid={`hub-upstream-state-${u.hubId}`}
                        >
                          {badge.label}
                        </Badge>
                      )
                    })()}
                    <Badge variant="neutral">
                      {u.isPublic
                        ? t('hub.publicModeBadge')
                        : t(
                            u.visibility === 'discoverable'
                              ? 'hub.visDiscoverable'
                              : 'hub.visPaired'
                          )}
                    </Badge>
                  </div>
                  <div className="hb-pref-card__actions">
                    <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={busy || addingHub}
                      onClick={() => {
                        setEditing(u.hubId)
                        setHubName(u.name)
                        setHubUrl(u.url)
                        setHubSecret('')
                        setHubVis(u.visibility)
                        setAddingHub(true)
                      }}>{t('hub.edit')}</v-button>
                    {!unified && browserEnabled && u.online && u.enabled && (
                      <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runManage({ action: 'createInvite', hubId: u.hubId })}
                      >
                        {t('hub.remoteInvite')}
                      </v-button>
                    )}
                    <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                      size="sm"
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
                    </v-button>
                    <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                      size="sm"
                      disabled={busy}
                      data-testid={`hub-upstream-remove-${u.hubId}`}
                      onClick={() => setConfirmRemoveHub(u)}
                    >
                      {t('hub.remove')}
                    </v-button>
                  </div>
                </div>
                <div className="hb-pref-card__meta">{u.url}</div>
                {u.lastError && !u.online && u.enabled && (
                  <small className="hb-pref-card__desc">{u.lastError}</small>
                )}
              </article>
            ))}
          </div>
        )}

        {confirmRemoveHub && (
          <ConfirmDialog
            title={t('hub.confirmRemoveTitle')}
            confirmLabel={t('hub.remove')}
            onClose={() => setConfirmRemoveHub(null)}
            onConfirm={() => {
              const target = confirmRemoveHub
              setConfirmRemoveHub(null)
              void runManage({ action: 'removeUpstream', hubId: target.hubId })
            }}
          >
            <p className="hb-confirm-copy">
              {t('hub.confirmRemoveDesc', { name: confirmRemoveHub.name, url: confirmRemoveHub.url })}
            </p>
          </ConfirmDialog>
        )}
      </section>
  )

  return (
    <div className="hb-pref-form">
      {pendingCount > 0 && (
        <Banner
          variant="warning"
          data-testid="hub-pending-sas-banner"
          action={
            onReviewPendingSas ? (
              <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" onClick={onReviewPendingSas}>
                {t('hub.pendingBannerAction')}
              </v-button>
            ) : undefined
          }
        >
          {t('hub.pendingBannerNotice', { count: pendingCount })}
        </Banner>
      )}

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

      {!unified && browserEnabled && status?.allowLan && !missingIp && (
        <article className="hb-pref-card" data-testid="browser-pairing">
            {(activeInvite?.hubId === 'lan' ? activeInvite.url : status.lanInviteUrl) ? (
              <PairQrCard
                url={activeInvite?.hubId === 'lan' ? activeInvite.url : status.lanInviteUrl!}
                expiresAtMs={
                  activeInvite?.hubId === 'lan'
                    ? activeInvite.expiresAtMs
                    : status.lanInviteExpiresAtMs
                }
                serverTimeMs={
                  activeInvite?.hubId === 'lan' ? activeInvite.serverTimeMs : status.serverTimeMs
                }
                busy={busy}
                onRefresh={() => refreshInvite('lan')}
              />
            ) : null}
            <div className="hb-pref-card__header">
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                disabled={busy}
                onClick={() => void runManage({ action: 'createInvite', hubId: 'lan', kind: 'device' })}
              >
                {(activeInvite?.hubId === 'lan' ? activeInvite.url : status.lanInviteUrl)
                  ? t('hub.refreshInvite')
                  : t('hub.generateInvite')}
              </v-button>
            </div>
        </article>
      )}
      {unified ? <Networks controller={controller} official={official} custom={custom} website={website}
        current={!host && <CurrentConnection diagnostics={status?.directDiagnostics} path={status?.connectionPath} />} /> :
        <>
          <div hidden={!showAccess}>{children}</div>
          <Disclosure summary={t('hub.sharedNetwork')} variant="card">
            <div className="hb-pref-form">{lanCard}{website}{official}{custom}</div>
          </Disclosure>
        </>}
    </div>
  )
}

export { AccessSettingsTab as HubGatewaySection }
