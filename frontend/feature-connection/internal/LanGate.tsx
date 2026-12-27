import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  connectForm, ArrowUpRightIcon,
  Banner, RetryNotice,
  Field,
  LocaleToggle,
  ServerIcon,
  ShieldIcon,
  ThemeToggle,
  useT
} from '../../design-system/index.js'
import {
  addAuthorizedRelay,
  assertRelayAuthorized,
  cancelActiveHubPairing,
  connectionService,
  RemotePausedContext, RemoteReconnectContext,
  consumePairFragmentFromLocation,
  getBrowserIdentityStorageInfo,
  isHubClient,
  isLanClient,
  isStandaloneRelayMode,
  listAuthorizedRelays,
  listStoredHubTargets,
  normalizeRelayWsUrl,
  onHubTargetsChanged,
  onRelayAllowlistChanged,
  removeAuthorizedRelay,
  removeStoredHubTarget,
  requestHubHostPicker,
  resolveHubEndpointConfig,
  selectHubTarget,
  useConnectionSnapshot,
  workbenchGrantKey,
  type PairingState
} from '../../state-connection/index.js'
import { LocalBrowser } from './LocalBrowser.js'
import './lan.css'

export const HARBORS_OFFICIAL_SITE_URL = 'https://itharbors.github.io/'

function StandaloneRelayManager() {
  const t = useT()
  const relays = listAuthorizedRelays()
  const [open, setOpen] = useState(false)
  const [urlInput, setUrlInput] = useState('')
  const [pendingOrigin, setPendingOrigin] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [cspReloadNeeded, setCspReloadNeeded] = useState(false)

  const onReview = (event: { preventDefault(): void }) => {
    event.preventDefault()
    setErrorMsg(null)
    const checked = normalizeRelayWsUrl(urlInput)
    if (!checked.ok) {
      setPendingOrigin(null)
      setErrorMsg(checked.code === 'PLAINTEXT_WS_FORBIDDEN' ? t('hub.relayPlaintextBlocked') : checked.reason)
      return
    }
    setPendingOrigin(checked.relay.origin)
  }

  const onConfirmAdd = () => {
    if (!pendingOrigin) return
    const res = addAuthorizedRelay(pendingOrigin)
    if (!res.ok) {
      setErrorMsg(res.code === 'PLAINTEXT_WS_FORBIDDEN' ? t('hub.relayPlaintextBlocked') : res.reason)
      return
    }
    setPendingOrigin(null)
    setUrlInput('')
    setErrorMsg(null)
    setCspReloadNeeded(true)
  }

  const onRemove = (origin: string) => {
    if (removeAuthorizedRelay(origin)) {
      setCspReloadNeeded(true)
    }
  }

  return (
    <div className="hb-relay-section" data-testid="standalone-relay-section">
      <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
        size="sm"
        type="button"
        data-testid="standalone-relay-toggle"
        onClick={() => setOpen((v) => !v)}
      >
        {t('hub.relayManageToggle', { count: relays.length })}
      </v-button>
      {open && (
        <section className="hb-relay-panel" data-testid="standalone-relay-manager">
          <h2>{t('hub.relayManageTitle')}</h2>
          <p className="hb-pair__desc">{t('hub.relayManageDesc')}</p>
          {cspReloadNeeded && (
            <Banner
              variant="info"
              data-testid="relay-csp-reload-hint"
              action={
                <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" type="button" onClick={() => window.location.reload()}>
                  {t('hub.relayReloadNow')}
                </v-button>
              }
            >
              {t('hub.relayCspReloadHint')}
            </Banner>
          )}
          <div className="hb-relay-list" role="list">
            {relays.length === 0 ? (
              <p className="hb-pair__desc">{t('hub.relayEmpty')}</p>
            ) : (
              relays.map((entry) => (
                <div key={entry.origin} className="hb-relay-item" role="listitem">
                  <code>{entry.origin}</code>
                  <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                    size="sm"
                    type="button"
                    data-testid={`relay-remove-${entry.origin}`}
                    onClick={() => onRemove(entry.origin)}
                  >
                    {t('hub.relayRemove')}
                  </v-button>
                </div>
              ))
            )}
          </div>
          <form ref={connectForm} className="hb-relay-form" onSubmit={onReview}>
            <Field label={t('hub.relayUrlLabel')} htmlFor="hb-relay-url-input">
              <v-input className="hb-input"
                id="hb-relay-url-input"
                value={urlInput}
                placeholder={t('hub.relayUrlPlaceholder')}
                autocomplete="off"
                oninput={(event) => {
                  setUrlInput(event.detail.value)
                  setPendingOrigin(null)
                  setErrorMsg(null)
                }}
              />
            </Field>
            {errorMsg && (
              <Banner variant="danger" data-testid="relay-input-error">
                {errorMsg}
              </Banner>
            )}
            {pendingOrigin ? (
              <div className="hb-relay-confirm" data-testid="relay-confirm-box">
                <strong>{t('hub.relayConfirmTitle')}</strong>
                <p className="hb-pair__desc">{t('hub.relayConfirmDesc', { origin: pendingOrigin })}</p>
                <div className="hb-pair__host-actions">
                  <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" type="button" onClick={() => setPendingOrigin(null)}>
                    {t('hub.backToStart')}
                  </v-button>
                  <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                    size="sm"
                    type="button"
                    data-testid="relay-add-confirm"
                    onClick={onConfirmAdd}
                  >
                    {t('hub.relayConfirmAction')}
                  </v-button>
                </div>
              </div>
            ) : (
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" type="submit" disabled={!urlInput.trim()}>
                {t('hub.relayPreviewConfirm')}
              </v-button>
            )}
          </form>
        </section>
      )}
    </div>
  )
}

