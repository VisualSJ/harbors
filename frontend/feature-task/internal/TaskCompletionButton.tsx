import { isRecurringSchedule, type TaskRecord } from '@harbor/contracts'
import { CheckIcon, Tooltip, useI18n } from '../../design-system/index.js'

interface Props {
  task: Pick<TaskRecord, 'title' | 'schedule' | 'status'>
  blocked: boolean
  blockedHint?: string
  disabled: boolean
  onToggle: () => void
}

// Completion is a command. Only the confirmed task status updates the check mark.
export function TaskCompletionButton({ task, blocked, blockedHint, disabled, onToggle }: Props) {
  const { locale } = useI18n()
  const zh = locale === 'zh'
  const checked = task.status === 'done' || task.status === 'cancelled'
  const waiting = !checked && blocked
  const paused = task.status === 'paused'
  const label = checked
    ? (zh ? '重新打开' : 'Reopen')
    : paused
      ? (zh ? '请先恢复任务' : 'Resume the task first')
      : waiting
        ? (zh ? '等待前置任务完成' : 'Waiting on prerequisites')
        : task.status === 'pending_review'
          ? (zh ? '验收通过并完成' : 'Approve and complete')
          : isRecurringSchedule(task.schedule)
            ? (zh ? '完成本期' : 'Complete this cycle')
            : (zh ? '标记完成' : 'Mark done')

  return (
    <Tooltip content={waiting ? blockedHint ?? label : label}>
      <v-button
        type="button"
        className="task-checkbox"
        data-checked={checked ? 'true' : undefined}
        data-blocked={waiting ? 'true' : undefined}
        disabled={disabled || waiting || paused}
        aria-label={label + ' ' + task.title}
        onClick={(event) => {
          event.stopPropagation()
          if (!disabled && !waiting && !paused) onToggle()
        }}
      >
        {checked && <CheckIcon size={11} strokeWidth={3} aria-hidden />}
      </v-button>
    </Tooltip>
  )
}
