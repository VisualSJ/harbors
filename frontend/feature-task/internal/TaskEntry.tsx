import { Badge, ChevronRightIcon, TaskIcon, useT } from '../../design-system/index.js'
import type { TaskHost } from '../../plugin-api/index.js'
import { useTaskList } from '../../state-tasks/index.js'
import { attentionFor } from './task-view.js'
import './tasks.css'

export function TaskEntry({
  compact,
  active,
  onSelect,
  hosts
}: {
  compact?: boolean
  active: boolean
  onSelect: () => void
  hosts?: readonly TaskHost[]
}) {
  const t = useT()
  // While the page is visible it owns polling and shows live counts in its filters.
  const { rows } = useTaskList(!active, undefined, '', hosts)
  const pending = rows.filter((row) => !row.archived && attentionFor(row)).length
  return (
    <button
      type="button"
      className="task-entry"
      data-compact={compact}
      title={compact ? t('nav.tasks') : undefined}
      aria-label={compact ? t('nav.tasks') : undefined}
      aria-current={active ? 'page' : undefined}
      onClick={onSelect}
    >
      <span className="task-emblem">
        <TaskIcon size={19} aria-hidden />
      </span>
      {!compact && t('nav.tasks')}
      {!active && pending > 0 && <Badge variant="warning">{pending}</Badge>}
      {!compact && <ChevronRightIcon size={15} aria-hidden />}
    </button>
  )
}
