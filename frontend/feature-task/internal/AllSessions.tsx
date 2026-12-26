import { useState } from 'react'
import { EmptyState, SearchIcon, SessionKindIcon, useI18n } from '../../design-system/index.js'
import type { TaskLinkedSessionOption } from './task-view.js'

type Row = TaskLinkedSessionOption
const pageSize = 80

export function AllSessions({ sessions, hostName, offline, open }: {
  sessions: readonly Row[]
  hostName: (host: string) => string
  offline: (host: string) => boolean
  open: (id: string) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const [filters, setFilters] = useState({
    query: '', host: '', bot: '', project: '', state: '', archive: '', limit: pageSize
  })
  const change = (patch: Partial<typeof filters>) => setFilters(prev => ({ ...prev, limit: pageSize, ...patch }))
  const labels = {
    running: l('运行中', 'Running'), waiting_input: l('待输入', 'Waiting for input'),
    waiting_approval: l('待审批', 'Waiting for approval'), error: l('出错', 'Error'),
    idle: l('空闲', 'Idle'), dormant: l('休眠', 'Dormant'), exited: l('已结束', 'Exited')
  }
  const state = (s: Row) => s.dormant ? 'dormant' : s.mirror.state
  const host = (s: Row) => s.host || 'local'
  const context = (s: Row) => [
    hostName(s.host), s.project?.name, s.bot?.name, !s.project && !s.bot && s.scopeName,
    s.agentKind, offline(s.host) && l('离线', 'Offline')
  ].filter(Boolean).join(' · ')
  const query = filters.query.trim().toLowerCase()
  const matches = sessions.filter(s =>
    (!filters.host || host(s) === filters.host) &&
    (!filters.bot || s.bot?.id === filters.bot) &&
    (!filters.project || s.project?.id === filters.project) &&
    (!filters.state || state(s) === filters.state) &&
    (!filters.archive || Boolean(s.archived) === (filters.archive === 'archived')) &&
    (!query || [s.title, context(s), s.id].some(v => v.toLowerCase().includes(query)))
  )
  const hosts = new Map(sessions.map(s => [host(s), hostName(s.host)]))
  const owners = (key: 'bot' | 'project') => {
    const options = new Map<string, string>()
    for (const s of sessions) {
      const owner = s[key]
      if (owner && (!filters.host || host(s) === filters.host)) {
        options.set(owner.id, hosts.size > 1 ? owner.name + ' · ' + hostName(s.host) : owner.name)
      }
    }
    return options
  }
  function filter(key: 'host' | 'bot' | 'project' | 'state' | 'archive', label: string, items: Map<string, string>) {
    if (!items.size && !filters[key]) return null
    return <v-select className="hb-select hb-select--pill" aria-label={label} value={filters[key] || '*'}
      options={[{ value: '*', label }, ...Array.from(items, ([value, label]) => ({ value, label }))]}
      onchange={({ detail: { value } }) => change({
        ...(key === 'host' ? { project: '', bot: '' } : {}),
        [key]: value === '*' ? '' : value
      })} />
  }
  return (
    <section className="task-archive task-session-list" aria-label={l('全部会话', 'All sessions')}>
      <div className="task-archive__filters">
        <div className="task-search task-archive__search">
          <SearchIcon size={14} aria-hidden />
          <v-input type="search" aria-label={l('搜索全部会话', 'Search all sessions')}
            placeholder={l('搜索会话、Bot、项目或主机…', 'Search sessions, bots, projects or hosts…')}
            value={filters.query} oninput={e => change({ query: e.detail.value })} />
        </div>
        <div className="task-archive__filter-pills">
          {filter('host', l('全部主机', 'All hosts'), hosts)}
          {filter('bot', l('全部 Bot', 'All bots'), owners('bot'))}
          {filter('project', l('全部项目', 'All projects'), owners('project'))}
          {filter('state', l('全部状态', 'All states'), new Map(Object.entries(labels)))}
          {filter('archive', l('归档状态', 'Archive status'), new Map([
            ['active', l('未归档', 'Unarchived')], ['archived', l('已归档', 'Archived')]
          ]))}
        </div>
      </div>
      {!matches.length ? <EmptyState title={l('没有匹配的会话', 'No matching sessions')} /> :
        <div className="task-archive__list">
          {matches.slice(0, filters.limit).map(s => (
            <v-button className="task-archive__row task-session-list__row" type="button" key={s.id}
              disabled={offline(s.host) && !s.archived} onClick={() => open(s.id)}>
              <SessionKindIcon kind={s.kind} size={16} />
              <span className="task-session-list__text">
                <span>{s.title}</span>
                <small>{context(s)}</small>
              </span>
              <span className="task-archive__arch-pill">
                {s.archived ? l('已归档', 'Archived') : labels[state(s)]}
              </span>
            </v-button>
          ))}
        </div>}
      {filters.limit < matches.length && <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={() => change({ limit: filters.limit + pageSize })}>
        {l('加载更多', 'Load more')} ({matches.length - filters.limit})
      </v-button>}
    </section>
  )
}
