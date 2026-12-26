import { useEffect, useRef, useState } from 'react'
import { Banner, LocaleToggle, ShieldIcon, ThemeToggle, useT } from '../../design-system/index.js'
import { authorizeLocalBrowser, connectionService } from '../../state-connection/index.js'

type Access = Awaited<ReturnType<typeof authorizeLocalBrowser>> | 'checking' | 'waiting'

export function LocalBrowser() {
  const t = useT()
  const [access, setAccess] = useState<Access>('checking')
  const [code, setCode] = useState('')
  const pending = useRef<AbortController | null>(null)

  async function request(confirm: boolean) {
    const controller = new AbortController()
    pending.current?.abort()
    pending.current = controller
    const number = crypto.getRandomValues(new Uint32Array(1))[0]! % 1000000
    const value = confirm ? String(number).padStart(6, '0') : undefined
    setCode(value ?? '')
    setAccess(confirm ? 'waiting' : 'checking')
    const result = await authorizeLocalBrowser(controller.signal, value).catch(() => 'unavailable' as const)
    if (controller.signal.aborted) return
    if (result === 'approved') void connectionService.connect()
    else setAccess(result)
  }

  useEffect(() => {
    void request(false)
    return () => pending.current?.abort()
  }, [])

  return (
    <main className="hb-pair">
      <section className="hb-pair__panel">
        <header className="hb-pair__header">
          <ShieldIcon size={18} aria-hidden />
          <strong>Harbors</strong>
          <span>{location.host}</span>
        </header>
        <h1>{t('conn.localTitle')}</h1>
        {access === 'checking' ? <p role="status">{t('conn.connecting')}</p>
          : access === 'waiting' ? (
            <div role="status">
              <p>{t('conn.localCheck')}</p>
              <strong className="hb-lan-code">{code}</strong>
            </div>
          ) : (
            <div className="hb-pair__form">
              <p>{t('conn.localHint')}</p>
              {access === 'denied' && <Banner variant="warning">{t('conn.localDenied')}</Banner>}
              {access === 'busy' && <Banner variant="warning">{t('conn.localBusy')}</Banner>}
              {access === 'unavailable' && <Banner variant="warning">{t('conn.launch')}</Banner>}
              <v-button className="hb-btn hb-btn--primary hb-btn--md" onClick={() => void request(true)}>{t('conn.localApprove')}</v-button>
            </div>
          )}
        <footer className="hb-pair__footer"><LocaleToggle /><ThemeToggle /></footer>
      </section>
    </main>
  )
}
