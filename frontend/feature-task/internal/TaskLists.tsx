import {
  ArchiveIcon,
  BotIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  FolderIcon,
  RotateCcwIcon,
  Select,
  SunIcon,
  TaskListIcon,
  ZapIcon,
  useI18n
} from '../../design-system/index.js'
import type { taskView } from './task-view.js'

export function useTaskLists(views: ReturnType<typeof taskView>['views'], rules: number) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  return [
    { value: 'all', label: l('全部任务', 'All tasks'), icon: TaskListIcon, count: views.all.length },
    { value: 'inbox', label: l('收件箱', 'Inbox'), icon: FolderIcon, count: views.inbox.length },
    { value: 'today', label: l('今天', 'Today'), icon: SunIcon, count: views.today.length },
    { value: 'ready', label: l('可开始', 'Ready'), icon: ZapIcon, count: views.ready.length },
    {
      value: 'needs_me',
      label: l('待我处理', 'Needs me'),
      icon: CircleAlertIcon,
      count: views.needsMe.length
    },
    { value: 'working', label: l('执行中', 'Active'), icon: ClockIcon, count: views.working.length },
    { value: 'delegated', label: l('已委托', 'Delegated'), icon: BotIcon, count: views.delegated.length },
    { value: 'recurring', label: l('循环任务', 'Recurring'), icon: RotateCcwIcon, count: rules },
    { value: 'closed', label: l('已结束', 'Closed'), icon: CheckIcon, count: views.closed.length },
    { value: 'archive', label: l('归档', 'Archive'), icon: ArchiveIcon, count: views.archive.length }
  ]
}

type Lists = ReturnType<typeof useTaskLists>
type Props = { lists: Lists; current: Lists[number]; choose: (value: string) => void }

export function TaskLists({ lists, current, choose }: Props) {
  const { locale } = useI18n()
  const label = locale === 'zh' ? '任务清单' : 'Task lists'
  return (
    <nav className="task-lists" aria-label={label}>
      <h2>{label}</h2>
      {lists.map(({ value, label, icon: Icon, count }) => (
        <div key={value}>
          {value === 'needs_me' && <h2>{locale === 'zh' ? '我的工作' : 'My work'}</h2>}
          {value === 'recurring' && <h2>{locale === 'zh' ? '管理' : 'Manage'}</h2>}
          <button type="button" data-list-key={value}
            aria-current={current.value === value ? 'page' : undefined}
            onClick={() => choose(value)}>
            <Icon size={17} aria-hidden />
            {label}
            <small>{count}</small>
          </button>
        </div>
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
        <Icon size={24} aria-hidden />
        {current.label}
      </h1>
      <Select
        className="task-list-switch"
        ariaLabel={locale === 'zh' ? '切换清单' : 'Switch list'}
        leadingIcon={<Icon size={18} />}
        value={current.value}
        onValueChange={choose}
        options={lists.map(({ value, label, count }) => ({ value, label: label + ' · ' + count }))}
      />
    </div>
  )
}
