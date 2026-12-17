import { useState } from 'react'
import { Input, Modal, useT } from '../../design-system/index.js'
import type { PagePlugin } from './PluginPage.js'

export interface SearchItem {
  label: string
  context: string
  open: () => void
}

export function WorkspaceSearch({ items, pages, hosts, close, show }: {
  items: SearchItem[]
  pages: PagePlugin[]
  hosts: readonly import('../../plugin-api/index.js').TaskHost[]
  close: () => void
  show: (page: PagePlugin, id: number, host?: string) => void
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const term = query.trim().toLowerCase()
  const [index, select] = useState(0)
  const matches = items.filter(item => (item.label + ' ' + item.context).toLowerCase().includes(term))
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
      {matches.map((item, i) => <button key={i} data-selected={index === i}
        onClick={() => { close(); item.open() }}>
        <span>{item.label}</span><small>{item.context}</small>
      </button>)}
      {term && pages.map(page => {
        const Results = page.page.search
        return Results && <Results key={page.id} hosts={hosts} query={term} selected={index - matches.length}
          open={(id, host) => { close(); show(page, id, host) }} />
      })}
    </div>
    <p className="hb-search-none">{t('prefs.none')}</p>
  </Modal>
}
