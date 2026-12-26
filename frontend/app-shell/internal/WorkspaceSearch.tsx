import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { HostLabel, Input, Modal, StatusDot, useT, type HostBadgeMeta } from '../../design-system/index.js'
import type { PagePlugin } from './PluginPage.js'

export interface SearchItem {
  label: string
  context: string
  hostBadge?: HostBadgeMeta
  priority?: boolean
  open: () => void
}

export interface SearchHostStatus {
  readonly id: string
  readonly name: string
  readonly state: 'loading' | 'offline'
}

export function WorkspaceSearch({
  items,
  pages,
  hosts,
  hostStatuses = [],
  prioritizePages = false,
  close,
  show
}: {
  items: SearchItem[]
  pages: PagePlugin[]
  hosts: readonly import('../../plugin-api/index.js').PeerHost[]
  hostStatuses?: readonly SearchHostStatus[]
  prioritizePages?: boolean
  close: (reason: 'dismiss' | 'select') => void
  show: (page: PagePlugin, id: string, host?: string) => void
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const term = query.trim().toLowerCase()
  const [index, select] = useState(0)
  const resultsRef = useRef<HTMLDivElement>(null)
  const matches = items
    .filter(item =>
      (item.label + ' ' + item.context + ' ' + (item.hostBadge?.name ?? ''))
        .toLowerCase()
        .includes(term)
    )
    .sort((a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)))

  const syncSelectedDom = useCallback((activeIdx: number) => {
    const container = resultsRef.current
    if (!container) return
    const buttons = container.querySelectorAll<HTMLButtonElement>('button')
    const clamped = buttons.length > 0 ? Math.min(Math.max(0, activeIdx), buttons.length - 1) : 0
    buttons.forEach((btn, idx) => {
      if (idx === clamped) btn.setAttribute('data-selected', 'true')
      else btn.removeAttribute('data-selected')
    })
  }, [])

  useLayoutEffect(() => {
    syncSelectedDom(index)
    const container = resultsRef.current
    if (!container || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => syncSelectedDom(index))
    observer.observe(container, { childList: true })
    return () => observer.disconnect()
  }, [index, term, prioritizePages, matches.length, syncSelectedDom])

  const pageMatchesNode = term
    ? pages.map(page => {
        const Results = page.page.search
        return Results && (
          <Results
            key={page.id}
            hosts={hosts}
            query={term}
            selected={-1}
            open={(id, host) => { close('select'); show(page, id, host) }}
          />
        )
      })
    : null
  const loadingHosts = hostStatuses.filter(h => h.state === 'loading')
  const offlineHosts = hostStatuses.filter(h => h.state === 'offline')
  return <Modal open title={t('tools.search')} onClose={() => close('dismiss')} className="hb-workspace-search">
    <Input autoFocus type="search" aria-label={t('tools.search')} placeholder={t('tools.search')} value={query}
      onChange={e => { setQuery(e.target.value); select(0) }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        const results = resultsRef.current?.querySelectorAll<HTMLButtonElement>('button')
        if (!results?.length) return
        const clamped = Math.min(Math.max(0, index), results.length - 1)
        if (e.key === 'Enter') results[clamped]?.click()
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
        e.preventDefault()
        const next = (clamped + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length
        select(next)
        results[next]?.scrollIntoView({block:'nearest'})
      }} />
    <div ref={resultsRef} className="hb-search-results">
      {prioritizePages && pageMatchesNode}
      {matches.map((item, i) => <button key={i} data-selected={!prioritizePages && index === i ? true : undefined}
        onClick={() => { close('select'); item.open() }}>
        <span>{item.label}</span>
        <small>{item.context}</small>
        {item.hostBadge ? (
          <HostLabel
            name={item.hostBadge.name}
            title={item.hostBadge.name}
            tone={item.hostBadge.tone}
            offline={item.hostBadge.offline}
          />
        ) : null}
      </button>)}
      {!prioritizePages && pageMatchesNode}
    </div>
    {matches.length === 0 && !term ? <p className="hb-search-none">{t('prefs.none')}</p> : null}
    {loadingHosts.length === 0 && matches.length === 0 && term ? <p className="hb-search-none">{t('prefs.none')}</p> : null}
    {hostStatuses.length > 0 && (
      <div className="hb-search-status" role="status">
        {loadingHosts.map(host => (
          <span key={'l:' + host.id} className="hb-search-status__item">
            <StatusDot tone="running" pulse />
            {t('search.hostLoading', { name: host.name })}
          </span>
        ))}
        {offlineHosts.map(host => (
          <span key={'o:' + host.id} className="hb-search-status__item">
            <StatusDot tone="muted" />
            {t('search.hostOffline', { name: host.name })}
          </span>
        ))}
      </div>
    )}
  </Modal>
}
