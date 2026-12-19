import { isRecurringSchedule } from '@harbor/contracts'
import { Badge, TaskIcon, useT } from '../../design-system/index.js'
import type { PeerHost } from '../../plugin-api/index.js'
import { useTaskList } from '../../state-tasks/index.js'
import './tasks.css'

export function TaskEntry({
  attentionCount,
  compact,
  active,
  onSelect,
  hosts
}: {
  attentionCount?: number
  compact?: boolean
  active: boolean
  onSelect: () => void
  hosts?: readonly PeerHost[]
}) {
  const t = useT()
  const { rows } = useTaskList(!active, undefined, '', hosts)
  const working =
    attentionCount ??
    rows.filter((row) => !row.archived && !isRecurringSchedule(row.schedule) && row.status === 'in_progress').length
  const hint = working > 0 ? t('sidebar.attention', { count: working }) : ''
  const label = [t('nav.tasks'), hint].filter(Boolean).join(' · ')
  return (
    <button
      type="button"
      className="task-entry"
      data-compact={compact}
      title={compact ? label : undefined}
      aria-label={compact ? label : undefined}
      aria-current={active ? 'page' : undefined}
      onClick={onSelect}
    >
      <span className="task-emblem">
        <TaskIcon size={17} aria-hidden />
      </span>
      {!compact && <span className="task-entry__label">{t('nav.tasks')}</span>}
      {working > 0 && <Badge variant="neutral" title={hint}>{working}</Badge>}
    </button>
  )
}

export function TaskSearch({ hosts, query, selected, open }: {
  hosts?: readonly PeerHost[]
  query: string
  selected: number
  open: (id: string, host?: string) => void
}) {
  const t = useT()
  const { rows } = useTaskList(true, undefined, '', hosts)
  const term = query.trim().toLowerCase()
  return (
    <>
      {rows
        .filter((row) => ('#' + row.id + ' ' + (row.legacyLocalId ?? '') + ' ' + row.title).toLowerCase().includes(term))
        .map((row, index) => (
          <button
            key={row.id}
            data-selected={selected === index}
            onClick={() => open(String(row.id), '')}
          >
            <span>#{String(row.id).slice(0, 12)} {row.title}</span>
            <small>{t('nav.tasks')}</small>
          </button>
        ))}
    </>
  )
}
