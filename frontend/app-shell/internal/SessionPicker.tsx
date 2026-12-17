import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { SessionRecord } from '@harbor/contracts'
import { groupWorkers } from '../../agent-ui/index.js'
import { Button, SegmentedControl, Disclosure, Input, SearchIcon, useT } from '../../design-system/index.js'
import { groupSessions } from './app-shell-helpers.js'

export function sessionsForPicker(
  sessions: readonly SessionRecord[],
  scope: { botId: string } | { workspaceId: string }
) {
  const rows = sessions.filter((s) =>
    'botId' in scope
      ? s.botId === scope.botId || s.createdByBotId === scope.botId
      : !s.botId && s.workspaceId === scope.workspaceId
  )
  const { agent, terminal, archived } = groupSessions(
    rows.filter((s) => !s.createdByBotId || s.management === 'archived')
  )
  const { active, finished } = groupWorkers(rows)
  const chats = [...agent, ...terminal]
  return { chats, workers: [...active, ...finished], archived }
}

type PickerRow = {
  createdBySessionId?: string | null
  createdByBotId?: string | null
  sessionKind?: string
  agentMode?: string
  execution?: SessionRecord['execution']
  sessionId: string
  title: string
  status?: string
  updatedAtMs?: number
  dispatchStatus?: string
  keepAlive?: boolean
  interaction?: SessionRecord['interaction']
  pendingApprovalCount?: number
}

export function pickerGroups<T extends PickerRow>(
  chats: readonly T[],
  workers: readonly T[],
  archived: readonly T[],
) {
  const groups = {
    'tools.waiting': [] as T[],
    'tools.running': [] as T[],
    'tools.recent': [] as T[],
    'tools.finished': [] as T[],
    'session.archived': [...archived]
  }
  const assigned = new Set(archived.map((row) => row.sessionId))
  const workerIds = new Set(workers.map((row) => row.sessionId))
  for (const row of [...chats, ...workers]) {
    if (assigned.has(row.sessionId)) continue
    assigned.add(row.sessionId)
    const state = row.execution?.status ?? row.status ?? ''
    if (
      row.interaction || row.execution?.pendingApprovalCount || row.pendingApprovalCount ||
      ['waiting_input', 'waiting_approval', 'error', 'pending', 'failed'].includes(state) ||
      ['pending', 'waiting_input', 'waiting_approval', 'failed', 'uncertain'].includes(
        row.dispatchStatus ?? ''
      )
    )
      groups['tools.waiting'].push(row)
    else if (state === 'running' || row.dispatchStatus === 'running') groups['tools.running'].push(row)
    else if (
      state === 'exited' ||
      (workerIds.has(row.sessionId) &&
        !row.keepAlive &&
        (row.dispatchStatus
          ? ['completed', 'interrupted'].includes(row.dispatchStatus)
          : state === 'dormant'))
    )
      groups['tools.finished'].push(row)
    else groups['tools.recent'].push(row)
  }
  return (Object.keys(groups) as (keyof typeof groups)[]).map((key) => ({
    key,
    rows: groups[key].sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
  }))
}

type Filter = 'all' | 'sessions' | 'workers' | 'pty'
export type PickerState = { query?: string; filter?: Filter; scroll?: number; expanded?: Record<string, boolean> }

