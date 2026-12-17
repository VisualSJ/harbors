import { Badge, ChevronRightIcon, TaskIcon, useT } from '../../design-system/index.js'
import type { TaskHost } from '../../plugin-api/index.js'
import { useTaskList } from '../../state-tasks/index.js'
import { attentionFor } from './task-view.js'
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
  hosts?: readonly TaskHost[]
}) {
  const t = useT()
  // While the page is visible it owns polling and shows live counts in its filters.
  const { rows } = useTaskList(!active, undefined, '', hosts)
  const pending = attentionCount ?? rows.filter((row) => !row.archived && attentionFor(row)).length
  const hint = pending > 0 ? t('sidebar.attention', { count: pending }) : ''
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
      {pending > 0 && <Badge variant="warning" title={hint}>{pending}</Badge>}
      {!compact && <ChevronRightIcon size={15} aria-hidden />}
    </button>
  )
}

export function TaskSearch({ hosts, query, selected, open }: {
  hosts?: readonly TaskHost[]; query: string; selected: number; open: (id: number, host?: string) => void
}) {
  const t = useT()
  const { rows } = useTaskList(true, undefined, '', hosts)
  return <>{rows.filter(row => ('#' + row.id + ' ' + row.title).toLowerCase().includes(query))
    .map((row, index) => <button key={(row.host ?? '') + ':' + row.id} data-selected={selected === index}
      onClick={() => open(row.id, row.host)}>
      <span>#{row.id} {row.title}</span>
      <small>{[t('nav.tasks'), hosts?.find(h => h.id === row.host)?.name].filter(Boolean).join(' · ')}</small>
    </button>)}</>
}
