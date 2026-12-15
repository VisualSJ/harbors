import { useState, type ReactNode } from 'react'
import type { SessionRecord } from '@harbor/contracts'
import { groupWorkers } from '../../agent-ui/index.js'
import { Disclosure, Input, SearchIcon, useT } from '../../design-system/index.js'
import { groupSessions } from './app-shell-helpers.js'

export function sessionsForPicker(
  sessions: readonly SessionRecord[],
  scope: { botId: string; mainSessionId: string } | { workspaceId: string }
) {
  const rows = sessions.filter((s) =>
    'botId' in scope
      ? s.sessionId === scope.mainSessionId || s.botId === scope.botId || s.createdByBotId === scope.botId
      : !s.botId && s.workspaceId === scope.workspaceId
  )
  const { agent, terminal, archived } = groupSessions(
    rows.filter((s) => !s.createdByBotId || s.management === 'archived')
  )
  const { active, finished } = groupWorkers(rows)
  const chats = [...agent, ...terminal]
  if ('botId' in scope)
    chats.sort(
      (a, b) => Number(b.sessionId === scope.mainSessionId) - Number(a.sessionId === scope.mainSessionId)
    )
  return { chats, workers: [...active, ...finished], archived }
}

type PickerRow = {
  sessionId: string
  title: string
  status?: string
  updatedAtMs?: number
  dispatchStatus?: string
  keepAlive?: boolean
  pendingApprovalCount?: number
}

export function pickerGroups<T extends PickerRow>(
  chats: readonly T[],
  workers: readonly T[],
  archived: readonly T[],
  mainId?: string
) {
  const groups = {
    'tools.waiting': [] as T[],
    'bot.mainChat': [] as T[],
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
    const state = row.status ?? ''
    if (
      row.pendingApprovalCount ||
      ['waiting_input', 'waiting_approval', 'error', 'pending', 'failed'].includes(state) ||
      ['pending', 'waiting_input', 'waiting_approval', 'failed', 'uncertain'].includes(
        row.dispatchStatus ?? ''
      )
    )
      groups['tools.waiting'].push(row)
    else if (row.sessionId === mainId) groups['bot.mainChat'].push(row)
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

export function SessionPicker<T extends PickerRow>({
  chats,
  workers,
  archived = [],
  mainId,
  activeId,
  render
}: {
  chats: readonly T[]
  workers: readonly T[]
  archived?: readonly T[]
  mainId?: string
  activeId?: string
  render: (session: T) => ReactNode
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const term = query.trim().toLowerCase()
  const groups = pickerGroups(chats, workers, archived, mainId)
  const matches = groups
    .map(({ key, rows }) => ({
      key,
      rows: term ? rows.filter((row) => row.title.toLowerCase().includes(term)) : rows
    }))
    .filter((group) => group.rows.length)
  return (
    <div className="hb-session-picker">
      <label className="hb-session-picker__search">
        <SearchIcon size={14} aria-hidden />
        <Input
          type="search"
          aria-label={t('session.search')}
          placeholder={t('session.search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <div className="hb-session-picker__list" key={term}>
        {matches.map(({ key, rows }) => {
          if (key === 'bot.mainChat') return <section key={key}>{rows.map(render)}</section>
          const title = t(key)
          if (!term && (key === 'tools.finished' || key === 'session.archived')) {
            const current = rows.some((row) => row.sessionId === activeId)
            return (
              <section key={key}>
                <Disclosure
                  key={String(current)}
                  summary={title}
                  trailing={rows.length}
                  defaultOpen={current}
                >
                  {rows.map(render)}
                </Disclosure>
              </section>
            )
          }
          return (
            <section key={key}>
              <div className="hb-session-picker__group">
                {title}
                <span className="hb-tabular">{rows.length}</span>
              </div>
              {rows.map(render)}
            </section>
          )
        })}
        {!matches.length && <p className="hb-session-picker__empty">{t('layout.noSessions')}</p>}
      </div>
    </div>
  )
}
