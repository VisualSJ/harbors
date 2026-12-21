import { useState, type ReactNode } from 'react'
import type { TaskRecurrence } from '@harbor/contracts'
import {
  CalendarIcon,
  ChevronRightIcon,
  CloseIcon,
  FlagIcon,
  Popover,
  RepeatIcon,
  Select,
  StarIcon,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import { localDay } from './task-planning.js'
import { defaultRecurrenceForPreset } from './task-view.js'

function parseDayParts(dayStr?: string | null): { year: number; month: number; day: number } {
  if (dayStr) {
    const [y, m, d] = dayStr.split('-').map(Number)
    if (y && m && d) return { year: y, month: m - 1, day: d }
  }
  const now = new Date()
  return { year: now.getFullYear(), month: now.getMonth(), day: now.getDate() }
}

function addDays(baseStr: string, offset: number): string {
  const { year, month, day } = parseDayParts(baseStr)
  return localDay(new Date(year, month, day + offset))
}

function nextMondayDay(baseStr: string): string {
  const { year, month, day } = parseDayParts(baseStr)
  const d = new Date(year, month, day)
  const dow = d.getDay() // 0 Sun .. 6 Sat
  const delta = dow === 0 ? 1 : 8 - dow
  d.setDate(d.getDate() + delta)
  return localDay(d)
}

function buildCalendarDays(year: number, month: number): { dayStr: string; dayNum: number; inMonth: boolean }[] {
  const first = new Date(year, month, 1)
  const startOffset = (first.getDay() + 6) % 7 // Monday = 0
  const cells: { dayStr: string; dayNum: number; inMonth: boolean }[] = []
  for (let i = -startOffset; i < 42 - startOffset; i++) {
    const d = new Date(year, month, 1 + i)
    cells.push({
      dayStr: localDay(d),
      dayNum: d.getDate(),
      inMonth: d.getMonth() === month
    })
  }
  return cells
}

export function PlannedDatePopover({
  value,
  today,
  disabled,
  tooltip,
  trigger,
  onSelect,
  recurrence,
  hasBot = false,
  onSelectRecurrence
}: {
  value?: string | null
  today: string
  disabled?: boolean
  tooltip?: ReactNode
  trigger: ReactNode
  onSelect: (next: string | null) => void
  recurrence?: TaskRecurrence
  hasBot?: boolean
  onSelectRecurrence?: (next: TaskRecurrence | undefined) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [open, setOpen] = useState(false)
  const initial = parseDayParts(value || today)
  const [cursor, setCursor] = useState({ year: initial.year, month: initial.month })

  const weekdays = locale === 'zh' ? ['一', '二', '三', '四', '五', '六', '日'] : ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']
  const cells = buildCalendarDays(cursor.year, cursor.month)
  const tomorrow = addDays(today, 1)
  const nextMon = nextMondayDay(today)

  function choose(day: string | null) {
    onSelect(day)
    setOpen(false)
  }

  function shiftMonth(delta: number) {
    const d = new Date(cursor.year, cursor.month + delta, 1)
    setCursor({ year: d.getFullYear(), month: d.getMonth() })
  }

  if (disabled) return tooltip ? <Tooltip content={tooltip}>{trigger}</Tooltip> : <>{trigger}</>

  return (
    <Popover
      open={open}
      tooltip={tooltip}
      onOpenChange={(next) => {
        if (next) {
          const p = parseDayParts(value || today)
          setCursor({ year: p.year, month: p.month })
        }
        setOpen(next)
      }}
      className="task-date-popover"
      trigger={trigger}
    >
      <div className="task-popover-presets">
        <button
          type="button"
          className="task-popover-preset"
          data-active={value === today || undefined}
          onClick={() => choose(today)}
        >
          <StarIcon size={13} fill="currentColor" className="task-icon--today" />
          <span>{l('今天', 'Today')}</span>
        </button>
        <button
          type="button"
          className="task-popover-preset"
          data-active={value === tomorrow || undefined}
          onClick={() => choose(tomorrow)}
        >
          <CalendarIcon size={13} />
          <span>{l('明天', 'Tomorrow')}</span>
        </button>
        <button
          type="button"
          className="task-popover-preset"
          data-active={value === nextMon || undefined}
          onClick={() => choose(nextMon)}
        >
          <CalendarIcon size={13} />
          <span>{l('下周一', 'Next Mon')}</span>
        </button>
      </div>

      <div className="task-mini-cal">
        <div className="task-mini-cal__head">
          <button
            type="button"
            aria-label={l('上个月', 'Previous month')}
            onClick={() => shiftMonth(-1)}
          >
            <ChevronRightIcon size={14} style={{ transform: 'rotate(180deg)' }} />
          </button>
          <strong>
            {locale === 'zh'
              ? `${cursor.year}年${cursor.month + 1}月`
              : new Date(cursor.year, cursor.month, 1).toLocaleDateString('en-US', {
                  month: 'short',
                  year: 'numeric'
                })}
          </strong>
          <button
            type="button"
            aria-label={l('下个月', 'Next month')}
            onClick={() => shiftMonth(1)}
          >
            <ChevronRightIcon size={14} />
          </button>
        </div>
        <div className="task-mini-cal__weekdays">
          {weekdays.map((w) => (
            <span key={w}>{w}</span>
          ))}
        </div>
        <div className="task-mini-cal__grid">
          {cells.map((cell) => (
            <button
              type="button"
              key={cell.dayStr}
              data-outside={!cell.inMonth || undefined}
              data-today={cell.dayStr === today || undefined}
              data-selected={cell.dayStr === value || undefined}
              onClick={() => choose(cell.dayStr)}
            >
              {cell.dayNum}
            </button>
          ))}
        </div>
      </div>

      {onSelectRecurrence && (
        <div className="task-popover-repeat">
          <span className="task-popover-repeat__label">
            <RepeatIcon size={12} aria-hidden />
            {l('重复', 'Repeat')}
          </span>
          <Select
            ariaLabel={l('重复规则', 'Repeat rule')}
            value={
              !recurrence
                ? 'none'
                : recurrence.mode === 'after_completion'
                  ? 'after_7d'
                  : recurrence.frequency ?? 'daily'
            }
            options={[
              { value: 'none', label: l('不重复', 'Never') },
              { value: 'daily', label: l('每天', 'Daily') },
              { value: 'weekdays', label: l('每个工作日', 'Weekdays') },
              { value: 'weekly', label: l('每周', 'Weekly') },
              { value: 'monthly', label: l('每月', 'Monthly') },
              { value: 'after_7d', label: l('完成后隔 7 天', '7d after done') }
            ]}
            onValueChange={(preset) => {
              onSelectRecurrence(
                preset === 'none' ? undefined : defaultRecurrenceForPreset(preset, hasBot, recurrence?.timeOfDay ?? '09:00', value || today, recurrence)
              )
              setOpen(false)
            }}
          />
        </div>
      )}

      {value && (
        <button type="button" className="task-popover-clear" onClick={() => choose(null)}>
          <CloseIcon size={12} />
          <span>{l('清除计划日期', 'Clear date')}</span>
        </button>
      )}
    </Popover>
  )
}

export function DueDatePopover({
  value,
  today,
  disabled,
  tooltip,
  trigger,
  onSelect
}: {
  value?: number | null
  today: string
  disabled?: boolean
  tooltip?: ReactNode
  trigger: ReactNode
  onSelect: (next: number | null) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [open, setOpen] = useState(false)
  const selectedDay = value ? localDay(new Date(value)) : null
  const initialHour = value ? new Date(value).getHours() : 18
  const [hour, setHour] = useState(initialHour)
  const initial = parseDayParts(selectedDay || today)
  const [cursor, setCursor] = useState({ year: initial.year, month: initial.month })

  const weekdays = locale === 'zh' ? ['一', '二', '三', '四', '五', '六', '日'] : ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']
  const cells = buildCalendarDays(cursor.year, cursor.month)

  function toTimestamp(dayStr: string, h: number): number {
    const { year, month, day } = parseDayParts(dayStr)
    return new Date(year, month, day, h, h === 23 ? 59 : 0, 0, 0).getTime()
  }

  function chooseDay(dayStr: string, h = hour) {
    onSelect(toTimestamp(dayStr, h))
    setOpen(false)
  }

  function shiftMonth(delta: number) {
    const d = new Date(cursor.year, cursor.month + delta, 1)
    setCursor({ year: d.getFullYear(), month: d.getMonth() })
  }

  if (disabled) return tooltip ? <Tooltip content={tooltip}>{trigger}</Tooltip> : <>{trigger}</>

  const tomorrow = addDays(today, 1)
  const nextWeek = addDays(today, 7)

  return (
    <Popover
      open={open}
      tooltip={tooltip}
      onOpenChange={(next) => {
        if (next) {
          const p = parseDayParts(selectedDay || today)
          setCursor({ year: p.year, month: p.month })
          setHour(value ? new Date(value).getHours() : 18)
        }
        setOpen(next)
      }}
      className="task-date-popover"
      trigger={trigger}
    >
      <div className="task-popover-presets">
        <button
          type="button"
          className="task-popover-preset"
          data-active={selectedDay === today || undefined}
          onClick={() => chooseDay(today)}
        >
          <FlagIcon size={13} className="task-icon--urgent" />
          <span>{l('今天截止', 'Due today')}</span>
        </button>
        <button
          type="button"
          className="task-popover-preset"
          data-active={selectedDay === tomorrow || undefined}
          onClick={() => chooseDay(tomorrow)}
        >
          <FlagIcon size={13} />
          <span>{l('明天', 'Tomorrow')}</span>
        </button>
        <button
          type="button"
          className="task-popover-preset"
          data-active={selectedDay === nextWeek || undefined}
          onClick={() => chooseDay(nextWeek)}
        >
          <FlagIcon size={13} />
          <span>{l('一周后', 'In 1 week')}</span>
        </button>
      </div>

      <div className="task-mini-cal">
        <div className="task-mini-cal__head">
          <button
            type="button"
            aria-label={l('上个月', 'Previous month')}
            onClick={() => shiftMonth(-1)}
          >
            <ChevronRightIcon size={14} style={{ transform: 'rotate(180deg)' }} />
          </button>
          <strong>
            {locale === 'zh'
              ? `${cursor.year}年${cursor.month + 1}月`
              : new Date(cursor.year, cursor.month, 1).toLocaleDateString('en-US', {
                  month: 'short',
                  year: 'numeric'
                })}
          </strong>
          <button
            type="button"
            aria-label={l('下个月', 'Next month')}
            onClick={() => shiftMonth(1)}
          >
            <ChevronRightIcon size={14} />
          </button>
        </div>
        <div className="task-mini-cal__weekdays">
          {weekdays.map((w) => (
            <span key={w}>{w}</span>
          ))}
        </div>
        <div className="task-mini-cal__grid">
          {cells.map((cell) => (
            <button
              type="button"
              key={cell.dayStr}
              data-outside={!cell.inMonth || undefined}
              data-today={cell.dayStr === today || undefined}
              data-selected={cell.dayStr === selectedDay || undefined}
              onClick={() => chooseDay(cell.dayStr)}
            >
              {cell.dayNum}
            </button>
          ))}
        </div>
      </div>

      <div className="task-popover-hours" role="group" aria-label={l('截止时刻', 'Due time')}>
        {[12, 18, 21, 23].map((h) => (
          <button
            type="button"
            key={h}
            data-active={hour === h || undefined}
            onClick={() => {
              setHour(h)
              if (selectedDay) onSelect(toTimestamp(selectedDay, h))
            }}
          >
            {h === 23 ? '23:59' : `${String(h).padStart(2, '0')}:00`}
          </button>
        ))}
      </div>

      {value != null && (
        <button type="button" className="task-popover-clear" onClick={() => { onSelect(null); setOpen(false) }}>
          <CloseIcon size={12} />
          <span>{l('清除截止日期', 'Clear deadline')}</span>
        </button>
      )}
    </Popover>
  )
}
