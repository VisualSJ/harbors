import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowUpRightIcon,
  Banner,
  Button,
  Field,
  Input,
  LocaleToggle,
  ServerIcon,
  ShieldIcon,
  ThemeToggle,
  useT
} from '../../design-system/index.js'
import {
  cancelActiveHubPairing,
  consumePairFragmentFromLocation,
  getBrowserIdentityStorageInfo,
  isHubClient,
  isLanClient,
  lanAccess,
  listStoredHubTargets,
  onHubTargetsChanged,
  removeStoredHubTarget,
  requestHubHostPicker,
  resolveHubEndpointConfig,
  selectHubTarget,
  sharedProtocolClient
} from '../../protocol-client/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { useTerminalsStore } from '../../state-terminals/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import { watchLanAccess, type PairingState } from './lan-connection.js'
import './lan.css'

export const HARBORS_OFFICIAL_SITE_URL = 'https://itharbors.github.io/'

function forgetDeviceState() {
  useAgentsStore.getState().reset()
  useBotsStore.getState().reset()
  useTerminalsStore.getState().reset()
  useWorkspacesStore.getState().reset()
}

export function LanGate({ children }: { children: ReactNode }) {
  if (!isLanClient()) return children
  return <DevicePairing>{children}</DevicePairing>
}

function DevicePairing({ children }: { children: ReactNode }) {
  const t = useT()
  const [, bumpHubTargets] = useState(0)
  const hubMode = isHubClient()
  // Isomorphic application-layer E2EE (@noble Ed25519 + X25519 + ChaCha20-Poly1305)
  // works identically over plain LAN HTTP (http://192.168.x.x) and public HTTPS!
  const cryptoAvailable = hubMode
    ? typeof globalThis.crypto?.getRandomValues === 'function'
    : location.protocol === 'https:' && window.isSecureContext && !!window.crypto?.randomUUID
  const storageInfo = hubMode ? getBrowserIdentityStorageInfo() : null
  const isInsecureLan = hubMode && storageInfo?.storage === 'insecure-lan'

  const [{ access, requesting, failed, ended, stopped }, setPairing] = useState<PairingState>({})
  const [name, setName] = useState(
    () => navigator.userAgent.match(/iPhone|iPad|Android|Windows|Macintosh|Linux/i)?.[0] ?? 'Browser'
  )
  const connection = useRef<ReturnType<typeof watchLanAccess> | null>(null)

  useEffect(() => {
    consumePairFragmentFromLocation()
    const unsubTargets = onHubTargetsChanged(() => bumpHubTargets((n) => n + 1))
    const onHashChange = () => {
      // Ignore normal workbench route hashes (#/project/..., #/bot/..., #/plugin/...)
      // so browser back/forward never triggers pairing re-checks or disconnects.
      if (!location.hash.includes('pair=')) return
      consumePairFragmentFromLocation()
      bumpHubTargets((n) => n + 1)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => {
      window.removeEventListener('hashchange', onHashChange)
      unsubTargets()
    }
  }, [])

  const hubEndpoint = hubMode ? resolveHubEndpointConfig() : null
  const savedTargets = hubMode ? listStoredHubTargets() : []
  const activeTargetKey = hubMode
    ? hubEndpoint && (hubEndpoint.mode === 'pair' || hubEndpoint.mode === 'connect') && hubEndpoint.targetNodeId
      ? `${hubEndpoint.mode}:${hubEndpoint.targetNodeId}:${hubEndpoint.inviteId ?? ''}`
      : ''
    : 'legacy-lan'

  useEffect(() => {
    setPairing({})
    if (!cryptoAvailable || !activeTargetKey) {
      sharedProtocolClient.disconnect()
      forgetDeviceState()
      return
    }
    const session = watchLanAccess(sharedProtocolClient, lanAccess, setPairing, forgetDeviceState)
    connection.current = session
    const resume = () => {
      if (location.hash.includes('pair=')) consumePairFragmentFromLocation()
      if (!document.hidden) session.resume()
    }
    const offline = () => sharedProtocolClient.disconnect()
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
  }, [cryptoAvailable, activeTargetKey])

  if (cryptoAvailable && Boolean(activeTargetKey) && access?.state === 'authorized') {
    return children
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
          <div className="hb-pair__welcome">
            <p className="hb-pair__desc">{t('hub.welcomeDesc')}</p>
            <Banner variant="info" data-testid="hub-cross-origin-hint">
              {t('hub.crossOriginHint')}
            </Banner>
            <a
              className="hb-btn hb-btn--primary hb-btn--md hb-pair__cta"
              href={HARBORS_OFFICIAL_SITE_URL}
              rel="noopener noreferrer"
              data-testid="hub-welcome-cta"
            >
              <span>{t('hub.welcomeCta')}</span>
              <ArrowUpRightIcon size={16} aria-hidden />
            </a>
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
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => removeStoredHubTarget(target.nodeId)}
                      >
                        {t('hub.forgetHost')}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => selectHubTarget(target.nodeId)}
                      >
                        {t('hub.connectHost')}
                      </Button>
                    </div>
                  </article>
                )
              })}
            </div>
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
              <Button size="sm" variant="ghost" onClick={() => requestHubHostPicker()}>
                {t('hub.switchHost')}
              </Button>
            )}
          </div>
        )}
        {isInsecureLan && (
          <Banner variant="warning" data-testid="hub-insecure-lan-banner">
            {t('hub.insecureLanHint')}
          </Banner>
        )}
        {stopped ? (
          <Banner variant="warning">{t('lan.stopped')}</Banner>
        ) : !cryptoAvailable ? (
          <Banner variant="danger">{t('lan.insecure')}</Banner>
        ) : (
          <>
            {failed && (
              <Banner
                variant="warning"
                action={
                  <div className="hb-pair__host-actions">
                    {canPickSavedHosts ? (
                      <Button size="sm" variant="ghost" onClick={() => requestHubHostPicker()}>
                        {t('hub.switchHost')}
                      </Button>
                    ) : hubMode && hubEndpoint?.targetNodeId && savedTargets.length === 1 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => removeStoredHubTarget(hubEndpoint.targetNodeId!)}
                      >
                        {t('hub.forgetHost')}
                      </Button>
                    ) : null}
                    <Button size="sm" onClick={() => connection.current?.resume()}>
                      {t('workbench.retry')}
                    </Button>
                  </div>
                }
              >
                {t('lan.unavailable')}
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
                    <Button variant="secondary" onClick={() => requestHubHostPicker()}>
                      {t('hub.switchHost')}
                    </Button>
                  )}
                  {hubEndpoint.targetNodeId && (
                    <Button
                      variant="primary"
                      onClick={() => removeStoredHubTarget(hubEndpoint.targetNodeId!)}
                    >
                      {t('hub.forgetHost')}
                    </Button>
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
                    <Button variant="secondary" onClick={() => requestHubHostPicker()}>
                      {t('hub.switchHost')}
                    </Button>
                  )}
                  <Button variant="primary" onClick={() => cancelActiveHubPairing()}>
                    {t('hub.backToStart')}
                  </Button>
                </div>
              </div>
            ) : (
              access &&
              !pending && (
                <form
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
                    <Input
                      id="hb-lan-name"
                      value={name}
                      maxLength={60}
                      required
                      autoComplete="off"
                      enterKeyHint="send"
                      onChange={(event) => setName(event.target.value)}
                    />
                  </Field>
                  <Button disabled={requesting || !name.trim() || failed} type="submit" variant="primary">
                    {t(requesting ? 'lan.sending' : 'lan.request')}
                  </Button>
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
