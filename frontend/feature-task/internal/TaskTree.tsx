import { useLayoutEffect, useState, type ReactNode } from 'react'
import type { TaskSessionMirror } from '@harbor/contracts'
import { ChevronDownIcon, ChevronRightIcon, PlusIcon, StatusDot, useI18n } from '../../design-system/index.js'
import type { PageSelection } from '../../plugin-api/index.js'
import type { HostedTask } from '../../state-tasks/index.js'
import { taskKey } from './task-planning.js'
import { resolveLinkedSessions, taskSessionIds, type TaskLinkedSessionOption } from './task-view.js'
import { TaskSessionLinkPopover } from './TaskSessionLinks.js'

export function taskPath(rows: readonly HostedTask[], task: HostedTask) {
  const path = [task]
  const seen = new Set([task.id])
  let id = task.parent
  while (id && !seen.has(id)) {
    const parent = rows.find(row => row.id === id && row.host === task.host)
    if (!parent) break
    seen.add(id)
    path.unshift(parent)
    id = parent.parent
  }
  return path
}

interface Props {
  path: HostedTask[]
  rows: readonly HostedTask[]
  list: string
  progress: ReadonlyMap<string, { done: number; total: number }>
  error?: string
  selection: PageSelection
  sessions: readonly TaskLinkedSessionOption[]
  sessionsById: ReadonlyMap<string, TaskLinkedSessionOption>
  resolveMirror?: (id: string) => TaskSessionMirror | undefined
  canChange: (task: HostedTask) => boolean
  onLink: (task: HostedTask, id: string, link: boolean) => void
  onCreate: (task: HostedTask) => void
  onOpen: (task: HostedTask, sessionId?: string) => void
  onList: () => void
}

export function TaskTree({ path, rows, list, progress, error, selection, sessions, sessionsById, resolveMirror,
  canChange, onLink, onCreate, onOpen, onList }: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const root = path[0]!
  const [folded, setFolded] = useState(new Set<string>())
  // A detail link or browser Back may select an item in a folded branch.
  useLayoutEffect(() => {
    setFolded(previous => {
      if (!previous.size) return previous
      const next = new Set(previous)
      if (path.length > 1) next.delete('children')
      else if (selection.sessionId) next.delete('links')
      for (const row of path.slice(1)) {
        if (row.id !== selection.id || selection.sessionId) next.delete(taskKey(row))
      }
      return next
    })
  }, [selection])
  const children = new Map<string, HostedTask[]>()
  for (const row of rows) {
    if (!row.parent || row.host !== root.host) continue
    const group = children.get(row.parent) ?? []
    group.push(row)
    children.set(row.parent, group)
  }
  function arrow(id: string, label: string) {
    const closed = folded.has(id)
    const Icon = closed ? ChevronRightIcon : ChevronDownIcon
    return <button type="button" aria-expanded={!closed}
      aria-label={(closed ? l('展开 ', 'Expand ') : l('收起 ', 'Collapse ')) + label}
      onClick={() => {
        const next = new Set(folded)
        if (closed) next.delete(id)
        else next.add(id)
        setFolded(next)
      }}><Icon size={14} /></button>
  }
  function title(row: HostedTask) {
    return <button type="button" className="task-tree__name"
      aria-current={selection.id === row.id && !selection.sessionId ? 'page' : undefined}
      onClick={() => onOpen(row)}>{row.title}</button>
  }
  function links(row: HostedTask) {
    return resolveLinkedSessions(row, { sessionsById, resolveMirror, locale }).map(item =>
      <button type="button" key={item.id} className="task-tree__session"
        aria-current={selection.id === row.id && selection.sessionId === item.id ? 'page' : undefined}
        onClick={() => onOpen(row, item.id)}>
        <StatusDot tone={item.tone} pulse={item.pulse} />
        <span>{[item.scopeName, item.title].filter(Boolean).join(' · ')}</span>
        <small>{item.stateText}</small>
      </button>)
  }
  function branch(row: HostedTask, ancestors: Set<string>): ReactNode {
    if (ancestors.has(row.id)) return null
    const nested = children.get(row.id) ?? []
    const key = taskKey(row)
    const next = new Set(ancestors).add(row.id)
    return <div key={key}>
      <div className="task-tree__line">
        {nested.length || taskSessionIds(row).length ? arrow(key, row.title) : <span />}
        {title(row)}
      </div>
      {!folded.has(key) && <div className="task-tree__children">
        {links(row)}
        {nested.map(child => branch(child, next))}
      </div>}
    </div>
  }
  const direct = children.get(root.id) ?? []
  const count = progress.get(root.id)
  const linkedLabel = l('关联会话', 'Linked sessions')
  const childLabel = l('子任务', 'Subtasks')
  return <nav className="task-tree" aria-label={l('任务树', 'Task tree')}>
    <button type="button" onClick={onList}>← {list}</button>
    {title(root)}
    {error && <p role="alert">{error}</p>}
    <div className="task-tree__line">
      {arrow('links', linkedLabel)}<strong>{linkedLabel}</strong>
      {canChange(root) && <TaskSessionLinkPopover sessions={sessions} linkedIds={taskSessionIds(root)}
        onToggle={(id, link) => onLink(root, id, link)}
        trigger={<button type="button" aria-label={l('关联会话', 'Link session')}><PlusIcon size={15} /></button>} />}
    </div>
    {!folded.has('links') && links(root)}
    <div className="task-tree__line">
      {arrow('children', childLabel)}<strong>{childLabel} {count && `${count.done}/${count.total}`}</strong>
      {canChange(root) && <button type="button" aria-label={l('添加子任务', 'Add subtask')}
        onClick={() => onCreate(root)}><PlusIcon size={15} /></button>}
    </div>
    {!folded.has('children') && direct.map(row => branch(row, new Set([root.id])))}
  </nav>
}
