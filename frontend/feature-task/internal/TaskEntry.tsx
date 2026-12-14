import { ChevronRightIcon, TaskIcon, useT } from '../../design-system/index.js'
import './tasks.css'

export function TaskEntry({ active, onSelect }: { active: boolean; onSelect: () => void }) {
  const t = useT()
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
      <ChevronRightIcon size={15} aria-hidden />
    </button>
  )
}
