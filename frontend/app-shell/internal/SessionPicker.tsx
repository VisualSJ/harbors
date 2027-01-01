import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { SessionFeature } from '../../plugin-api/index.js'
import type { SessionRecord } from '@harbor/contracts'
import { groupWorkers } from '../../agent-ui/index.js'
import { Disclosure, useT } from '../../design-system/index.js'
import {
  delegationOrigin,
  groupSessions,
  isBotOutboundOrChildWorker
} from './app-shell-helpers.js'

export function sessionsForPicker(
  sessions: readonly SessionRecord[],
  feature: Pick<SessionFeature, 'resourceId' | 'delegation'>,
  id: string,
  localNodeId?: string
) {
  const members = sessions.filter(row => !row.sideOfSessionId && feature.resourceId(row) === id)
  const { delegation } = feature
  if (delegation !== 'separate') {
    const chats: SessionRecord[] = []
    const archived: SessionRecord[] = []
    for (const row of members) {
      if (delegation === 'nested' && row.botId && isBotOutboundOrChildWorker(row, row.botId, localNodeId)) continue
      if (row.management === 'archived') archived.push(row)
      else chats.push(row)
    }
    return { chats, workers: [] as SessionRecord[], archived }
  }
  const { agent, terminal, archived } = groupSessions(
    members.filter((s) => (!s.createdByBotId && !s.delegatedFrom) || s.management === 'archived')
  )
  const { active, finished } = groupWorkers(members)
  const chats = [...agent, ...terminal]
  return { chats, workers: [...active, ...finished], archived }
}

export const OLDER_IDLE_MS = 24 * 60 * 60 * 1000

type PickerRow = {
  botId?: string | null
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
  launch?: SessionRecord['launch']
}

function isTerminalRow(row: PickerRow): boolean {
  if (row.createdByBotId || row.delegatedFrom) return false
  if (row.sessionKind === 'terminal') return true
  if (row.sessionKind === 'agent') return false
  return row.runtimeKind === 'pty' || row.agentMode === 'none'
}

function needsAttention(row: PickerRow): boolean {
  const state = row.execution?.status ?? row.status ?? ''
  const hasPendingApprovals = Boolean(
    row.execution?.pendingApprovalCount || row.pendingApprovalCount
  )
  const isManagedWorker = Boolean(row.createdByBotId || row.delegatedFrom)
  const isDormantWorker =
    isManagedWorker &&
    (row.status === 'dormant' || state === 'dormant') &&
    !hasPendingApprovals &&
    !['pending', 'running', 'waiting_input', 'waiting_approval', 'uncertain'].includes(
      row.dispatchStatus ?? ''
    ) &&
    !['running', 'waiting_input', 'waiting_approval'].includes(state)
  if (isDormantWorker) {
    return false
  }
  if (
    hasPendingApprovals ||
    ['waiting_input', 'waiting_approval', 'error', 'pending', 'failed'].includes(state)
  ) {
    return true
  }
  if (
    ['pending', 'waiting_input', 'waiting_approval', 'uncertain'].includes(
      row.dispatchStatus ?? ''
    )
  ) {
    return true
  }
  return state !== 'running' && row.dispatchStatus === 'failed'
}

export function isWorkerActive(row: PickerRow, _activeId?: string): boolean {
  if (needsAttention(row)) return true
  const state = row.execution?.status ?? row.status ?? ''
  return state === 'running' || row.dispatchStatus === 'running'
}

export interface PickerGroupOptions {
  readonly activeId?: string
  readonly nowMs?: number
  readonly pendingParentIds?: ReadonlySet<string>
  readonly activeParentIds?: ReadonlySet<string>
  readonly bot?: boolean
}

