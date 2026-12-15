import { Badge, ChevronRightIcon, TaskIcon, useT } from '../../design-system/index.js'
import type { TaskHost } from '../../plugin-api/index.js'
import { useTaskList } from '../../state-tasks/index.js'
import { attentionFor } from './task-view.js'
import './tasks.css'

export function TaskEntry({
  active,
  onSelect,
  hosts
}: {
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
      aria-current={active ? 'page' : undefined}
      onClick={onSelect}
    >
      <span className="task-emblem">
        <TaskIcon size={19} aria-hidden />
      </span>
      {t('nav.tasks')}
      {!active && pending > 0 && <Badge variant="warning">{pending}</Badge>}
      <ChevronRightIcon size={15} aria-hidden />
    </button>
  )
}
