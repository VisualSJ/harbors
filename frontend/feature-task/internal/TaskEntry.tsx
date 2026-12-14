import { ChevronRightIcon, ClockIcon, TaskIcon, useT } from '../../design-system/index.js'
import './tasks.css'

export function TaskEntry({ active, onSelect, recurring }: { recurring?: boolean; active: boolean; onSelect: () => void }) {
  const t = useT()
  const Icon = recurring ? ClockIcon : TaskIcon
  return (
    <button
      type="button"
      className="task-entry"
      aria-current={active ? 'page' : undefined}
      onClick={onSelect}
    >
      <span className="task-emblem">
        <Icon size={19} aria-hidden />
      </span>
      {t(recurring ? 'nav.recurring' : 'nav.tasks')}
      <ChevronRightIcon size={15} aria-hidden />
    </button>
  )
}