function LocalGate({ children }: { readonly children: ReactNode }) {
  const conn = useConnectionSnapshot()
  const grantKey = workbenchGrantKey()

  useEffect(() => {
    if (!grantKey || !conn.needsLaunch) return
    const renew = (event: StorageEvent) => {
      if (event.key === grantKey && event.newValue) void connectionService.connect()
    }
    window.addEventListener('storage', renew)
    return () => window.removeEventListener('storage', renew)
  }, [grantKey, conn.needsLaunch])

  if (conn.needsLaunch && grantKey) return <LocalBrowser />
  return children
}

export function LanGate({
  children,
  onReset
}: {
  readonly children: ReactNode
  readonly onReset?: () => void
}) {
  if (!isLanClient()) return <LocalGate>{children}</LocalGate>
  return <DevicePairing onReset={onReset}>{children}</DevicePairing>
}

function DevicePairing({
  children,
  onReset
}: {
  readonly children: ReactNode
  readonly onReset?: () => void
}) {
  const t = useT()
  const onResetRef = useRef(onReset)
  onResetRef.current = onReset
  const [, bumpHubTargets] = useState(0)
  const [relayAuthorizedNotice, setRelayAuthorizedNotice] = useState(false)
  const hubMode = isHubClient()
  const standaloneMode = isStandaloneRelayMode()
  const cryptoAvailable = hubMode
    ? typeof globalThis.crypto?.getRandomValues === 'function'
    : location.protocol === 'https:' && window.isSecureContext && !!window.crypto?.randomUUID
  const storageInfo = hubMode ? getBrowserIdentityStorageInfo() : null
  const isInsecureLan = hubMode && storageInfo?.storage === 'insecure-lan'

  const [{ access, requesting, failed, paused, error: pairingError, versionMismatch, ended, stopped }, setPairing] =
    useState<PairingState>({})
  const [name, setName] = useState(
    () => navigator.userAgent.match(/iPhone|iPad|Android|Windows|Macintosh|Linux/i)?.[0] ?? 'Browser'
  )
  const connection = useRef<ReturnType<typeof connectionService.watchAccess> | null>(null)

  useEffect(() => {
    consumePairFragmentFromLocation()
    const unsubTargets = onHubTargetsChanged(() => bumpHubTargets((n) => n + 1))
    const unsubRelays = onRelayAllowlistChanged(() => bumpHubTargets((n) => n + 1))
    const onHashChange = () => {
      if (!location.hash.includes('pair=')) return
      consumePairFragmentFromLocation()
      bumpHubTargets((n) => n + 1)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => {
      window.removeEventListener('hashchange', onHashChange)
      unsubTargets()
      unsubRelays()
    }
  }, [])

  const hubEndpoint = hubMode ? resolveHubEndpointConfig() : null
  const savedTargets = hubMode ? listStoredHubTargets() : []
  const activeTargetKey = hubMode
    ? hubEndpoint && (hubEndpoint.mode === 'pair' || hubEndpoint.mode === 'connect') && hubEndpoint.targetNodeId
      ? `${hubEndpoint.hubWsUrl}:${hubEndpoint.mode}:${hubEndpoint.targetNodeId}:${hubEndpoint.inviteId ?? ''}`
      : ''
    : 'legacy-lan'
  const relayCheck =
    standaloneMode && activeTargetKey && hubEndpoint?.hubWsUrl
      ? assertRelayAuthorized(hubEndpoint.hubWsUrl)
      : null
  const relayBlocked = Boolean(relayCheck && !relayCheck.ok)

  useEffect(() => {
    setPairing({})
    if (!cryptoAvailable || !activeTargetKey || relayBlocked) {
      connectionService.disconnect()
      onResetRef.current?.()
      return
    }
    const session = connectionService.watchAccess(setPairing, () => onResetRef.current?.())
    connection.current = session
    const resume = () => {
      if (location.hash.includes('pair=')) {
        consumePairFragmentFromLocation()
        bumpHubTargets(n => n + 1)
        return
      }
      session.wake()
    }
    const offline = () => {
      session.sleep()
      connectionService.disconnect()
    }
    window.addEventListener('online', resume)
    window.addEventListener('offline', offline)
    window.addEventListener('pageshow', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('online', resume)
      window.removeEventListener('offline', offline)
      window.removeEventListener('pageshow', resume)
      document.removeEventListener('visibilitychange', resume)
      session.dispose()
      connection.current = null
    }
  }, [cryptoAvailable, activeTargetKey, relayBlocked])

  if (cryptoAvailable && Boolean(activeTargetKey) && !relayBlocked && !versionMismatch && access?.state === 'authorized') {
    return (
      <RemoteReconnectContext.Provider value={() => connection.current?.resume()}>
        <RemotePausedContext.Provider value={!!paused}>{children}</RemotePausedContext.Provider>
      </RemoteReconnectContext.Provider>
    )
  }

  if (standaloneMode && relayCheck && !relayCheck.ok && activeTargetKey) {
    const canAuthorize = relayCheck.code === 'RELAY_NOT_AUTHORIZED' && Boolean(relayCheck.normalizedOrigin)
    return (
      <main className="hb-pair" data-testid="relay-unauthorized-gate">
        <section className="hb-pair__panel">
          <header className="hb-pair__header">
            <ShieldIcon size={18} aria-hidden />
            <strong>Harbors</strong>
            <span>{location.host}</span>
          </header>
          <h1>{t('hub.relayBlockedTitle')}</h1>
          <div className="hb-pair__welcome">
            <Banner variant={canAuthorize ? 'warning' : 'danger'}>
              {canAuthorize
                ? t('hub.relayBlockedDesc', { origin: relayCheck.normalizedOrigin! })
                : relayCheck.code === 'PLAINTEXT_WS_FORBIDDEN'
                  ? t('hub.relayPlaintextBlocked')
                  : relayCheck.reason}
            </Banner>
            <div className="hb-pair__host-actions">
              <v-button className="hb-btn hb-btn--secondary hb-btn--md"
                type="button"
                onClick={() => {
                  if (savedTargets.length > 0) requestHubHostPicker()
                  else cancelActiveHubPairing()
                }}
              >
                {t('hub.backToStart')}
              </v-button>
              {canAuthorize && (
                <v-button className="hb-btn hb-btn--primary hb-btn--md"
                  type="button"
                  data-testid="relay-authorize-confirm"
                  onClick={() => {
                    const res = addAuthorizedRelay(relayCheck.normalizedOrigin!)
                    if (res.ok) setRelayAuthorizedNotice(true)
                  }}
                >
                  {t('hub.relayConfirmAction')}
                </v-button>
              )}
            </div>
            <StandaloneRelayManager />
          </div>
          <footer className="hb-pair__footer">
            <LocaleToggle />
            <ThemeToggle />
          </footer>
        </section>
      </main>
    )
  }

  if (hubMode && hubEndpoint?.mode === 'welcome') {
    return (
      <main className="hb-pair" data-testid="hub-welcome-gate">
        <section className="hb-pair__panel">
          <header className="hb-pair__header">
            <ShieldIcon size={18} aria-hidden />
            <strong>Harbors</strong>
            <span>{location.host}</span>
          </header>
          <h1>{t('hub.welcomeTitle')}</h1>
          {hubEndpoint.invalidRelayInvite && <Banner variant="danger">{t('hub.originMismatch')}</Banner>}
          <div className="hb-pair__welcome">
            <p className="hb-pair__desc">{t('hub.welcomeDesc')}</p>
            <Banner variant="info" data-testid="hub-cross-origin-hint">
              {t('hub.crossOriginHint')}
            </Banner>
            {standaloneMode && (
              <Banner variant="info" data-testid="hub-cross-origin-reauth">
                <strong>{t('hub.crossOriginReauthTitle')}</strong> — {t('hub.crossOriginReauthDesc')}
              </Banner>
            )}
            <a
              className="hb-btn hb-btn--primary hb-btn--md hb-pair__cta"
              href={HARBORS_OFFICIAL_SITE_URL}
              rel="noopener noreferrer"
              data-testid="hub-welcome-cta"
            >
              <span>{t('hub.welcomeCta')}</span>
              <ArrowUpRightIcon size={16} aria-hidden />
            </a>
            {standaloneMode && <StandaloneRelayManager />}
          </div>
          <footer className="hb-pair__footer">
            <LocaleToggle />
            <ThemeToggle />
          </footer>
        </section>
      </main>
    )
  }

  if (hubMode && hubEndpoint?.mode === 'pick') {
    return (
      <main className="hb-pair" data-testid="hub-host-picker-gate">
        <section className="hb-pair__panel hb-pair__panel--wide">
          <header className="hb-pair__header">
            <ShieldIcon size={18} aria-hidden />
            <strong>Harbors</strong>
            <span>{location.host}</span>
          </header>
          <h1>{t('hub.pickHostTitle')}</h1>
          <div className="hb-pair__welcome">
            <p className="hb-pair__desc">{t('hub.pickHostDesc')}</p>
            <div className="hb-pair__hosts" role="list" data-testid="hub-host-list">
              {savedTargets.map((target) => {
                const shortId = target.nodeId.slice(0, 12)
                const label = target.name || shortId
                const timeText = new Date(target.lastConnectedAtMs ?? target.pairedAtMs).toLocaleString()
                return (
                  <article
                    key={target.nodeId}
                    role="listitem"
                    className="hb-lan-card hb-pair__host-card"
                    data-testid={`hub-host-option-${shortId}`}
                  >
                    <div className="hb-lan-stack">
                      <div className="hb-pair__host-title">
                        <ServerIcon size={15} aria-hidden />
                        <strong><bdi>{label}</bdi></strong>
                        {target.name && <code>{shortId}</code>}
                      </div>
                      <small>{t('hub.lastConnected', { time: timeText })}</small>
                    </div>
                    <div className="hb-pair__host-actions">
                      <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                        size="sm"
                        onClick={() => removeStoredHubTarget(target.nodeId)}
                      >
                        {t('hub.forgetHost')}
                      </v-button>
                      <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                        size="sm"
                        onClick={() => selectHubTarget(target.nodeId)}
                      >
                        {t('hub.connectHost')}
                      </v-button>
                    </div>
                  </article>
                )
              })}
            </div>
            {standaloneMode && <StandaloneRelayManager />}
          </div>
          <footer className="hb-pair__footer">
            <a
              className="hb-pair__site-link"
              href={HARBORS_OFFICIAL_SITE_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>{t('hub.officialSite')}</span>
              <ArrowUpRightIcon size={13} aria-hidden />
            </a>
            <div className="hb-pair__toggles">
              <LocaleToggle />
              <ThemeToggle />
            </div>
          </footer>
        </section>
      </main>
    )
  }

  const pending = access?.state === 'pending'
  const targetShortId = hubEndpoint?.targetNodeId ? hubEndpoint.targetNodeId.slice(0, 12) : ''
  const targetDisplay = hubEndpoint?.targetName
    ? `${hubEndpoint.targetName} · ${targetShortId}`
    : targetShortId
  const canPickSavedHosts =
    hubMode &&
    (savedTargets.length >= 2 || (hubEndpoint?.mode === 'pair' && savedTargets.length >= 1))

  return (
    <main className="hb-pair">
      <section className="hb-pair__panel">
        <header className="hb-pair__header">
          <ShieldIcon size={18} aria-hidden />
          <strong>Harbors</strong>
          <span>{location.host}</span>
        </header>
        <h1>{t(pending ? 'lan.waiting' : 'lan.pair')}</h1>
        {hubMode && targetDisplay && (
          <div className="hb-pair__target">
            <ServerIcon size={14} aria-hidden />
            <span>{t('hub.targetHostLabel', { host: targetDisplay })}</span>
            {canPickSavedHosts && (
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => requestHubHostPicker()}>
                {t('hub.switchHost')}
              </v-button>
            )}
          </div>
        )}
        {isInsecureLan && (
          <Banner variant="warning" data-testid="hub-insecure-lan-banner">
            {t('hub.insecureLanHint')}
          </Banner>
        )}
        {standaloneMode && relayAuthorizedNotice && (
          <Banner
            variant="info"
            data-testid="relay-csp-reload-hint"
            action={
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" type="button" onClick={() => window.location.reload()}>
                {t('hub.relayReloadNow')}
              </v-button>
            }
          >
            {t('hub.relayCspReloadHint')}
          </Banner>
        )}
        {stopped ? (
          <Banner variant="warning">{t('lan.stopped')}</Banner>
        ) : !cryptoAvailable ? (
          <Banner variant="danger">{t('lan.insecure')}</Banner>
        ) : (
          <>
            {paused && <RetryNotice retry={() => connection.current?.resume()} />}
            {failed && !paused && (
              <Banner
                variant={versionMismatch ? 'danger' : 'warning'}
                data-testid={versionMismatch ? 'lan-version-mismatch-banner' : undefined}
                action={
                  <div className="hb-pair__host-actions">
                    {canPickSavedHosts ? (
                      <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => requestHubHostPicker()}>
                        {t('hub.switchHost')}
                      </v-button>
                    ) : hubMode && hubEndpoint?.targetNodeId && savedTargets.length === 1 ? (
                      <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                        size="sm"
                        onClick={() => removeStoredHubTarget(hubEndpoint.targetNodeId!)}
                      >
                        {t('hub.forgetHost')}
                      </v-button>
                    ) : null}
                    <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={() => connection.current?.resume()}>
                      {t('workbench.retry')}
                    </v-button>
                  </div>
                }
              >
                {versionMismatch ? (
                  <>
                    {t('conn.versionMismatch')}
                    {pairingError && (
                      <>
                        {' '}
                        <small>{t('conn.versionMismatchDetail', { detail: pairingError })}</small>
                      </>
                    )}
                  </>
                ) : (
                  t(storageInfo?.unavailable ? 'lan.identityUnavailable' : 'lan.unavailable')
                )}
              </Banner>
            )}
            {!access && !failed && <p role="status">{t('lan.checking')}</p>}
            {pending && (
              <div role="status">
                <p>{t('lan.verify')}</p>
                <strong className="hb-lan-code">{access.code}</strong>
                {access.expiresAtMs && (
                  <p>{t('lan.expires', { time: new Date(access.expiresAtMs).toLocaleTimeString() })}</p>
                )}
              </div>
            )}
            {access && !pending && hubMode && hubEndpoint?.mode === 'connect' ? (
              <div className="hb-pair__form">
                <Banner variant="warning">{t('lan.ended')}</Banner>
                <div className="hb-pair__host-actions">
                  {canPickSavedHosts && (
                    <v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={() => requestHubHostPicker()}>
                      {t('hub.switchHost')}
                    </v-button>
                  )}
                  {hubEndpoint.targetNodeId && (
                    <v-button className="hb-btn hb-btn--primary hb-btn--md"
                      onClick={() => removeStoredHubTarget(hubEndpoint.targetNodeId!)}
                    >
                      {t('hub.forgetHost')}
                    </v-button>
                  )}
                </div>
              </div>
            ) : access && !pending && hubMode && hubEndpoint?.mode === 'pair' && (access.state === 'expired' || access.state === 'denied') ? (
              <div
                className="hb-pair__form"
                data-testid={access.state === 'expired' ? 'hub-pair-expired' : 'hub-pair-denied'}
              >
                <Banner variant={access.state === 'denied' ? 'danger' : 'warning'}>
                  {access.state === 'denied' ? t('lan.denied') : t('hub.pairExpiredTitle')}
                </Banner>
                <p className="hb-pair__desc">
                  {access.state === 'denied' ? t('hub.pairDeniedDesc') : t('hub.pairExpiredDesc')}
                </p>
                <div className="hb-pair__host-actions">
                  {canPickSavedHosts && (
                    <v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={() => requestHubHostPicker()}>
                      {t('hub.switchHost')}
                    </v-button>
                  )}
                  <v-button className="hb-btn hb-btn--primary hb-btn--md" onClick={() => cancelActiveHubPairing()}>
                    {t('hub.backToStart')}
                  </v-button>
                </div>
              </div>
            ) : (
              access &&
              !pending && (
                <form ref={connectForm}
                  className="hb-pair__form"
                  onSubmit={(event) => {
                    event.preventDefault()
                    connection.current?.request(name)
                  }}
                >
                  {ended && <Banner variant="warning">{t('lan.ended')}</Banner>}
                  {access.state === 'denied' && <Banner variant="danger">{t('lan.denied')}</Banner>}
                  {access.state === 'expired' && <Banner variant="warning">{t('lan.expired')}</Banner>}
                  <p>{t('lan.instructions')}</p>
                  <Field label={t('lan.name')} htmlFor="hb-lan-name">
                    <v-input className="hb-input"
                      id="hb-lan-name"
                      value={name}
                      maxlength={60}
                      required
                      autocomplete="off"
                      enterkeyhint="send"
                      oninput={(event) => setName(event.detail.value)}
                    />
                  </Field>
                  <v-button className="hb-btn hb-btn--primary hb-btn--md" disabled={requesting || !name.trim() || failed} type="submit">
                    {t(requesting ? 'lan.sending' : 'lan.request')}
                  </v-button>
                </form>
              )
            )}
          </>
        )}
        <footer className="hb-pair__footer">
          <LocaleToggle />
          <ThemeToggle />
        </footer>
      </section>
    </main>
  )
}
