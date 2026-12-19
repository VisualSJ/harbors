import type { ComponentType } from 'react'
import {
  CalendarIcon,
  CircleCheckIcon,
  InboxIcon,
  LayersIcon,
  RotateCcwIcon,
  Select,
  StarIcon,
  ZapIcon,
  useI18n
} from '../../design-system/index.js'
import type { taskView } from './task-view.js'

export interface TaskListEntry {
  readonly value: string
  readonly label: string
  readonly icon: ComponentType<{ size?: number; fill?: string; 'aria-hidden'?: boolean; className?: string }>
  readonly filled?: boolean
  readonly count: number
  readonly urgentCount?: number
  readonly showCount: boolean
  readonly groupStart?: boolean
}

export function useTaskLists(views: ReturnType<typeof taskView>['views'], rules: number): TaskListEntry[] {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  return [
    {
      value: 'inbox',
      label: l('收件箱', 'Inbox'),
      icon: InboxIcon,
      count: views.inbox.length,
      showCount: views.inbox.length > 0
    },
    {
      value: 'today',
      label: l('今天', 'Today'),
      icon: StarIcon,
      filled: true,
      count: views.today.length,
      urgentCount: views.todayUrgent.length,
      showCount: views.today.length > 0
    },
    {
      value: 'upcoming',
      label: l('即将到来', 'Upcoming'),
      icon: CalendarIcon,
      count: views.upcoming.length,
      showCount: views.upcoming.length > 0
    },
    {
      value: 'anytime',
      label: l('随时', 'Anytime'),
      icon: LayersIcon,
      count: views.anytime.length,
      showCount: false
    },
    {
      value: 'in_progress',
      label: l('进行中', 'In progress'),
      icon: ZapIcon,
      count: views.inProgress.length,
      showCount: views.inProgress.length > 0,
      groupStart: true
    },
    {
      value: 'logbook',
      label: l('日志', 'Logbook'),
      icon: CircleCheckIcon,
      count: views.logbook.length,
      showCount: false
    },
    {
      value: 'recurring',
      label: l('循环任务', 'Recurring'),
      icon: RotateCcwIcon,
      count: rules,
      showCount: rules > 0
    }
  ]
}

type Props = { lists: readonly TaskListEntry[]; current: TaskListEntry; choose: (value: string) => void }

export function TaskLists({ lists, current, choose }: Props) {
  const { locale } = useI18n()
  const label = locale === 'zh' ? '任务清单' : 'Task lists'
  return (
    <nav className="task-lists" aria-label={label}>
      {lists.map(({ value, label: itemLabel, icon: Icon, filled, count, urgentCount, showCount, groupStart }) => (
        <button
          key={value}
          type="button"
          className={groupStart ? 'task-lists__item task-lists__item--group' : 'task-lists__item'}
          data-list-key={value}
          aria-current={current.value === value ? 'page' : undefined}
          onClick={() => choose(value)}
        >
          <Icon size={16} fill={filled ? 'currentColor' : 'none'} aria-hidden />
          <span className="task-lists__label">{itemLabel}</span>
          {(Boolean(urgentCount && urgentCount > 0) || (showCount && count > 0)) && (
            <span className="task-lists__counts">
              {Boolean(urgentCount && urgentCount > 0) && (
                <b className="task-lists__urgent" aria-label={locale === 'zh' ? `逾期或今日到期 ${urgentCount}` : `${urgentCount} due`}>
                  {urgentCount}
                </b>
              )}
              {showCount && count > 0 && <small>{count}</small>}
            </span>
          )}
        </button>
      ))}
    </nav>
  )
}

export function TaskListTitle({ lists, current, choose }: Props) {
  const { locale } = useI18n()
  const Icon = current.icon
  return (
    <div className="task-list-title" data-list-key={current.value}>
      <h1>
        <Icon size={21} fill={current.filled ? 'currentColor' : 'none'} aria-hidden />
        <span>{current.label}</span>
      </h1>
      <Select
        className="task-list-switch"
        ariaLabel={locale === 'zh' ? '切换清单' : 'Switch list'}
        leadingIcon={<Icon size={16} fill={current.filled ? 'currentColor' : 'none'} />}
        value={current.value}
        onValueChange={choose}
        options={lists.map(({ value, label, count, showCount }) => ({
          value,
          label: showCount && count > 0 ? `${label} · ${count}` : label
        }))}
      />
    </div>
  )
}
