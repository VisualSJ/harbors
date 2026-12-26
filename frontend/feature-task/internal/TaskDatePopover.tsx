import { useState, type ReactNode } from 'react'
import {
  CalendarIcon,
  ChevronRightIcon,
  CloseIcon,
  FlagIcon,
  ActionSurface,
  StarIcon,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import { localDay } from './task-planning.js'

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
  onSelect
}: {
  value?: string | null
  today: string
  disabled?: boolean
  tooltip?: ReactNode
  trigger: ReactNode
  onSelect: (next: string | null) => void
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
    <ActionSurface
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
        <v-button
          type="button"
          className="task-popover-preset"
          data-active={value === today ? 'true' : undefined}
          onClick={() => choose(today)}
        >
          <StarIcon size={13} fill="currentColor" className="task-icon--today" />
          <span>{l('今天', 'Today')}</span>
        </v-button>
        <v-button
          type="button"
          className="task-popover-preset"
          data-active={value === tomorrow ? 'true' : undefined}
          onClick={() => choose(tomorrow)}
        >
          <CalendarIcon size={13} />
          <span>{l('明天', 'Tomorrow')}</span>
        </v-button>
        <v-button
          type="button"
          className="task-popover-preset"
          data-active={value === nextMon ? 'true' : undefined}
          onClick={() => choose(nextMon)}
        >
          <CalendarIcon size={13} />
          <span>{l('下周一', 'Next Mon')}</span>
        </v-button>
      </div>

      <div className="task-mini-cal">
        <div className="task-mini-cal__head">
          <v-button
            type="button"
            aria-label={l('上个月', 'Previous month')}
            onClick={() => shiftMonth(-1)}
          >
            <ChevronRightIcon size={14} style={{ transform: 'rotate(180deg)' }} />
          </v-button>
          <strong>
            {locale === 'zh'
              ? `${cursor.year}年${cursor.month + 1}月`
              : new Date(cursor.year, cursor.month, 1).toLocaleDateString('en-US', {
                  month: 'short',
                  year: 'numeric'
                })}
          </strong>
          <v-button
            type="button"
            aria-label={l('下个月', 'Next month')}
            onClick={() => shiftMonth(1)}
          >
            <ChevronRightIcon size={14} />
          </v-button>
        </div>
        <div className="task-mini-cal__weekdays">
          {weekdays.map((w) => (
            <span key={w}>{w}</span>
          ))}
        </div>
        <div className="task-mini-cal__grid">
          {cells.map((cell) => (
            <v-button
              type="button"
              key={cell.dayStr}
              data-outside={!cell.inMonth ? 'true' : undefined}
              data-today={cell.dayStr === today ? 'true' : undefined}
              data-selected={cell.dayStr === value ? 'true' : undefined}
              onClick={() => choose(cell.dayStr)}
            >
              {cell.dayNum}
            </v-button>
          ))}
        </div>
      </div>

      {value && (
        <v-button type="button" className="task-popover-clear" onClick={() => choose(null)}>
          <CloseIcon size={12} />
          <span>{l('清除计划日期', 'Clear date')}</span>
        </v-button>
      )}
    </ActionSurface>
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
    <ActionSurface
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
        <v-button
          type="button"
          className="task-popover-preset"
          data-active={selectedDay === today ? 'true' : undefined}
          onClick={() => chooseDay(today)}
        >
          <FlagIcon size={13} className="task-icon--urgent" />
          <span>{l('今天截止', 'Due today')}</span>
        </v-button>
        <v-button
          type="button"
          className="task-popover-preset"
          data-active={selectedDay === tomorrow ? 'true' : undefined}
          onClick={() => chooseDay(tomorrow)}
        >
          <FlagIcon size={13} />
          <span>{l('明天', 'Tomorrow')}</span>
        </v-button>
        <v-button
          type="button"
          className="task-popover-preset"
          data-active={selectedDay === nextWeek ? 'true' : undefined}
          onClick={() => chooseDay(nextWeek)}
        >
          <FlagIcon size={13} />
          <span>{l('一周后', 'In 1 week')}</span>
        </v-button>
      </div>

      <div className="task-mini-cal">
        <div className="task-mini-cal__head">
          <v-button
            type="button"
            aria-label={l('上个月', 'Previous month')}
            onClick={() => shiftMonth(-1)}
          >
            <ChevronRightIcon size={14} style={{ transform: 'rotate(180deg)' }} />
          </v-button>
          <strong>
            {locale === 'zh'
              ? `${cursor.year}年${cursor.month + 1}月`
              : new Date(cursor.year, cursor.month, 1).toLocaleDateString('en-US', {
                  month: 'short',
                  year: 'numeric'
                })}
          </strong>
          <v-button
            type="button"
            aria-label={l('下个月', 'Next month')}
            onClick={() => shiftMonth(1)}
          >
            <ChevronRightIcon size={14} />
          </v-button>
        </div>
        <div className="task-mini-cal__weekdays">
          {weekdays.map((w) => (
            <span key={w}>{w}</span>
          ))}
        </div>
        <div className="task-mini-cal__grid">
          {cells.map((cell) => (
            <v-button
              type="button"
              key={cell.dayStr}
              data-outside={!cell.inMonth ? 'true' : undefined}
              data-today={cell.dayStr === today ? 'true' : undefined}
              data-selected={cell.dayStr === selectedDay ? 'true' : undefined}
              onClick={() => chooseDay(cell.dayStr)}
            >
              {cell.dayNum}
            </v-button>
          ))}
        </div>
      </div>

      <div className="task-popover-hours" role="group" aria-label={l('截止时刻', 'Due time')}>
        {[12, 18, 21, 23].map((h) => (
          <v-button
            type="button"
            key={h}
            data-active={hour === h ? 'true' : undefined}
            onClick={() => {
              setHour(h)
              if (selectedDay) onSelect(toTimestamp(selectedDay, h))
            }}
          >
            {h === 23 ? '23:59' : `${String(h).padStart(2, '0')}:00`}
          </v-button>
        ))}
      </div>

      {value != null && (
        <v-button type="button" className="task-popover-clear" onClick={() => { onSelect(null); setOpen(false) }}>
          <CloseIcon size={12} />
          <span>{l('清除截止日期', 'Clear deadline')}</span>
        </v-button>
      )}
    </ActionSurface>
  )
}
