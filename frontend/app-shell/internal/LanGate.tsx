import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Banner, Button, Field, Input, LocaleToggle, ShieldIcon, ThemeToggle, useT
} from '../../design-system/index.js'
import {
  consumePairFragmentFromLocation,
  getIntegrityTamperedMessage,
  isHubClient,
  isLanClient,
  lanAccess,
  onIntegrityTampered,
  sharedProtocolClient
} from '../../protocol-client/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { useTerminalsStore } from '../../state-terminals/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import { watchLanAccess, type PairingState } from './lan-connection.js'
import './lan.css'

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
  const hubMode = isHubClient()
  // Isomorphic application-layer E2EE (@noble Ed25519 + X25519 + ChaCha20-Poly1305)
  // works identically over plain LAN HTTP (http://192.168.x.x) and public HTTPS!
  const cryptoAvailable = hubMode
    ? typeof globalThis.crypto?.getRandomValues === 'function'
    : location.protocol === 'https:' && window.isSecureContext && !!window.crypto?.randomUUID

  const [{ access, requesting, failed, ended, stopped }, setPairing] = useState<PairingState>({})
  const [tamperedError, setTamperedError] = useState<string | null>(() => getIntegrityTamperedMessage())
  const [name, setName] = useState(
    () => navigator.userAgent.match(/iPhone|iPad|Android|Windows|Macintosh|Linux/i)?.[0] ?? 'Browser'
  )
  const connection = useRef<ReturnType<typeof watchLanAccess> | null>(null)

  useEffect(() => {
    consumePairFragmentFromLocation()
    return onIntegrityTampered((msg) => {
      if (msg) forgetDeviceState()
      setTamperedError(msg)
    })
  }, [])

  useEffect(() => {
    if (!cryptoAvailable || tamperedError) return
    const session = watchLanAccess(sharedProtocolClient, lanAccess, setPairing, forgetDeviceState)
    connection.current = session
    const resume = () => {
      consumePairFragmentFromLocation()
      if (!document.hidden) session.resume()
    }
    const offline = () => sharedProtocolClient.disconnect()
    window.addEventListener('online', resume)
    window.addEventListener('offline', offline)
    window.addEventListener('pageshow', resume)
    window.addEventListener('hashchange', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('online', resume)
      window.removeEventListener('offline', offline)
      window.removeEventListener('pageshow', resume)
      window.removeEventListener('hashchange', resume)
      document.removeEventListener('visibilitychange', resume)
      session.dispose()
      connection.current = null
    }
  }, [cryptoAvailable, tamperedError])

  if (cryptoAvailable && !tamperedError && access?.state === 'authorized') return children
  const pending = access?.state === 'pending'
  return (
    <main className="hb-pair">
      <section className="hb-pair__panel">
        <header className="hb-pair__header">
          <ShieldIcon size={18} aria-hidden />
          <strong>Harbors</strong>
          <span>{location.host}</span>
        </header>
        <h1>{t(pending ? 'lan.waiting' : 'lan.pair')}</h1>
        {tamperedError ? (
          <Banner variant="danger">{tamperedError}</Banner>
        ) : stopped ? (
          <Banner variant="warning">{t('lan.stopped')}</Banner>
        ) : !cryptoAvailable ? (
          <Banner variant="danger">{t('lan.insecure')}</Banner>
        ) : (
          <>
            {failed && (
              <Banner
                variant="warning"
                action={
                  <Button size="sm" onClick={() => connection.current?.resume()}>
                    {t('workbench.retry')}
                  </Button>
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
            {access && !pending && (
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
