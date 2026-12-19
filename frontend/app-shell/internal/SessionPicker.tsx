import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { SessionRecord } from '@harbor/contracts'
import { groupWorkers } from '../../agent-ui/index.js'
import { Button, Disclosure, Input, SearchIcon, useT } from '../../design-system/index.js'
import { delegationOrigin, groupSessions } from './app-shell-helpers.js'

export function sessionsForPicker(
  sessions: readonly SessionRecord[],
  scope: { botId: string } | { workspaceId: string },
  localNodeId?: string
) {
  const rows = sessions.filter((s) =>
    !s.sideOfSessionId &&
    ('botId' in scope
      ? s.botId === scope.botId || delegationOrigin(s, localNodeId)?.parentBotId === scope.botId
      : !s.botId && s.workspaceId === scope.workspaceId)
  )
  const { agent, terminal, archived } = groupSessions(
    rows.filter((s) => (!s.createdByBotId && !s.delegatedFrom) || s.management === 'archived')
  )
  const { active, finished } = groupWorkers(rows)
  const chats = [...agent, ...terminal]
  return { chats, workers: [...active, ...finished], archived }
}

export const OLDER_IDLE_MS = 24 * 60 * 60 * 1000
const COMPLETED_INITIAL_LIMIT = 5
const COMPLETED_PAGE_STEP = 8

type PickerRow = {
  createdBySessionId?: string | null
  createdByBotId?: string | null
  delegatedFrom?: SessionRecord['delegatedFrom']
  sessionKind?: string
  runtimeKind?: string
  agentMode?: string
  execution?: SessionRecord['execution']
  sessionId: string
  title: string
  status?: string
  updatedAtMs?: number
  dispatchStatus?: string
  keepAlive?: boolean
  pendingApprovalCount?: number
}

function isTerminalRow(row: PickerRow): boolean {
  if (row.createdByBotId || row.delegatedFrom) return false
  if (row.sessionKind === 'terminal') return true
  if (row.sessionKind === 'agent') return false
  return row.runtimeKind === 'pty' || row.agentMode === 'none'
}

function needsAttention(row: PickerRow): boolean {
  const state = row.execution?.status ?? row.status ?? ''
  return Boolean(
    row.execution?.pendingApprovalCount ||
      row.pendingApprovalCount ||
      ['waiting_input', 'waiting_approval', 'error', 'pending', 'failed'].includes(state) ||
      ['pending', 'waiting_input', 'waiting_approval', 'failed', 'uncertain'].includes(
        row.dispatchStatus ?? ''
      )
  )
}

export function isWorkerActive(row: PickerRow, activeId?: string): boolean {
  if (activeId && row.sessionId === activeId) return true
  if (needsAttention(row)) return true
  const state = row.execution?.status ?? row.status ?? ''
  return state === 'running' || row.dispatchStatus === 'running'
}

export interface PickerGroupOptions {
  readonly activeId?: string
  readonly nowMs?: number
  readonly activeParentIds?: ReadonlySet<string>
}

export function pickerGroups<T extends PickerRow>(
  chats: readonly T[],
  workers: readonly T[],
  archived: readonly T[],
  pinnedOrder?: readonly string[],
  options?: PickerGroupOptions
) {
  const nowMs = options?.nowMs ?? Date.now()
  const activeId = options?.activeId
  const activeParentIds = options?.activeParentIds
  const pinnedSet = new Set(pinnedOrder ?? [])
  const groups = {
    'tools.waiting': [] as T[],
    'tools.sessions': [] as T[],
    'nav.terminal': [] as T[],
    'tools.older': [] as T[],
    'tools.completedDelegations': [] as T[],
    'session.archived': [...archived]
  }
  const assigned = new Set(archived.map((row) => row.sessionId))
  const workerIds = new Set(workers.map((row) => row.sessionId))
  for (const row of [...chats, ...workers]) {
    if (assigned.has(row.sessionId)) continue
    assigned.add(row.sessionId)
    const state = row.execution?.status ?? row.status ?? ''
    const isWorker = Boolean(row.createdByBotId || row.delegatedFrom || workerIds.has(row.sessionId))
    if (needsAttention(row)) {
      groups['tools.waiting'].push(row)
    } else if (isTerminalRow(row)) {
      groups['nav.terminal'].push(row)
    } else if (isWorker) {
      if (isWorkerActive(row, activeId)) {
        groups['tools.sessions'].push(row)
      } else {
        groups['tools.completedDelegations'].push(row)
      }
    } else {
      const keepRecent =
        pinnedSet.has(row.sessionId) ||
        row.sessionId === activeId ||
        Boolean(activeParentIds?.has(row.sessionId)) ||
        state === 'running' ||
        row.updatedAtMs === undefined ||
        nowMs - row.updatedAtMs < OLDER_IDLE_MS
      if (keepRecent) {
        groups['tools.sessions'].push(row)
      } else {
        groups['tools.older'].push(row)
      }
    }
  }
  const pinIndex = new Map((pinnedOrder ?? []).map((id, i) => [id, i]))
  const sortRows = (rows: T[]) =>
    rows.sort((a, b) => {
      const pa = pinIndex.get(a.sessionId)
      const pb = pinIndex.get(b.sessionId)
      if (pa !== undefined || pb !== undefined) {
        if (pa === undefined) return 1
        if (pb === undefined) return -1
        return pa - pb
      }
      return (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0)
    })
  return (Object.keys(groups) as (keyof typeof groups)[]).map((key) => ({
    key,
    rows: sortRows(groups[key])
  }))
}

