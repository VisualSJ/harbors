import {
  isRecurringSchedule,
  type TaskRecurrence,
  type TaskRecurrenceMissedPolicy,
  type TaskSchedule
} from '@harbor/contracts'

export const ON_TIME_WINDOW_MS = 15 * 60_000
export const BOT_CATCH_UP_MAX_LAG_MS = 2 * 3_600_000
export const STALE_CUTOFF_MS = 7 * 86_400_000
export const DEFAULT_TIME_OF_DAY = '09:00'

export { isRecurringSchedule }

export interface ZonedParts {
  readonly year: number
  readonly month: number // 1..12
  readonly day: number // 1..31
  readonly hour: number // 0..23
  readonly minute: number // 0..59
  readonly second: number // 0..59
  readonly isoWeekday: number // 1=Mon..7=Sun
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7
}

export function resetChecklistChecks(acceptance: string): string {
  if (!acceptance) return acceptance
  return acceptance.replace(/^(\s*(?:[-*•]\s*)?)\[[xX]\]/gm, '$1[ ]')
}

export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

export function getZonedParts(ms: number, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23'
  })
  const parts = fmt.formatToParts(new Date(ms))
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? ''
  const rawHour = Number(pick('hour'))
  return {
    year: Number(pick('year')),
    month: Number(pick('month')),
    day: Number(pick('day')),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(pick('minute')),
    second: Number(pick('second')),
    isoWeekday: WEEKDAY_MAP[pick('weekday')] ?? 1
  }
}

export function parseTimeOfDay(value?: string): { readonly hour: number; readonly minute: number } {
  const clean = value ?? DEFAULT_TIME_OF_DAY
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clean)
  if (!match) throw Error('触发时刻格式无效，请使用 HH:mm（例如 09:00）')
  return { hour: Number(match[1]), minute: Number(match[2]) }
}

export function formatTimeOfDay(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

export function zonedLocalToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let guess = targetAsUtc
  const seen = new Set<number>()
  for (let i = 0; i < 6; i++) {
    const p = getZonedParts(guess, timeZone)
    const guessAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0)
    const diff = targetAsUtc - guessAsUtc
    if (diff === 0) return guess
    seen.add(guess)
    const next = guess + diff
    // Spring-forward DST gap (non-existent wall time): deterministically advance to the post-gap instant.
    if (seen.has(next)) {
      return Math.max(guess, next)
    }
    guess = next
  }
  return guess
}

export function formatScheduledRunLabel(ms: number, timeZone?: string): string {
  const tz = timeZone && isValidTimeZone(timeZone) ? timeZone : localTimeZone()
  const p = getZonedParts(ms, tz)
  const mm = String(p.month).padStart(2, '0')
  const dd = String(p.day).padStart(2, '0')
  const hh = String(p.hour).padStart(2, '0')
  const min = String(p.minute).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function effectiveDayOfMonth(year: number, month: number, target: number | 'last'): number {
  const max = daysInMonth(year, month)
  if (target === 'last') return max
  return Math.min(Math.max(1, target), max)
}

function addCalendarDays(year: number, month: number, day: number, delta: number) {
  const d = new Date(Date.UTC(year, month - 1, day + delta))
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
}

function dayEpochNumber(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000)
}

export function effectiveMissedPolicy(
  recurrence: TaskRecurrence | undefined,
  hasBot: boolean
): TaskRecurrenceMissedPolicy {
  if (recurrence?.missedPolicy) return recurrence.missedPolicy
  return hasBot ? 'remind_only' : 'catch_up_once'
}

