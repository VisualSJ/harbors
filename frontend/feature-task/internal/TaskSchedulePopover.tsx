import { useState, type ReactNode } from 'react'
import {
  isRecurringSchedule,
  type DaemonAutostartResult,
  type TaskRecurrence,
  type TaskSchedule
} from '@harbor/contracts'
import {
  ClockIcon,
  PauseIcon,
  PlayIcon,
  ActionSurface,
  RepeatIcon,
  SegmentedControl,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import { localDay } from './task-planning.js'
import {
  browserTimeZone,
  formatScheduleNextRun
} from './task-view.js'

export type ScheduleDraftValue =
  | { readonly tier: 'none' }
  | { readonly tier: 'once'; readonly at: number }
  | { readonly tier: 'recurring'; readonly recurrence: TaskRecurrence }

type RecPattern = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'after_completion'

function localDateInputValue(ms: number): string {
  return localDay(new Date(ms))
}

function localTimeInputValue(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function parseDateAndTime(dateStr: string, timeStr: string): number | null {
  const [y, m, d] = dateStr.split('-').map(Number)
  const [hh, mm] = timeStr.split(':').map(Number)
  if (!y || !m || !d || !Number.isFinite(hh) || !Number.isFinite(mm)) return null
  const dt = new Date(y, m - 1, d, hh, mm, 0, 0)
  return Number.isNaN(dt.getTime()) ? null : dt.getTime()
}

function defaultOneShotMs(): number {
  const d = new Date(Date.now() + 60 * 60 * 1000)
  d.setMinutes(0, 0, 0)
  return d.getTime()
}

function derivePattern(rec?: TaskRecurrence): RecPattern {
  if (!rec) return 'daily'
  if (rec.mode === 'after_completion') return 'after_completion'
  if (rec.frequency === 'weekdays') return 'weekdays'
  if (rec.frequency === 'weekly') return 'weekly'
  if (rec.frequency === 'monthly') return 'monthly'
  return 'daily'
}

export function TaskSchedulePopover({
  schedule,
  today,
  hasBot = false,
  isRemoteBot = false,
  disabled,
  busy,
  blocked,
  tooltip,
  trigger,
  autostartState,
  onOpenSettings,
  onChange,
  onRunNow,
  onTogglePause
}: {
  schedule?: TaskSchedule
  today: string
  hasBot?: boolean
  isRemoteBot?: boolean
  disabled?: boolean
  busy?: boolean
  blocked?: boolean
  tooltip?: ReactNode
  trigger: ReactNode
  autostartState?: DaemonAutostartResult | null
  onOpenSettings?: (section: string) => void
  onChange: (next: ScheduleDraftValue) => void
  onRunNow?: () => void
  onTogglePause?: (paused: boolean) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [open, setOpen] = useState(false)

  const initialTier: 'none' | 'once' | 'recurring' = !schedule
    ? 'none'
    : isRecurringSchedule(schedule)
      ? 'recurring'
      : 'once'
  const [tier, setTier] = useState<'none' | 'once' | 'recurring'>(initialTier)

  const initialOnceMs = schedule && !isRecurringSchedule(schedule) ? schedule.at : defaultOneShotMs()
  const [onceDate, setOnceDate] = useState(() => localDateInputValue(initialOnceMs))
  const [onceTime, setOnceTime] = useState(() => localTimeInputValue(initialOnceMs))

  const existingRec = schedule?.recurrence
  const [pattern, setPattern] = useState<RecPattern>(() => derivePattern(existingRec))
  const [interval, setInterval] = useState<number>(() => existingRec?.interval ?? 1)
  const [afterDays, setAfterDays] = useState<number>(() => existingRec?.afterDays ?? 7)
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(() => {
    if (existingRec?.daysOfWeek?.length) return [...existingRec.daysOfWeek]
    const now = new Date()
    const iso = now.getDay() === 0 ? 7 : now.getDay()
    return [iso]
  })
  const [dayOfMonth, setDayOfMonth] = useState<number | 'last'>(
    () => existingRec?.dayOfMonth ?? new Date().getDate()
  )
  const [timeOfDay, setTimeOfDay] = useState<string>(() => existingRec?.timeOfDay ?? '09:00')
  const [timeZone, setTimeZone] = useState<string>(() => existingRec?.timeZone || browserTimeZone())
  const [missedPolicy, setMissedPolicy] = useState<NonNullable<TaskRecurrence['missedPolicy']>>(
    () => existingRec?.missedPolicy ?? (hasBot ? 'remind_only' : 'catch_up_once')
  )
  const [validationError, setValidationError] = useState('')

  function syncDraftFromProps() {
    const nextTier = !schedule ? 'none' : isRecurringSchedule(schedule) ? 'recurring' : 'once'
    setTier(nextTier)
    const onceBase = schedule && !isRecurringSchedule(schedule) ? schedule.at : defaultOneShotMs()
    setOnceDate(localDateInputValue(onceBase))
    setOnceTime(localTimeInputValue(onceBase))
    const rec = schedule?.recurrence
    setPattern(derivePattern(rec))
    setInterval(rec?.interval ?? 1)
    setAfterDays(rec?.afterDays ?? 7)
    if (rec?.daysOfWeek?.length) {
      setDaysOfWeek([...rec.daysOfWeek])
    } else {
      const now = new Date()
      setDaysOfWeek([now.getDay() === 0 ? 7 : now.getDay()])
    }
    setDayOfMonth(rec?.dayOfMonth ?? new Date().getDate())
    setTimeOfDay(rec?.timeOfDay ?? '09:00')
    setTimeZone(rec?.timeZone || browserTimeZone())
    setMissedPolicy(rec?.missedPolicy ?? (hasBot ? 'remind_only' : 'catch_up_once'))
    setValidationError('')
  }

  function applySchedule() {
    setValidationError('')
    if (tier === 'none') {
      onChange({ tier: 'none' })
      setOpen(false)
      return
    }
    if (tier === 'once') {
      const at = parseDateAndTime(onceDate, onceTime)
      if (at === null) {
        setValidationError(l('请填写有效的日期与时间', 'Please enter a valid date and time'))
        return
      }
      onChange({ tier: 'once', at })
      setOpen(false)
      return
    }
    const cleanTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay) ? timeOfDay : '09:00'
    const baseMissed = hasBot ? missedPolicy : 'catch_up_once'
    const preservedLaunch = hasBot && existingRec?.nativeLaunchMode
      ? { nativeLaunchMode: existingRec.nativeLaunchMode }
      : hasBot && existingRec?.launchSafetyMode
        ? { launchSafetyMode: existingRec.launchSafetyMode }
        : {}
    let rec: TaskRecurrence
    if (pattern === 'after_completion') {
      rec = {
        mode: 'after_completion',
        afterDays: Math.max(1, Math.min(365, Math.floor(afterDays) || 1)),
        timeOfDay: cleanTime,
        timeZone,
        missedPolicy: baseMissed,
        ...preservedLaunch
      }
    } else if (pattern === 'weekdays') {
      rec = {
        mode: 'calendar',
        frequency: 'weekdays',
        timeOfDay: cleanTime,
        timeZone,
        missedPolicy: baseMissed,
        ...preservedLaunch
      }
    } else if (pattern === 'weekly') {
      const sortedDays = [...new Set(daysOfWeek)].filter((d) => d >= 1 && d <= 7).sort((a, b) => a - b)
      rec = {
        mode: 'calendar',
        frequency: 'weekly',
        daysOfWeek: sortedDays.length ? sortedDays : [1],
        timeOfDay: cleanTime,
        timeZone,
        missedPolicy: baseMissed,
        ...preservedLaunch
      }
    } else if (pattern === 'monthly') {
      rec = {
        mode: 'calendar',
        frequency: 'monthly',
        dayOfMonth:
          dayOfMonth === 'last'
            ? 'last'
            : Math.max(1, Math.min(31, Math.floor(dayOfMonth) || 1)),
        timeOfDay: cleanTime,
        timeZone,
        missedPolicy: baseMissed,
        ...preservedLaunch
      }
    } else {
      rec = {
        mode: 'calendar',
        frequency: 'daily',
        interval: Math.max(1, Math.min(365, Math.floor(interval) || 1)),
        timeOfDay: cleanTime,
        timeZone,
        missedPolicy: baseMissed,
        ...preservedLaunch
      }
    }
    onChange({ tier: 'recurring', recurrence: rec })
    setOpen(false)
  }

  if (disabled) return tooltip ? <Tooltip content={tooltip}>{trigger}</Tooltip> : <>{trigger}</>

  const localTz = browserTimeZone()
  const nextRun = schedule ? formatScheduleNextRun(schedule, locale) : undefined
  const weekdayChoices: readonly { readonly iso: number; readonly zh: string; readonly en: string }[] = [
    { iso: 1, zh: '一', en: 'Mo' },
    { iso: 2, zh: '二', en: 'Tu' },
    { iso: 3, zh: '三', en: 'We' },
    { iso: 4, zh: '四', en: 'Th' },
    { iso: 5, zh: '五', en: 'Fr' },
    { iso: 6, zh: '六', en: 'Sa' },
    { iso: 7, zh: '日', en: 'Su' }
  ]
  const showAutostartTip =
    Boolean(autostartState && !autostartState.enabled) &&
    (tier !== 'none' || Boolean(schedule && !schedule.paused))

  return (
    <ActionSurface
      open={open}
      tooltip={tooltip}
      onOpenChange={(next) => {
        if (next) syncDraftFromProps()
        setOpen(next)
      }}
      className="task-schedule-popover"
      trigger={trigger}
    >
      <div className="task-schedule-popover__body" data-testid="task-schedule-popover">
        <SegmentedControl
          size="sm"
          ariaLabel={l('定时模式', 'Schedule mode')}
          value={tier}
          options={[
            { value: 'none', label: l('不定时', 'None') },
            { value: 'once', label: l('单次定时', 'One-time') },
            { value: 'recurring', label: l('循环定时', 'Recurring') }
          ]}
          onChange={(next) => {
            setTier(next as 'none' | 'once' | 'recurring')
            setValidationError('')
          }}
        />

        {tier === 'none' && (
          <p className="task-schedule-popover__hint">
            {l(
              '仅按人工排期展示，不会到点自动触发或拉起会话。',
              'Manual planning only — will not trigger automatically.'
            )}
          </p>
        )}

        {tier === 'once' && (
          <div className="task-schedule-popover__grid">
            <label className="recurring-control">
              <span className="recurring-control__label">{l('触发日期', 'Trigger date')}</span>
              <input
                type="date"
                className="recurring-input"
                aria-label={l('触发日期', 'Trigger date')}
                min={today}
                value={onceDate}
                onChange={(e) => setOnceDate(e.target.value)}
              />
            </label>
            <label className="recurring-control">
              <span className="recurring-control__label">{l('触发时刻', 'Trigger time')}</span>
              <input
                type="time"
                className="recurring-input"
                aria-label={l('触发时刻', 'Trigger time')}
                value={onceTime}
                onChange={(e) => setOnceTime(e.target.value)}
              />
            </label>
          </div>
        )}

        {tier === 'recurring' && (
          <div className="task-schedule-popover__fields">
            <div className="task-schedule-popover__grid">
              <div className="recurring-control">
                <span className="recurring-control__label">{l('循环频率', 'Repeat')}</span>
                <v-select className="hb-select hb-select--default"
                  aria-label={l('循环频率', 'Repeat frequency')}
                  value={pattern}
                  options={[
                    { value: 'daily', label: l('按天（每天 / 每 N 天）', 'Daily / Every N days') },
                    { value: 'weekdays', label: l('每个工作日（一至五）', 'Weekdays (Mon–Fri)') },
                    { value: 'weekly', label: l('每周指定星期', 'Weekly on days') },
                    { value: 'monthly', label: l('每月指定日期 / 月末', 'Monthly') },
                    { value: 'after_completion', label: l('完成后隔 N 天', 'After completion') }
                  ]}
                  onchange={({ detail: { value: v } }) => setPattern(v as RecPattern)}
                />
              </div>

              <label className="recurring-control">
                <span className="recurring-control__label">{l('触发时刻', 'Trigger time')}</span>
                <input
                  type="time"
                  className="recurring-input"
                  aria-label={l('触发时刻', 'Trigger time')}
                  value={timeOfDay}
                  onChange={(e) => setTimeOfDay(e.target.value)}
                />
              </label>
            </div>

            {pattern === 'daily' && (
              <label className="recurring-control">
                <span className="recurring-control__label">{l('间隔天数', 'Every N days')}</span>
                <v-number
                  min={1}
                  max={365}
                  className="recurring-input"
                  aria-label={l('间隔天数', 'Interval days')}
                  value={interval}
                  oninput={(e) => setInterval(Math.max(1, Number(e.detail.value) || 1))}
                />
              </label>
            )}

            {pattern === 'after_completion' && (
              <label className="recurring-control">
                <span className="recurring-control__label">{l('完成后间隔天数', 'Days after completion')}</span>
                <v-number
                  min={1}
                  max={365}
                  className="recurring-input"
                  aria-label={l('完成后间隔天数', 'Days after completion')}
                  value={afterDays}
                  oninput={(e) => setAfterDays(Math.max(1, Number(e.detail.value) || 1))}
                />
              </label>
            )}

            {pattern === 'weekly' && (
              <div className="recurring-control">
                <span className="recurring-control__label">{l('重复星期', 'Days of week')}</span>
                <div className="recurring-weekdays" role="group" aria-label={l('重复星期', 'Days of week')}>
                  {weekdayChoices.map((wd) => {
                    const active = daysOfWeek.includes(wd.iso)
                    return (
                      <v-button
                        type="button"
                        key={wd.iso}
                        className="recurring-weekday-pill"
                        data-active={active ? 'true' : undefined}
                        aria-pressed={String(active)}
                        onClick={() => {
                          setDaysOfWeek((prev) => {
                            if (prev.includes(wd.iso)) {
                              const remaining = prev.filter((d) => d !== wd.iso)
                              return remaining.length ? remaining : prev
                            }
                            return [...prev, wd.iso].sort((a, b) => a - b)
                          })
                        }}
                      >
                        {l(wd.zh, wd.en)}
                      </v-button>
                    )
                  })}
                </div>
              </div>
            )}

            {pattern === 'monthly' && (
              <div className="task-schedule-popover__grid">
                <div className="recurring-control">
                  <span className="recurring-control__label">{l('每月日期', 'Day of month')}</span>
                  <v-select className="hb-select hb-select--default"
                    aria-label={l('每月日期模式', 'Monthly day mode')}
                    value={dayOfMonth === 'last' ? 'last' : 'specific'}
                    options={[
                      { value: 'specific', label: l('指定几号（短月自动对齐月末）', 'Specific day') },
                      { value: 'last', label: l('每月最后一天（月末）', 'Last day of month') }
                    ]}
                    onchange={({ detail: { value: v } }) =>
                      setDayOfMonth(v === 'last' ? 'last' : new Date().getDate())}
                  />
                </div>
                {dayOfMonth !== 'last' && (
                  <label className="recurring-control">
                    <span className="recurring-control__label">{l('号数 (1–31)', 'Day (1–31)')}</span>
                    <v-number
                      min={1}
                      max={31}
                      className="recurring-input"
                      aria-label={l('每月号数', 'Day number')}
                      value={dayOfMonth}
                      oninput={(e) =>
                        setDayOfMonth(Math.max(1, Math.min(31, Number(e.detail.value) || 1)))
                      }
                    />
                  </label>
                )}
              </div>
            )}

            {hasBot && (
              <div className="recurring-control">
                <span className="recurring-control__label">{l('错过触发时', 'When missed')}</span>
                <v-select className="hb-select hb-select--default"
                  aria-label={l('错过策略', 'Missed run policy')}
                  value={missedPolicy}
                  options={[
                    { value: 'remind_only', label: l('仅提醒，待确认补跑（默认）', 'Remind only (default)') },
                    { value: 'catch_up_once', label: l('2 小时内自动补跑 1 次', 'Auto catch-up within 2h') },
                    { value: 'skip', label: l('直接跳过，等下一周期', 'Skip until next cycle') }
                  ]}
                  onchange={({ detail: { value: v } }) =>
                    setMissedPolicy(v as NonNullable<TaskRecurrence['missedPolicy']>)}
                />
              </div>
            )}

            {timeZone !== localTz && (
              <div className="task-schedule-popover__tz">
                <span>
                  {l(
                    `规则时区：${timeZone}（本机为 ${localTz}）`,
                    `Rule timezone: ${timeZone} (local: ${localTz})`
                  )}
                </span>
                <v-button
                  type="button"
                  className="task-schedule-popover__link"
                  onClick={() => setTimeZone(localTz)}
                >
                  {l('改为本机时区', 'Use local')}
                </v-button>
              </div>
            )}

            {hasBot && isRemoteBot && (
              <p className="task-schedule-popover__hint">
                {l(
                  '跨主机 Bot 由归属主机按时单点触发；模型与思考强度默认继承该 Bot，启动权限可直接在属性栏调整。',
                  'Remote Bot triggers on its owning host. Model & effort inherit from the Bot; adjust permission in the attribute bar.'
                )}
              </p>
            )}
          </div>
        )}

        {schedule && nextRun && (
          <div className="task-schedule-popover__status">
            <span>
              {isRecurringSchedule(schedule) ? <RepeatIcon size={12} aria-hidden /> : <ClockIcon size={12} aria-hidden />}
              {schedule.paused
                ? l('定时已暂停', 'Schedule paused')
                : l(`下次触发：${nextRun.label}`, `Next run: ${nextRun.label}`)}
              {nextRun.timeZoneHint ? ` (${nextRun.timeZoneHint})` : ''}
            </span>
          </div>
        )}

        {showAutostartTip && (
          <div className="task-schedule-popover__autostart">
            <span>
              {autostartState?.state === 'error'
                ? l('开机自启异常，关机后可能错过后台定时。', 'Autostart error — scheduled runs may miss after reboot.')
                : l('未开启开机自启，后台停止期间的定时将在下次启动时按错过策略处理。', 'Login autostart is off; due runs follow missed policy on next launch.')}
            </span>
            {onOpenSettings && autostartState?.supported && (
              <v-button
                type="button"
                className="task-schedule-popover__link"
                onClick={() => {
                  setOpen(false)
                  onOpenSettings('autostart')
                }}
              >
                {l('去设置', 'Settings')}
              </v-button>
            )}
          </div>
        )}

        {validationError && <p className="task-schedule-popover__error" role="alert">{validationError}</p>}

        <div className="task-schedule-popover__footer">
          <div className="task-schedule-popover__quick">
            {schedule && onRunNow && (
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                size="sm"
                disabled={busy || blocked}
                onClick={() => {
                  onRunNow()
                  setOpen(false)
                }}
              >
                <PlayIcon size={11} aria-hidden />
                {l('立即运行一次', 'Run now')}
              </v-button>
            )}
            {schedule && onTogglePause && (
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                size="sm"
                disabled={busy}
                onClick={() => {
                  onTogglePause(!schedule.paused)
                  setOpen(false)
                }}
              >
                {schedule.paused ? <PlayIcon size={11} aria-hidden /> : <PauseIcon size={11} aria-hidden />}
                {schedule.paused ? l('恢复', 'Resume') : l('暂停', 'Pause')}
              </v-button>
            )}
          </div>
          <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" disabled={busy} onClick={applySchedule}>
            {tier === 'none' ? l('取消定时', 'Clear') : l('确定', 'Apply')}
          </v-button>
        </div>
      </div>
    </ActionSurface>
  )
}