export function pickerGroups<T extends PickerRow>(
  chats: readonly T[],
  workers: readonly T[],
  archived: readonly T[],
  pinnedOrder?: readonly string[],
  options?: PickerGroupOptions
) {
  const nowMs = options?.nowMs ?? Date.now()
  const activeParentIds = options?.activeParentIds
  const isBotScope = Boolean(options?.bot)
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
  const candidateRows = isBotScope ? chats : [...chats, ...workers]

  for (const row of candidateRows) {
    if (assigned.has(row.sessionId)) continue
    assigned.add(row.sessionId)
    if (isBotScope && workerIds.has(row.sessionId)) {
      continue
    }
    const state = row.execution?.status ?? row.status ?? ''
    const isWorker =
      !isBotScope &&
      Boolean(row.createdByBotId || row.delegatedFrom || workerIds.has(row.sessionId))
    if (needsAttention(row) || options?.pendingParentIds?.has(row.sessionId)) {
      groups['tools.waiting'].push(row)
    } else if (!isBotScope && isTerminalRow(row)) {
      const exited = state === 'exited' || row.status === 'exited'
      const keepTerminal =
        !exited &&
        (pinnedSet.has(row.sessionId) ||
          row.updatedAtMs === undefined ||
          nowMs - row.updatedAtMs < OLDER_IDLE_MS)
      if (keepTerminal) {
        groups['nav.terminal'].push(row)
      } else {
        groups['tools.older'].push(row)
      }
    } else if (isWorker) {
      if (isWorkerActive(row)) {
        groups['tools.sessions'].push(row)
      } else {
        groups['tools.completedDelegations'].push(row)
      }
    } else if (
      row.launch?.automated === true &&
      !pinnedSet.has(row.sessionId) &&
      !activeParentIds?.has(row.sessionId) &&
      state !== 'running'
    ) {
      groups['tools.older'].push(row)
    } else {
      const keepRecent =
        pinnedSet.has(row.sessionId) ||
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
      if (isBotScope && rows === groups['tools.sessions'] && activeParentIds) {
        const priority = Number(activeParentIds.has(b.sessionId)) - Number(activeParentIds.has(a.sessionId))
        if (priority) return priority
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
  reveal,
  render,
  groupAction,
  childrenByParent,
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
  reveal?: number
  name?: string
  bot?: boolean
  memory?: PickerState
  localNodeId?: string
  pinnedIds?: readonly string[]
  nowMs?: number
  childrenByParent?: ReadonlyMap<string, readonly SessionRecord[]>
  groupAction?: (rows: readonly T[], action: 'archive' | 'delete') => ReactNode
  render: (session: T) => ReactNode
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(memory?.expanded ?? {})
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = memory?.scroll ?? 0
  }, [memory])
  function setExpandedKey(key: string, open: boolean) {
    const next = { ...expanded, [key]: open }
    setExpanded(next)
    if (memory) memory.expanded = next
  }

  const activeParentIds = new Set<string>()
  const pendingParentIds = new Set<string>()
  if (bot) {
    for (const chat of chats) {
      const children = childrenByParent?.get(chat.sessionId)
      if (children?.some(row => isWorkerActive(row))) activeParentIds.add(chat.sessionId)
      if (children?.some(needsAttention)) pendingParentIds.add(chat.sessionId)
    }
    for (const row of workers) {
      if (!isWorkerActive(row, activeId)) continue
      const parent = delegationOrigin(row, localNodeId)?.parentSessionId ?? row.createdBySessionId
      if (parent) activeParentIds.add(parent)
    }
  }

  const groups = pickerGroups(chats, workers, archived, pinnedIds, {
    activeId,
    nowMs,
    activeParentIds,
    pendingParentIds,
    bot
  })

  const activeGroup = groups.find(group => group.rows.some(row => row.sessionId === activeId))?.key
  useLayoutEffect(() => {
    if (!activeId || !activeGroup) return
    if (expanded[activeGroup] === false) setExpandedKey(activeGroup, true)
    const frame = window.requestAnimationFrame?.(() => {
      const current = list.current?.querySelector<HTMLElement>('[aria-current="true"]')
      current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    })
    return () => { if (frame !== undefined) window.cancelAnimationFrame(frame) }
  }, [activeId, activeGroup, reveal])

  function renderFlatRow(row: T) {
    return <div key={row.sessionId}>{render(row)}</div>
  }

  function disclosure(key: string, title: string, rows: T[], initial: boolean) {
    const current = rows.some((row) => row.sessionId === activeId)
    const headerAction =
      key === 'tools.older' || key === 'tools.completedDelegations'
        ? groupAction?.(rows, 'archive')
        : key === 'session.archived'
          ? groupAction?.(rows, 'delete')
          : undefined
    return (
      <Disclosure
        summary={title}
        action={headerAction}
        trailing={rows.length}
        open={expanded[key] ?? (initial || current)}
        onOpenChange={(open) => setExpandedKey(key, open)}
      >
        {rows.map(renderFlatRow)}
      </Disclosure>
    )
  }

  return (
    <div className="hb-session-picker">
      <div
        className="hb-session-picker__list"
        ref={list}
        onScroll={(e) => {
          if (memory) memory.scroll = e.currentTarget.scrollTop
        }}
      >
        {groups.map(({ key, rows }) => {
          if (!rows.length) return null
          if (bot && (key === 'nav.terminal' || key === 'tools.completedDelegations')) return null
          if (key === 'tools.sessions') {
            return <section key={key}>{disclosure(key, t(key), rows, true)}</section>
          }
          if (
            key === 'tools.older' ||
            key === 'tools.completedDelegations' ||
            key === 'session.archived'
          ) {
            return <section key={key}>{disclosure(key, t(key), rows, false)}</section>
          }
          return (
            <section key={key}>
              <div className="hb-session-picker__group hb-tree-row">
                {t(key)}
                <span>{rows.length}</span>
              </div>
              {rows.map(renderFlatRow)}
            </section>
          )
        })}
        {!groups.some((group) => group.rows.length) && (
          <div className="hb-session-picker__empty">
            <p>{t('layout.noSessions')}</p>
          </div>
        )}
      </div>
    </div>
  )
}