export function normalizeRecurrence(
  input: TaskRecurrence | undefined,
  legacyMinutes: number | undefined,
  hasBot: boolean,
  anchorMs: number
): TaskRecurrence {
  const tz = input?.timeZone?.trim() || localTimeZone()
  if (!isValidTimeZone(tz)) throw Error(`无效时区：${tz}`)

  if (!input) {
    const minutes = legacyMinutes
    if (!minutes || !Number.isFinite(minutes) || minutes < 1) {
      throw Error('循环间隔分钟数无效')
    }
    return {
      mode: 'calendar',
      frequency: 'custom_minutes',
      minutes,
      timeZone: tz,
      missedPolicy: hasBot ? 'remind_only' : 'catch_up_once'
    }
  }

  const timeOfDay = input.timeOfDay ?? DEFAULT_TIME_OF_DAY
  if (input.nativeLaunchMode && input.launchSafetyMode) throw Error('请选择一种启动模式')
  parseTimeOfDay(timeOfDay)
  const missedPolicy = input.missedPolicy ?? (hasBot ? 'remind_only' : 'catch_up_once')
  const launchSafetyMode = input.launchSafetyMode

  if (input.mode === 'after_completion') {
    const afterDays = input.afterDays ?? 1
    if (!Number.isInteger(afterDays) || afterDays < 1 || afterDays > 365) {
      throw Error('完成后间隔天数须在 1–365 之间')
    }
    return {
      mode: 'after_completion',
      afterDays,
      timeOfDay,
      timeZone: tz,
      missedPolicy,
      ...(launchSafetyMode ? { launchSafetyMode } : {}),
      ...(input.nativeLaunchMode ? { nativeLaunchMode: input.nativeLaunchMode } : {})
    }
  }

  const frequency = input.frequency ?? (input.minutes || legacyMinutes ? 'custom_minutes' : 'daily')
  const anchorParts = getZonedParts(anchorMs, tz)
  if (frequency === 'custom_minutes') {
    const minutes = input.minutes ?? legacyMinutes
    if (!minutes || !Number.isInteger(minutes) || minutes < 1 || minutes > 525600) {
      throw Error('循环间隔分钟数须在 1–525600 之间')
    }
    return {
      mode: 'calendar',
      frequency: 'custom_minutes',
      minutes,
      timeZone: tz,
      missedPolicy,
      ...(launchSafetyMode ? { launchSafetyMode } : {}),
      ...(input.nativeLaunchMode ? { nativeLaunchMode: input.nativeLaunchMode } : {})
    }
  }
  if (frequency === 'weekly') {
    const rawDays = input.daysOfWeek?.length ? input.daysOfWeek : [anchorParts.isoWeekday]
    const daysOfWeek = [...new Set(rawDays)].sort((a, b) => a - b)
    if (daysOfWeek.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
      throw Error('每周重复日须在 1–7（周一至周日）之间')
    }
    return {
      mode: 'calendar',
      frequency: 'weekly',
      daysOfWeek,
      timeOfDay,
      timeZone: tz,
      missedPolicy,
      ...(launchSafetyMode ? { launchSafetyMode } : {}),
      ...(input.nativeLaunchMode ? { nativeLaunchMode: input.nativeLaunchMode } : {})
    }
  }
  if (frequency === 'monthly') {
    const dayOfMonth = input.dayOfMonth ?? anchorParts.day
    if (dayOfMonth !== 'last' && (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31)) {
      throw Error('每月重复日须为 1–31 或 last（月末）')
    }
    return {
      mode: 'calendar',
      frequency: 'monthly',
      dayOfMonth,
      timeOfDay,
      timeZone: tz,
      missedPolicy,
      ...(launchSafetyMode ? { launchSafetyMode } : {}),
      ...(input.nativeLaunchMode ? { nativeLaunchMode: input.nativeLaunchMode } : {})
    }
  }
  if (frequency === 'weekdays') {
    return {
      mode: 'calendar',
      frequency: 'weekdays',
      timeOfDay,
      timeZone: tz,
      missedPolicy,
      ...(launchSafetyMode ? { launchSafetyMode } : {}),
      ...(input.nativeLaunchMode ? { nativeLaunchMode: input.nativeLaunchMode } : {})
    }
  }
  const interval = input.interval ?? 1
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) {
    throw Error('每天间隔须在 1–365 天之间')
  }
  return {
    mode: 'calendar',
    frequency: 'daily',
    interval,
    timeOfDay,
    timeZone: tz,
    missedPolicy,
    ...(launchSafetyMode ? { launchSafetyMode } : {}),
    ...(input.nativeLaunchMode ? { nativeLaunchMode: input.nativeLaunchMode } : {})
  }
}

