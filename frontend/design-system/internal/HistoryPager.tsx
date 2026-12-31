import { useLayoutEffect, useRef, type RefObject } from 'react'
import { Banner } from './Banner.js'

import { useT } from './i18n.js'

interface PageInfo {
  readonly loading: boolean
  readonly loadingOlder: boolean
  readonly hasOlder: boolean
  readonly error: string | null
  readonly olderFailed?: boolean
  readonly incomplete: boolean
}

interface Props {
  readonly page?: PageInfo
  readonly onEarlier: () => Promise<void>
  readonly onRetry: () => void
  readonly viewport: RefObject<HTMLElement | null>
  readonly visible?: boolean
  readonly followsTail?: () => boolean
  readonly unpin?: () => void
  readonly hideLiveError?: boolean
}

// Keep the first visible row anchored across a prepend, even when output
// also arrives below it. A split first row can itself grow upwards.
export function HistoryPager({
  page,
  onEarlier,
  onRetry,
  viewport,
  visible = true,
  followsTail,
  unpin,
  hideLiveError = false
}: Props) {
  const t = useT()
  const anchor = useRef<{ fill: boolean; row?: HTMLElement; bottom: number; height: number; top: number } | null>(null)
  const fills = useRef(0)
  const generation = useRef(0)
  const busy = !!page?.loadingOlder || !!page?.loading
  const load = (fill = false) => {
    const el = viewport.current
    if (!el?.clientHeight || !visible || !page?.hasOlder || busy || anchor.current) return
    const top = el.getBoundingClientRect().top
    const row = Array.from(el.querySelectorAll<HTMLElement>('[data-history-row]'))
      .find(item => item.getBoundingClientRect().bottom >= top)
    anchor.current = { fill, row, bottom: row?.getBoundingClientRect().bottom ?? 0, height: el.scrollHeight, top: el.scrollTop }
    if (fill) fills.current++
    else {
      fills.current = 0
      unpin?.()
    }
    const ticket = ++generation.current
    void onEarlier().finally(() => {
      // A second consumer may already have requested this page.
      requestAnimationFrame(() => { if (ticket === generation.current) restore() })
    })
  }
  function restore() {
    const el = viewport.current
    const prior = anchor.current
    if (!prior || !el || !el.clientHeight) return
    anchor.current = null
    generation.current++
    // Sending or jumping to latest supersedes an outstanding prepend.
    // Conversely, a reader may leave the bottom during an automatic fill.
    if (prior.fill ? (followsTail?.() ?? true) : followsTail?.()) {
      el.scrollTop = el.scrollHeight
      return
    }
    el.scrollTop = prior.row && el.contains(prior.row)
      ? el.scrollTop + prior.row.getBoundingClientRect().bottom - prior.bottom
      : prior.top + el.scrollHeight - prior.height
  }
  useLayoutEffect(() => () => {
    generation.current++
    anchor.current = null
  }, [])
  useLayoutEffect(() => {
    if (visible && !busy) restore()
  }, [page, visible, busy])
  useLayoutEffect(() => {
    const el = viewport.current
    if (!visible || !page?.hasOlder) fills.current = 0
    if (!el || !visible || !page?.hasOlder || busy || page.error || page.olderFailed) return
    let previous = el.scrollTop
    function scroll() {
      const next = el!.scrollTop
      if (next <= 12 && next < previous) load()
      previous = next
    }
    el.addEventListener('scroll', scroll, { passive: true })
    // A short feed cannot emit an upward scroll. Measure after layout and
    // again on resize, including when a hidden pane becomes measurable.
    let frame: number | undefined
    function measure() {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (!el!.clientHeight) return
        if (el!.scrollHeight > el!.clientHeight) fills.current = 0
        else if (fills.current < 3) load(true)
      })
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(el)
    measure()
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      observer?.disconnect()
      el.removeEventListener('scroll', scroll)
    }
  }, [viewport, visible, page, busy, onEarlier])

  if (!page || (page.loading && !page.hasOlder)) return <div role="status" className="hb-history-state">{t('history.loading')}</div>
  const showTopError = Boolean(page.error && (!hideLiveError || page.olderFailed))
  return <>
    {showTopError && <Banner variant="warning" action={<v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={onRetry}>
      {t('workbench.retry')}
    </v-button>}>{t('history.failed')} {page.error}</Banner>}
    {page.incomplete && <Banner variant="warning">{t('history.incomplete')}</Banner>}
    {page.hasOlder && (
      <div className="hb-history-state">
        <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={busy} onClick={() => load()}>
          {t(busy ? 'history.loading' : 'history.earlier')}
        </v-button>
      </div>
    )}
  </>
}

export function PastApprovals({ entries }: {
  entries: readonly { requestId: string; title: string; status: 'allowed' | 'denied' | 'pending' }[]
}) {
  const t = useT()
  if (!entries.length) return null
  return (
    <details className="hb-history-approvals">
      <summary>{t('history.approvals', { count: entries.length })}</summary>
      {entries.map(entry => <p key={entry.requestId}>{entry.title} · {t(`history.${entry.status}`)}</p>)}
    </details>
  )
}