export type PickerState = { query?: string; scroll?: number; expanded?: Record<string, boolean> }

export function SessionPicker<T extends PickerRow>({
  chats,
  workers,
  archived = [],
  activeId,
  render,
  name,
  bot,
  memory,
  localNodeId,
  pinnedIds,
  nowMs
}: {
  chats: readonly T[]
  workers: readonly T[]
  archived?: readonly T[]
  activeId?: string
  name?: string
  bot?: boolean
  memory?: PickerState
  localNodeId?: string
  pinnedIds?: readonly string[]
  nowMs?: number
  render: (session: T) => ReactNode
}) {
  const t = useT()
  const [query, setQuery] = useState(memory?.query ?? '')
  const [expanded, setExpanded] = useState(memory?.expanded ?? {})
  const [completedLimits, setCompletedLimits] = useState<Record<string, number>>({})
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = memory?.scroll ?? 0
  }, [memory])
  function change(text: string) {
    setQuery(text)
    if (memory) Object.assign(memory, { query: text, scroll: 0 })
    if (list.current) list.current.scrollTop = 0
  }
  function setExpandedKey(key: string, open: boolean) {
    const next = { ...expanded, [key]: open }
    setExpanded(next)
    if (memory) memory.expanded = next
  }
  const term = query.trim().toLowerCase()
  const workerIds = new Set(workers.map((row) => row.sessionId))
  const matches = (row: T) => !term || row.title.toLowerCase().includes(term)
  const activeParentIds = new Set<string>()
  if (bot && !term) {
    for (const row of workers) {
      if (!isWorkerActive(row, activeId)) continue
      const parent = delegationOrigin(row, localNodeId)?.parentSessionId ?? row.createdBySessionId
      if (parent) activeParentIds.add(parent)
    }
  }
  const groups = pickerGroups(
    chats.filter(matches),
    workers.filter(matches),
    archived.filter(matches),
    pinnedIds,
    { activeId, nowMs, activeParentIds }
  )
  const nestedActive = new Map<string, T[]>()
  const nestedCompleted = new Map<string, T[]>()
  if (bot && !term) {
    const parents = new Set(
      groups
        .filter(
          (group) =>
            group.key === 'tools.waiting' ||
            group.key === 'tools.sessions' ||
            group.key === 'tools.older'
        )
        .flatMap((group) =>
          group.rows.filter((row) => !workerIds.has(row.sessionId)).map((row) => row.sessionId)
        )
    )
    for (const group of groups) {
      if (group.key === 'tools.waiting' || group.key === 'session.archived') continue
      group.rows = group.rows.filter((row) => {
        const parent = delegationOrigin(row, localNodeId)?.parentSessionId ?? row.createdBySessionId
        if (!parent || !workerIds.has(row.sessionId) || !parents.has(parent)) return true
        const bucket = group.key === 'tools.completedDelegations' ? nestedCompleted : nestedActive
        const children = bucket.get(parent) ?? []
        children.push(row)
        bucket.set(parent, children)
        return false
      })
    }
  }
  function renderItemWithChildren(row: T) {
    const activeChildren = nestedActive.get(row.sessionId) ?? []
    const completedChildren = nestedCompleted.get(row.sessionId) ?? []
    const doneKey = 'done:' + row.sessionId
    const doneExpanded = expanded[doneKey] ?? false
    const limit = completedLimits[row.sessionId] ?? COMPLETED_INITIAL_LIMIT
    const visibleCompleted = doneExpanded ? completedChildren.slice(0, limit) : []
    const remaining = completedChildren.length - visibleCompleted.length
    return (
      <div key={row.sessionId}>
        {render(row)}
        {(activeChildren.length > 0 || completedChildren.length > 0) && (
          <div className="hb-worker-children">
            {activeChildren.map((child) => (
              <div key={child.sessionId}>{render(child)}</div>
            ))}
            {completedChildren.length > 0 && (
              <>
                <button
                  type="button"
                  className="hb-worker-completed-toggle"
                  aria-expanded={doneExpanded}
                  onClick={() => {
                    const nextOpen = !doneExpanded
                    setExpandedKey(doneKey, nextOpen)
                    if (!nextOpen) {
                      setCompletedLimits((prev) => {
                        if (!(row.sessionId in prev)) return prev
                        const copy = { ...prev }
                        delete copy[row.sessionId]
                        return copy
                      })
                    }
                  }}
                >
                  {completedChildren.length === 1
                    ? t('bot.completedDelegationOne')
                    : t('bot.completedDelegations', { count: completedChildren.length })}
                </button>
                {doneExpanded && (
                  <div className="hb-worker-completed-list">
                    {visibleCompleted.map((child) => (
                      <div key={child.sessionId}>{render(child)}</div>
                    ))}
                    {remaining > 0 ? (
                      <button
                        type="button"
                        className="hb-worker-completed-more"
                        onClick={() =>
                          setCompletedLimits((prev) => ({
                            ...prev,
                            [row.sessionId]: limit + COMPLETED_PAGE_STEP
                          }))
                        }
                      >
                        {t('tools.showMore', { count: remaining })}
                      </button>
                    ) : completedChildren.length > COMPLETED_INITIAL_LIMIT ? (
                      <button
                        type="button"
                        className="hb-worker-completed-more"
                        onClick={() => {
                          setExpandedKey(doneKey, false)
                          setCompletedLimits((prev) => {
                            const copy = { ...prev }
                            delete copy[row.sessionId]
                            return copy
                          })
                        }}
                      >
                        {t('tools.collapseList')}
                      </button>
                    ) : null}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    )
  }
  function disclosure(key: string, title: string, rows: T[], initial: boolean) {
    const current = rows.some(
      (row) =>
        row.sessionId === activeId ||
        (nestedActive.get(row.sessionId)?.some((c) => c.sessionId === activeId) ?? false)
    )
    return (
      <Disclosure
        summary={title}
        trailing={rows.length}
        open={expanded[key] ?? (initial || current)}
        onOpenChange={(open) => setExpandedKey(key, open)}
      >
        {rows.map(renderItemWithChildren)}
      </Disclosure>
    )
  }
  const prompt = name ? t('tools.scopeSearch', { name }) : t('session.search')
  const flatMatches = term ? groups.flatMap((group) => group.rows) : null
  return (
    <div className="hb-session-picker">
      <label className="hb-session-picker__search">
        <SearchIcon size={14} aria-hidden />
        <Input
          type="search"
          aria-label={prompt}
          placeholder={prompt}
          value={query}
          onChange={(e) => change(e.target.value)}
        />
      </label>
      <div
        className="hb-session-picker__list"
        ref={list}
        onScroll={(e) => {
          if (memory) memory.scroll = e.currentTarget.scrollTop
        }}
      >
        {flatMatches ? (
          flatMatches.length > 0 ? (
            <section>
              {flatMatches.map((row) => (
                <div key={row.sessionId}>{render(row)}</div>
              ))}
            </section>
          ) : null
        ) : (
          groups.map(({ key, rows }) => {
            if (!rows.length) return null
            if (bot && key === 'nav.terminal') return null
            if (
              key === 'tools.older' ||
              key === 'tools.completedDelegations' ||
              key === 'session.archived'
            ) {
              return <section key={key}>{disclosure(key, t(key), rows, false)}</section>
            }
            return (
              <section key={key}>
                <div className="hb-session-picker__group">
                  {t(key)}
                  <span>{rows.length}</span>
                </div>
                {rows.map(renderItemWithChildren)}
              </section>
            )
          })
        )}
        {!groups.some((group) => group.rows.length) && (
          <div className="hb-session-picker__empty">
            <p>{t('layout.noSessions')}</p>
            {term && (
              <Button size="sm" onClick={() => change('')}>
                {t('tools.clear')}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