export function SessionPicker<T extends PickerRow>({
  chats, workers, archived = [], activeId, render, name, bot, memory
}: {
  chats: readonly T[]
  workers: readonly T[]
  archived?: readonly T[]
  activeId?: string
  name?: string
  bot?: boolean
  memory?: PickerState
  render: (session: T) => ReactNode
}) {
  const t = useT()
  const [query, setQuery] = useState(memory?.query ?? '')
  const [filter, setFilter] = useState<Filter>(memory?.filter ?? 'all')
  const [expanded, setExpanded] = useState(memory?.expanded ?? {})
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = memory?.scroll ?? 0
  }, [memory])
  function change(text: string, next: Filter) {
    setQuery(text)
    setFilter(next)
    if (memory) Object.assign(memory, { query: text, filter: next, scroll: 0 })
    if (list.current) list.current.scrollTop = 0
  }
  const term = query.trim().toLowerCase()
  const workerIds = new Set(workers.map(row => row.sessionId))
  function matches(row: T) {
    const worker = row.createdByBotId || workerIds.has(row.sessionId)
    const terminal = row.sessionKind === 'terminal' || (!row.sessionKind && row.agentMode === 'pty')
    return (!term || row.title.toLowerCase().includes(term)) &&
      (filter === 'all' || (worker ? filter === 'workers' : terminal ? filter === 'pty' : filter === 'sessions'))
  }
  const groups = pickerGroups(chats.filter(matches), workers.filter(matches), archived.filter(matches))
  const nested = new Map<string, T[]>()
  if (bot && !term && filter === 'all') {
    const parents = new Set(groups.filter(group => group.key !== 'tools.finished' && group.key !== 'session.archived')
      .flatMap(group => group.rows.filter(row => !workerIds.has(row.sessionId)).map(row => row.sessionId)))
    for (const group of groups) {
      if (group.key === 'tools.waiting' || group.key === 'session.archived') continue
      group.rows = group.rows.filter(row => {
        const parent = row.createdBySessionId
        if (!parent || !workerIds.has(row.sessionId) || !parents.has(parent)) return true
        const children = nested.get(parent) ?? []
        children.push(row)
        nested.set(parent, children)
        return false
      })
    }
  }
  function disclosure(key: string, title: string, rows: T[], initial: boolean) {
    const current = rows.some(row => row.sessionId === activeId)
    return <Disclosure summary={title} trailing={rows.length}
      open={expanded[key] ?? (initial || current)}
      onOpenChange={open => {
        const next = { ...expanded, [key]: open }
        setExpanded(next)
        if (memory) memory.expanded = next
      }}>{rows.map(render)}</Disclosure>
  }
  const prompt = name ? t('tools.scopeSearch', { name }) : t('session.search')
  return <div className="hb-session-picker">
    <label className="hb-session-picker__search">
      <SearchIcon size={14} aria-hidden />
      <Input type="search" aria-label={prompt} placeholder={prompt} value={query}
        onChange={e => change(e.target.value, filter)} />
    </label>
    <SegmentedControl<Filter> size="sm" fullWidth ariaLabel={t('tools.sessions')}
      value={filter} onChange={next => change(query, next)}
      options={[
        {value: 'all', label: t('tools.all')},
        {value: 'sessions', label: t('tools.sessions')},
        {value: 'workers', label: 'Workers'},
        ...(!bot ? [{value: 'pty' as const, label: t('nav.terminal')}] : [])
      ]} />
    <div className="hb-session-picker__list" ref={list}
      onScroll={e => { if (memory) memory.scroll = e.currentTarget.scrollTop }}>
      {groups.map(({key, rows}) => {
        if (!rows.length) return null
        if (!term && (key === 'tools.finished' || key === 'session.archived')) {
          return <section key={key}>{disclosure(key, t(key), rows, false)}</section>
        }
        return <section key={key}>
          <div className="hb-session-picker__group">{t(key)}<span>{rows.length}</span></div>
          {rows.map(row => {
            const children = nested.get(row.sessionId)
            return <div key={row.sessionId}>
              {render(row)}
              {children && <div className="hb-worker-children">
                {disclosure('parent:' + row.sessionId, 'Workers', children, true)}
              </div>}
            </div>
          })}
        </section>
      })}
      {!groups.some(group => group.rows.length) && <div className="hb-session-picker__empty">
        <p>{t('layout.noSessions')}</p>
        {(term || filter !== 'all') && <Button size="sm" onClick={() => change('', 'all')}>{t('tools.clear')}</Button>}
      </div>}
    </div>
  </div>
}
