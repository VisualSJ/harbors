import { useEffect, useRef, useState } from 'react'
import { bindSearch, HostLabel, Modal, StatusDot, useT, type HostBadgeMeta } from '../../design-system/index.js'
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
  const inputRef = useRef<HTMLElementTagNameMap['v-input']>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const matches = items
    .filter(item =>
      (item.label + ' ' + item.context + ' ' + (item.hostBadge?.name ?? ''))
        .toLowerCase()
        .includes(term)
    )
    .sort((a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)))

  const latest = useRef({ matches, close, show, pages })
  latest.current = { matches, close, show, pages }
  useEffect(() => {
    const input = inputRef.current!
    const search = bindSearch(input, resultsRef.current!, {
      onQuery: setQuery,
      onOpenChange(open, reason) {
        if (!open && reason === 'escape') latest.current.close('dismiss')
      },
      onSelect(_value, row) {
        const current = latest.current
        const { page, id, host, index } = row.dataset
        if (page && id) {
          const plugin = current.pages.find(p => p.id === page)
          if (!plugin) return
          current.close('select')
          current.show(plugin, id, host)
        } else {
          const item = current.matches[Number(index)]
          if (!item) return
          current.close('select')
          item.open()
        }
      }
    })
    search.open()
    const reopen = () => search.open()
    input.addEventListener('focus', reopen)
    return () => {
      input.removeEventListener('focus', reopen)
      search.dispose()
    }
  }, [])

  const pageMatchesNode = term
    ? pages.map(page => {
        const Results = page.page.search
        return Results && (
          <Results
            key={page.id}
            hosts={hosts}
            query={term}
            page={page.id}
          />
        )
      })
    : null
  const loadingHosts = hostStatuses.filter(h => h.state === 'loading')
  const offlineHosts = hostStatuses.filter(h => h.state === 'offline')
  return <Modal open restoreFocus={false} title={t('tools.search')} onClose={() => close('dismiss')} className="hb-workspace-search">
    <v-input className="hb-input" type="search" aria-label={t('tools.search')} placeholder={t('tools.search')} value={query}
      ref={inputRef} />
    <div ref={resultsRef} className="hb-search-results">
      {prioritizePages && pageMatchesNode}
      {matches.map((item, i) => <div key={i} data-value={JSON.stringify([term, i, item.context, item.label])} data-index={i}>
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
      </div>)}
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
