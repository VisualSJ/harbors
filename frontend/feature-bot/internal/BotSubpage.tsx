import { SubpageLeaveContext } from '../../plugin-api/index.js'
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useOverlayHistory, useT, useUnloadProtection } from '../../design-system/index.js'

interface Props {
  title: string
  back: string
  leading?: ReactNode
  dirty: boolean
  busy: boolean
  close: () => void
  children: ReactNode
}

/** A child of the current workbench location. Keep its parent mounted for Back. */
export function BotSubpage({ title, back, leading, dirty, busy, close, children }: Props) {
  const t = useT()
  const page = useRef<HTMLDivElement>(null)
  const [confirm, setConfirm] = useState(false)
  const guard = useContext(SubpageLeaveContext)
  const destination = useRef<(() => void) | null>(null)
  function leave(resume?: () => void) {
    if (busy) return false
    if (dirty) {
      destination.current = resume ?? null
      setConfirm(true)
      return false
    }
    close()
    return true
  }
  useOverlayHistory(true, () => leave())
  useEffect(() => {
    const opener = document.activeElement
    page.current?.focus({ preventScroll: true })
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  useLayoutEffect(() => {
    if (!guard) return
    guard.current = leave
    return () => { guard.current = null }
  }, [guard, dirty, busy, close])
  useEffect(() => {
    if (!dirty) setConfirm(false)
  }, [dirty])
  useUnloadProtection(dirty || busy)
  return <div className="hb-bot-page" ref={page} tabIndex={-1} role="region" aria-label={title}>
    <div className="hb-dock-bar" data-focused="true">
      {leading && <div className="hb-dock-bar__leading">{leading}</div>}
      <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={busy} onClick={() => leave()}>← {back}</v-button>
      <span className="hb-dock-bar__divider" aria-hidden="true" />
      <div className="hb-dock-header"><span className="hb-dock-header__title" title={title}>{title}</span></div>
    </div>
    {confirm && <div className="hb-bot-page__guard" role="alert">
      <span>{t('prefs.confirmDiscard')}</span>
      <v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={() => setConfirm(false)}>{t('prefs.keepEditing')}</v-button>
      <v-button className="hb-btn hb-btn--danger hb-btn--md" disabled={busy} onClick={() => {
        const next = destination.current
        close()
        if (next) requestAnimationFrame(() => next())
      }}>{t('prefs.discard')}</v-button>
    </div>}
    <div className="hb-bot-page__scroll"><div className="hb-bot-page__content">{children}</div></div>
  </div>
}