export function calendarSlotKey(occMs: number, recurrence: TaskRecurrence): string {
  const tz = recurrence.timeZone || localTimeZone()
  const p = getZonedParts(occMs, tz)
  const mm = String(p.month).padStart(2, '0')
  const dd = String(p.day).padStart(2, '0')
  const hh = String(p.hour).padStart(2, '0')
  const min = String(p.minute).padStart(2, '0')
  return `${p.year}-${mm}-${dd}T${hh}-${min}`
}

export function zonedDayString(ms: number, timeZone?: string): string {
  const tz = timeZone && isValidTimeZone(timeZone) ? timeZone : localTimeZone()
  const p = getZonedParts(ms, tz)
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

export function nextCalendarOccurrenceAtOrAfter(
  fromMs: number,
  recurrence: TaskRecurrence,
  anchorMs = fromMs
): number {
  const tz = recurrence.timeZone || localTimeZone()
  const freq = recurrence.frequency ?? 'daily'
  if (freq === 'custom_minutes') {
    const step = (recurrence.minutes ?? 60) * 60_000
    if (fromMs <= anchorMs) return anchorMs
    const slots = Math.ceil((fromMs - anchorMs) / step)
    return anchorMs + slots * step
  }

  const { hour, minute } = parseTimeOfDay(recurrence.timeOfDay)
  const startParts = getZonedParts(fromMs, tz)

  if (freq === 'daily') {
    const interval = Math.max(1, recurrence.interval ?? 1)
    const anchorParts = getZonedParts(anchorMs, tz)
    const anchorDay = dayEpochNumber(anchorParts.year, anchorParts.month, anchorParts.day)
    const startDay = dayEpochNumber(startParts.year, startParts.month, startParts.day)
    const diff = startDay - anchorDay
    const steps = diff > 0 ? Math.floor(diff / interval) * interval : 0
    for (let k = steps; k <= steps + interval * 2; k += interval) {
      const d = addCalendarDays(anchorParts.year, anchorParts.month, anchorParts.day, k)
      const ms = zonedLocalToUtcMs(d.year, d.month, d.day, hour, minute, tz)
      if (ms >= fromMs) return ms
    }
    const fallback = addCalendarDays(startParts.year, startParts.month, startParts.day, interval)
    return zonedLocalToUtcMs(fallback.year, fallback.month, fallback.day, hour, minute, tz)
  }

  if (freq === 'weekdays' || freq === 'weekly') {
    const allowed = new Set(
      freq === 'weekdays' ? [1, 2, 3, 4, 5] : (recurrence.daysOfWeek?.length ? recurrence.daysOfWeek : [1])
    )
    for (let offset = 0; offset <= 14; offset++) {
      const d = addCalendarDays(startParts.year, startParts.month, startParts.day, offset)
      const ms = zonedLocalToUtcMs(d.year, d.month, d.day, hour, minute, tz)
      if (ms < fromMs) continue
      const wd = getZonedParts(ms, tz).isoWeekday
      if (allowed.has(wd)) return ms
    }
    const fallback = addCalendarDays(startParts.year, startParts.month, startParts.day, 1)
    return zonedLocalToUtcMs(fallback.year, fallback.month, fallback.day, hour, minute, tz)
  }

  // monthly (handles 29..31 short-month clamping & 'last')
  const target = recurrence.dayOfMonth ?? 1
  for (let mOffset = 0; mOffset <= 14; mOffset++) {
    const totalMonths = startParts.year * 12 + (startParts.month - 1) + mOffset
    const year = Math.floor(totalMonths / 12)
    const month = (totalMonths % 12) + 1
    const day = effectiveDayOfMonth(year, month, target)
    const ms = zonedLocalToUtcMs(year, month, day, hour, minute, tz)
    if (ms >= fromMs) return ms
  }
  return fromMs + 86_400_000
}

export function nextCalendarOccurrenceAfter(
  afterMs: number,
  recurrence: TaskRecurrence,
  anchorMs = afterMs
): number {
  const freq = recurrence.frequency ?? 'daily'
  if (freq === 'custom_minutes') {
    const step = (recurrence.minutes ?? 60) * 60_000
    const slots = Math.floor((afterMs - anchorMs) / step) + 1
    return anchorMs + Math.max(1, slots) * step
  }
  return nextCalendarOccurrenceAtOrAfter(afterMs + 60_000, recurrence, anchorMs)
}

export function latestDueCalendarOccurrence(
  scheduledAtMs: number,
  tickNowMs: number,
  recurrence: TaskRecurrence,
  anchorMs = scheduledAtMs
): { readonly occMs: number; readonly slotKey: string; readonly nextAtMs: number; readonly skippedCount: number } {
  const freq = recurrence.frequency ?? 'daily'
  if (freq === 'custom_minutes') {
    const step = (recurrence.minutes ?? 60) * 60_000
    const base = anchorMs
    const firstSlot = Math.max(0, Math.floor((scheduledAtMs - base) / step))
    const lastSlot = Math.floor((tickNowMs - base) / step)
    const occMs = base + lastSlot * step
    const nextAtMs = base + (lastSlot + 1) * step
    return {
      occMs,
      slotKey: String(lastSlot),
      nextAtMs,
      skippedCount: Math.max(0, lastSlot - firstSlot)
    }
  }

  let occMs = scheduledAtMs
  let count = 0
  let cursor = scheduledAtMs
  // Fast-forward huge gaps (> 30 days) for daily rules so downtime of years completes in O(1)
  if (freq === 'daily' && tickNowMs - cursor > 30 * 86_400_000) {
    const tz = recurrence.timeZone || localTimeZone()
    const { hour, minute } = parseTimeOfDay(recurrence.timeOfDay)
    const interval = Math.max(1, recurrence.interval ?? 1)
    const anchorParts = getZonedParts(anchorMs, tz)
    const nowParts = getZonedParts(tickNowMs, tz)
    const diffDays =
      dayEpochNumber(nowParts.year, nowParts.month, nowParts.day) -
      dayEpochNumber(anchorParts.year, anchorParts.month, anchorParts.day)
    const jumpSteps = Math.max(0, Math.floor((diffDays - interval * 2) / interval))
    if (jumpSteps > 0) {
      const jumpedDay = addCalendarDays(anchorParts.year, anchorParts.month, anchorParts.day, jumpSteps * interval)
      const jumpedMs = zonedLocalToUtcMs(jumpedDay.year, jumpedDay.month, jumpedDay.day, hour, minute, tz)
      if (jumpedMs > cursor && jumpedMs <= tickNowMs) {
        count += jumpSteps
        cursor = jumpedMs
        occMs = jumpedMs
      }
    }
  }

  // Fast-forward large gaps for monthly / weekly / weekdays by jumping close to tickNow - 14d
  if (tickNowMs - cursor > 45 * 86_400_000) {
    const nearMs = tickNowMs - 14 * 86_400_000
    const jumped = nextCalendarOccurrenceAtOrAfter(nearMs, recurrence, anchorMs)
    if (jumped > cursor && jumped <= tickNowMs) {
      count += 1
      cursor = jumped
      occMs = jumped
    }
  }

  for (let i = 0; i < 4000; i++) {
    const next = nextCalendarOccurrenceAfter(cursor, recurrence, anchorMs)
    if (next > tickNowMs) {
      return {
        occMs,
        slotKey: calendarSlotKey(occMs, recurrence),
        nextAtMs: next,
        skippedCount: Math.max(0, count)
      }
    }
    occMs = next
    cursor = next
    count += 1
  }
  const nextAtMs = nextCalendarOccurrenceAfter(tickNowMs, recurrence, anchorMs)
  return {
    occMs,
    slotKey: calendarSlotKey(occMs, recurrence),
    nextAtMs,
    skippedCount: Math.max(0, count)
  }
}

export function computeAfterCompletionAt(doneAtMs: number, recurrence: TaskRecurrence): number {
  const tz = recurrence.timeZone || localTimeZone()
  const { hour, minute } = parseTimeOfDay(recurrence.timeOfDay)
  const afterDays = Math.max(1, recurrence.afterDays ?? 1)
  const p = getZonedParts(doneAtMs, tz)
  const nextDate = addCalendarDays(p.year, p.month, p.day, afterDays)
  return zonedLocalToUtcMs(nextDate.year, nextDate.month, nextDate.day, hour, minute, tz)
}

export function scheduleHasBot(schedule: TaskSchedule | undefined, assigneeBotId?: string | null): boolean {
  return Boolean(schedule && assigneeBotId)
}
