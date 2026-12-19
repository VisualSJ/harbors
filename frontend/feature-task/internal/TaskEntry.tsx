import { Badge, ChevronRightIcon, TaskIcon, useT } from '../../design-system/index.js'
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
  const working = attentionCount ?? rows.filter((row) => !row.archived && !row.schedule?.minutes && row.status === 'in_progress').length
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
        <TaskIcon size={19} aria-hidden />
      </span>
      {!compact && t('nav.tasks')}
      {working > 0 && <Badge variant="neutral" title={hint}>{working}</Badge>}
      {!compact && <ChevronRightIcon size={15} aria-hidden />}
    </button>
  )
}

export function TaskSearch({ hosts, query, selected, open }: {
  hosts?: readonly PeerHost[]
  query: string
  selected: number
  open: (id: number, host?: string) => void
}) {
  const t = useT()
  const { rows } = useTaskList(true, undefined, '', hosts)
  return (
    <>
      {rows
        .filter((row) => ('#' + row.id + ' ' + row.title).toLowerCase().includes(query))
        .map((row, index) => (
          <button
            key={(row.host ?? '') + ':' + row.id}
            data-selected={selected === index}
            onClick={() => open(row.id, row.host)}
          >
            <span>#{row.id} {row.title}</span>
            <small>{[t('nav.tasks'), hosts?.find((h) => h.id === row.host)?.name].filter(Boolean).join(' · ')}</small>
          </button>
        ))}
    </>
  )
}
