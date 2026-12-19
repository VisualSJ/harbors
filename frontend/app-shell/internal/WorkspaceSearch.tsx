import { useState } from 'react'
import { Input, Modal, StatusDot, useT } from '../../design-system/index.js'
import type { PagePlugin } from './PluginPage.js'

export interface SearchItem {
  label: string
  context: string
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
  close: () => void
  show: (page: PagePlugin, id: string, host?: string) => void
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const term = query.trim().toLowerCase()
  const [index, select] = useState(0)
  const matches = items
    .filter(item => (item.label + ' ' + item.context).toLowerCase().includes(term))
    .sort((a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)))
  const pageMatchesNode = term
    ? pages.map(page => {
        const Results = page.page.search
        return Results && (
          <Results
            key={page.id}
            hosts={hosts}
            query={term}
            selected={prioritizePages ? index : index - matches.length}
            open={(id, host) => { close(); show(page, id, host) }}
          />
        )
      })
    : null
  const loadingHosts = hostStatuses.filter(h => h.state === 'loading')
  const offlineHosts = hostStatuses.filter(h => h.state === 'offline')
  return <Modal open title={t('tools.search')} onClose={close} className="hb-workspace-search">
    <Input autoFocus type="search" aria-label={t('tools.search')} placeholder={t('tools.search')} value={query}
      onChange={e => { setQuery(e.target.value); select(0) }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        const results = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('.hb-search-results button')
        if (!results?.length) return
        if (e.key === 'Enter') results[index]?.click()
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
        e.preventDefault()
        const next = (index + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length
        select(next)
        results[next]?.scrollIntoView({block:'nearest'})
      }} />
    <div className="hb-search-results">
      {prioritizePages && pageMatchesNode}
      {matches.map((item, i) => <button key={i} data-selected={index === i}
        onClick={() => { close(); item.open() }}>
        <span>{item.label}</span><small>{item.context}</small>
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
