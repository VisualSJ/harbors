import { describe, expect, it } from 'vitest'
import {
  BOT_CATCH_UP_MAX_LAG_MS,
  ON_TIME_WINDOW_MS,
  STALE_CUTOFF_MS,
  computeAfterCompletionAt,
  createTaskService,
  daysInMonth,
  effectiveDayOfMonth,
  getZonedParts,
  latestDueCalendarOccurrence,
  nextCalendarOccurrenceAtOrAfter,
  resetChecklistChecks,
  zonedLocalToUtcMs
} from '../../../../core/task/index.js'

const TZ = 'UTC'

describe('calendar recurrence math', () => {
  it('computes daily, weekdays, weekly, monthly short-month/leap-year clamping, and after_completion', () => {
    // 2026-01-30 is Friday
    const fri = zonedLocalToUtcMs(2026, 1, 30, 10, 0, TZ)
    expect(getZonedParts(fri, TZ).isoWeekday).toBe(5)

    // weekdays skips Sat/Sun -> Mon 2026-02-02 09:00
    const nextWd = nextCalendarOccurrenceAtOrAfter(fri, {
      mode: 'calendar',
      frequency: 'weekdays',
      timeOfDay: '09:00',
      timeZone: TZ
    })
    expect(getZonedParts(nextWd, TZ)).toMatchObject({
      year: 2026,
      month: 2,
      day: 2,
      hour: 9,
      minute: 0,
      isoWeekday: 1
    })

    // daily every 3 days anchored at 2026-01-30 09:00
    const anchor = zonedLocalToUtcMs(2026, 1, 30, 9, 0, TZ)
    const nextDaily3 = nextCalendarOccurrenceAtOrAfter(fri, {
      mode: 'calendar',
      frequency: 'daily',
      interval: 3,
      timeOfDay: '09:00',
      timeZone: TZ
    }, anchor)
    expect(getZonedParts(nextDaily3, TZ)).toMatchObject({ year: 2026, month: 2, day: 2, hour: 9 })

    // weekly Mon/Fri
    const sat = zonedLocalToUtcMs(2026, 1, 31, 9, 0, TZ)
    const nextWeekly = nextCalendarOccurrenceAtOrAfter(sat, {
      mode: 'calendar',
      frequency: 'weekly',
      daysOfWeek: [1, 5],
      timeOfDay: '14:30',
      timeZone: TZ
    })
    expect(getZonedParts(nextWeekly, TZ)).toMatchObject({
      year: 2026,
      month: 2,
      day: 2,
      hour: 14,
      minute: 30,
      isoWeekday: 1
    })

    // monthly 31 clamped in non-leap Feb 2026 (28), leap Feb 2024 (29), Apr (30), and 'last'
    expect(daysInMonth(2026, 2)).toBe(28)
    expect(daysInMonth(2024, 2)).toBe(29)
    expect(effectiveDayOfMonth(2026, 2, 31)).toBe(28)
    expect(effectiveDayOfMonth(2024, 2, 31)).toBe(29)
    expect(effectiveDayOfMonth(2026, 4, 31)).toBe(30)
    expect(effectiveDayOfMonth(2026, 4, 'last')).toBe(30)

    const febClamped = nextCalendarOccurrenceAtOrAfter(
      zonedLocalToUtcMs(2026, 2, 1, 0, 0, TZ),
      { mode: 'calendar', frequency: 'monthly', dayOfMonth: 31, timeOfDay: '09:30', timeZone: TZ }
    )
    expect(getZonedParts(febClamped, TZ)).toMatchObject({ year: 2026, month: 2, day: 28, hour: 9, minute: 30 })

    // leap year Feb 2024
    const febLeap = nextCalendarOccurrenceAtOrAfter(
      zonedLocalToUtcMs(2024, 2, 1, 0, 0, TZ),
      { mode: 'calendar', frequency: 'monthly', dayOfMonth: 31, timeOfDay: '09:30', timeZone: TZ }
    )
    expect(getZonedParts(febLeap, TZ)).toMatchObject({ year: 2024, month: 2, day: 29, hour: 9, minute: 30 })

    // after_completion
    const nextAfter = computeAfterCompletionAt(zonedLocalToUtcMs(2026, 5, 10, 18, 0, TZ), {
      mode: 'after_completion',
      afterDays: 14,
      timeOfDay: '09:00',
      timeZone: TZ
    })
    expect(getZonedParts(nextAfter, TZ)).toMatchObject({ year: 2026, month: 5, day: 24, hour: 9, minute: 0 })

    // checklist reset
    expect(resetChecklistChecks('- [x] Done\n- [X] Also done\n- [ ] Open\nPlain note')).toBe(
      '- [ ] Done\n- [ ] Also done\n- [ ] Open\nPlain note'
    )

    // coalescing 10 missed daily occurrences returns strictly the latest 1
    const start = zonedLocalToUtcMs(2026, 3, 1, 9, 0, TZ)
    const after10 = zonedLocalToUtcMs(2026, 3, 10, 11, 0, TZ)
    const coalesced = latestDueCalendarOccurrence(start, after10, {
      mode: 'calendar',
      frequency: 'daily',
      interval: 1,
      timeOfDay: '09:00',
      timeZone: TZ
    })
    expect(coalesced.slotKey).toBe('2026-03-10T09-00')
    expect(getZonedParts(coalesced.nextAtMs, TZ)).toMatchObject({ year: 2026, month: 3, day: 11, hour: 9 })
  })

  it('handles non-UTC (Asia/Shanghai) and DST transitions (America/New_York spring-forward & fall-back) deterministically', () => {
    // Asia/Shanghai (+08:00): 2026-06-01 09:00 CST === 2026-06-01T01:00:00Z
    const sh = zonedLocalToUtcMs(2026, 6, 1, 9, 0, 'Asia/Shanghai')
    expect(new Date(sh).toISOString()).toBe('2026-06-01T01:00:00.000Z')
    expect(getZonedParts(sh, 'Asia/Shanghai')).toMatchObject({
      year: 2026,
      month: 6,
      day: 1,
      hour: 9,
      minute: 0
    })

    // America/New_York spring-forward gap on 2026-03-08 (02:00 jumps to 03:00 EDT)
    const gapResolved = zonedLocalToUtcMs(2026, 3, 8, 2, 30, 'America/New_York')
    const gapParts = getZonedParts(gapResolved, 'America/New_York')
    expect(gapParts.year).toBe(2026)
    expect(gapParts.month).toBe(3)
    expect(gapParts.day).toBe(8)
    expect(gapParts.hour).toBeGreaterThanOrEqual(3)

    // Daily 09:00 across America/New_York spring-forward stays at local 09:00 (23h UTC delta)
    const beforeDst = zonedLocalToUtcMs(2026, 3, 7, 9, 0, 'America/New_York')
    const afterDst = nextCalendarOccurrenceAtOrAfter(beforeDst + 1_000, {
      mode: 'calendar',
      frequency: 'daily',
      interval: 1,
      timeOfDay: '09:00',
      timeZone: 'America/New_York'
    })
    expect(getZonedParts(afterDst, 'America/New_York')).toMatchObject({
      year: 2026,
      month: 3,
      day: 8,
      hour: 9,
      minute: 0
    })
    expect((afterDst - beforeDst) / 3_600_000).toBe(23)

    // Daily 09:00 across America/New_York fall-back (2026-11-01) stays at local 09:00 (25h UTC delta)
    const beforeFall = zonedLocalToUtcMs(2026, 10, 31, 9, 0, 'America/New_York')
    const afterFall = nextCalendarOccurrenceAtOrAfter(beforeFall + 1_000, {
      mode: 'calendar',
      frequency: 'daily',
      interval: 1,
      timeOfDay: '09:00',
      timeZone: 'America/New_York'
    })
    expect(getZonedParts(afterFall, 'America/New_York')).toMatchObject({
      year: 2026,
      month: 11,
      day: 1,
      hour: 9,
      minute: 0
    })
    expect((afterFall - beforeFall) / 3_600_000).toBe(25)
  })
})

describe('unified in-place recurring schedule, missed policies, runNow, undo, and confirmMissedRun', () => {
  it('retains the newest 200 runs after the next invocation', () => {
    let now = zonedLocalToUtcMs(2026, 6, 1, 8, 0, TZ)
    const svc = createTaskService(':memory:', { now: () => now })
    try {
      const { id } = svc.command({
        action: 'create', fields: { title: 'Recent runs' },
        recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '09:00', timeZone: TZ }
      })
      const ids: string[] = []
      for (let i = 0; i < 201; i++) {
        now += 1000
        const run = svc.command({ action: 'runNow', id })
        expect(run.activeCycleRunId).toBeDefined()
        ids.push(run.activeCycleRunId!)
        if (i === 199) expect(run.runs).toHaveLength(200)
        svc.command({ action: 'complete', id })
      }
      expect(svc.list()[0]!.runs?.map(r => r.runId)).toEqual(ids.slice(1).reverse())
    } finally {
      svc.close()
    }
  })

  it('coalesces missed periods in-place, enforces overlap forbid while advancing schedule.at, and resets checklist', () => {
    let nowMs = zonedLocalToUtcMs(2026, 6, 1, 8, 0, TZ)
    const svc = createTaskService(':memory:', { now: () => nowMs })
    try {
      const task = svc.command({
        action: 'create',
        fields: {
          title: 'Daily hygiene',
          acceptance: '- [x] Check logs\n- [X] Review alerts\n- [ ] Write summary'
        },
        recurrence: {
          mode: 'calendar',
          frequency: 'daily',
          interval: 1,
          timeOfDay: '09:00',
          timeZone: TZ,
          missedPolicy: 'catch_up_once'
        }
      })

      // Downtime of 4 days -> coalesces to ONLY 1 in-place active cycle run (no child card spawned)
      nowMs = zonedLocalToUtcMs(2026, 6, 5, 11, 0, TZ)
      svc.tick(nowMs)
      expect(svc.list()).toHaveLength(1)
      const active = svc.list()[0]!
      expect(active.id).toBe(task.id)
      expect(active.status).toBe('todo')
      expect(active.activeCycleRunId).toBe('slot-2026-06-05T09-00')
      expect(active.runs).toHaveLength(1)
      expect(active.runs?.[0]).toMatchObject({ runId: 'slot-2026-06-05T09-00', status: 'todo' })
      expect(active.acceptance).toBe('- [ ] Check logs\n- [ ] Review alerts\n- [ ] Write summary')
      const versionBeforeSkip = active.version

      // Advance 2 more days while cycle is STILL uncompleted -> forbids overlapping run, advances schedule.at & bumps version
      nowMs = zonedLocalToUtcMs(2026, 6, 7, 10, 0, TZ)
      svc.tick(nowMs)
      const stillOpen = svc.list()[0]!
      expect(stillOpen.runs).toHaveLength(1)
      expect(stillOpen.activeCycleRunId).toBe('slot-2026-06-05T09-00')
      expect(stillOpen.version).toBeGreaterThan(versionBeforeSkip)
      expect(getZonedParts(stillOpen.schedule!.at, TZ)).toMatchObject({ year: 2026, month: 6, day: 8, hour: 9 })

      // Complete current cycle -> returns to waiting todo, saves undo snapshot
      svc.command({ action: 'complete', id: task.id })
      const waiting = svc.list()[0]!
      expect(waiting.status).toBe('todo')
      expect(waiting.activeCycleRunId).toBeUndefined()
      expect(waiting.runs?.[0]?.status).toBe('done')

      // Next day triggers cleanly in-place
      nowMs = zonedLocalToUtcMs(2026, 6, 8, 9, 5, TZ)
      svc.tick(nowMs)
      const nextActive = svc.list()[0]!
      expect(nextActive.activeCycleRunId).toBe('slot-2026-06-08T09-00')
      expect(nextActive.runs).toHaveLength(2)

      expect(() => svc.command({ action: 'runNow', id: task.id })).toThrow('当前期次')
      svc.command({ action: 'complete', id: task.id })
      // Run-now trial triggers in-place with reset checklist
      const trial = svc.command({ action: 'runNow', id: task.id })
      expect(trial.id).toBe(task.id)
      expect(trial.activeCycleRunId).toMatch(/^manual-/)
      expect(trial.acceptance).toBe('- [ ] Check logs\n- [ ] Review alerts\n- [ ] Write summary')
    } finally {
      svc.close()
    }
  })

  it('enforces 7-day stale cutoff, Bot missed policies, and one-shot Bot >15m confirmation', () => {
    const baseAt = zonedLocalToUtcMs(2026, 7, 1, 9, 0, TZ)
    let nowMs = zonedLocalToUtcMs(2026, 7, 1, 8, 0, TZ)
    const svc = createTaskService(':memory:', { now: () => nowMs })
    try {
      // 1. Bot recurring task defaults to remind_only and inherits Bot launch mode
      const remindTask = svc.command({
        action: 'create',
        fields: { title: 'Bot inspection', assigneeBotId: 'bot-1' },
        recurrence: {
          mode: 'calendar',
          frequency: 'daily',
          timeOfDay: '09:00',
          timeZone: TZ
        }
      })
      expect(remindTask.schedule?.recurrence?.missedPolicy).toBe('remind_only')
      expect(remindTask.schedule?.recurrence?.launchSafetyMode).toBeUndefined()

      // Missed by > 15m -> sets missedScheduleAtMs on task itself, NOT in readyForBot
      nowMs = baseAt + ON_TIME_WINDOW_MS + 60_000
      svc.tick(nowMs)
      const missedTask = svc.list().find((t) => t.id === remindTask.id)!
      expect(missedTask.status).toBe('todo')
      expect(missedTask.missedScheduleAtMs).toBe(baseAt)
      expect(svc.readyForBot().map((t) => t.id)).not.toContain(remindTask.id)

      // One-click confirmMissedRun clears missedScheduleAtMs and readies Bot dispatch
      const confirmed = svc.command({ action: 'confirmMissedRun', id: remindTask.id })
      expect(confirmed.missedScheduleAtMs).toBeUndefined()
      expect(confirmed.status).toBe('in_progress')
      expect(svc.readyForBot().map((t) => t.id)).toContain(remindTask.id)

      // 2. Bot recurring with catch_up_once: lag > 2h safely degrades to remind-only confirmation
      const catchUpTask = svc.command({
        action: 'create',
        fields: { title: 'Catch up Bot', assigneeBotId: 'bot-2' },
        at: baseAt,
        recurrence: {
          mode: 'calendar',
          frequency: 'daily',
          timeOfDay: '09:00',
          timeZone: TZ,
          missedPolicy: 'catch_up_once',
        }
      })
      nowMs = baseAt + BOT_CATCH_UP_MAX_LAG_MS + 60_000
      svc.tick(nowMs)
      const downgraded = svc.list().find((t) => t.id === catchUpTask.id)!
      expect(downgraded.missedScheduleAtMs).toBe(baseAt)
      expect(downgraded.launchSafetyMode).toBeUndefined()
      expect(svc.readyForBot().map((t) => t.id)).not.toContain(catchUpTask.id)

      // 3. Skip policy > 15m records skipped run and does not launch
      const skipTask = svc.command({
        action: 'create',
        fields: { title: 'Strict window', assigneeBotId: 'bot-3' },
        at: baseAt,
        recurrence: {
          mode: 'calendar',
          frequency: 'daily',
          timeOfDay: '09:00',
          timeZone: TZ,
          missedPolicy: 'skip'
        }
      })
      svc.tick(nowMs)
      const skipped = svc.list().find((t) => t.id === skipTask.id)!
      expect(skipped.status).toBe('todo')
      expect(skipped.activeCycleRunId).toBeUndefined()
      expect(skipped.runs?.[0]?.status).toBe('skipped')

      // 4. One-shot Bot task missed by > 15m enters missedScheduleAtMs confirmation instead of blind launch
      const oneShotBot = svc.command({
        action: 'create',
        fields: { title: 'One-shot deploy', assigneeBotId: 'bot-once' },
        at: baseAt
      })
      svc.tick(nowMs)
      const missedOneShot = svc.list().find((t) => t.id === oneShotBot.id)!
      expect(missedOneShot.status).toBe('todo')
      expect(missedOneShot.missedScheduleAtMs).toBe(baseAt)
      expect(missedOneShot.schedule).toBeUndefined()
      expect(svc.readyForBot().map((t) => t.id)).not.toContain(oneShotBot.id)
      const confirmedOneShot = svc.command({ action: 'confirmMissedRun', id: oneShotBot.id })
      expect(confirmedOneShot.status).toBe('in_progress')
      expect(svc.readyForBot().map((t) => t.id)).toContain(oneShotBot.id)

      // 5. Stale > 7 days: Bot skips, personal catch_up_once activates 1 reminder
      const staleBase = zonedLocalToUtcMs(2026, 7, 1, 9, 0, TZ)
      const stalePersonal = svc.command({
        action: 'create',
        fields: { title: 'Stale personal' },
        at: staleBase,
        recurrence: {
          mode: 'calendar',
          frequency: 'monthly',
          dayOfMonth: 1,
          timeOfDay: '09:00',
          timeZone: TZ,
          missedPolicy: 'catch_up_once'
        }
      })
      const staleBot = svc.command({
        action: 'create',
        fields: { title: 'Stale bot', assigneeBotId: 'bot-4' },
        at: staleBase,
        recurrence: {
          mode: 'calendar',
          frequency: 'monthly',
          dayOfMonth: 1,
          timeOfDay: '09:00',
          timeZone: TZ,
          missedPolicy: 'catch_up_once'
        }
      })
      nowMs = staleBase + STALE_CUTOFF_MS + 1
      svc.tick(nowMs)
      expect(svc.list().find((t) => t.id === stalePersonal.id)?.activeCycleRunId).toBeDefined()
      expect(svc.list().find((t) => t.id === staleBot.id)?.activeCycleRunId).toBeUndefined()
    } finally {
      svc.close()
    }
  })

  it('supports after_completion in-place, lossless cycle undo via reopen, endRecurrence, and syncs runs[]', () => {
    let nowMs = zonedLocalToUtcMs(2026, 8, 1, 9, 0, TZ)
    const a = createTaskService(':memory:', { nodeId: 'a'.repeat(64), now: () => nowMs })
    const b = createTaskService(':memory:', { nodeId: 'b'.repeat(64), now: () => nowMs })
    try {
      const task = a.command({
        action: 'create',
        fields: {
          title: 'Replace water filter',
          acceptance: '- [ ] Buy cartridge\n- [ ] Flush 5 min',
          assigneeBotId: 'bot-1'
        },
        at: nowMs,
        recurrence: {
          mode: 'after_completion',
          afterDays: 10,
          timeOfDay: '09:00',
          timeZone: TZ,
          missedPolicy: 'remind_only',
        }
      })

      // First tick activates in-place on time
      a.tick(nowMs)
      const running = a.list().find((t) => t.id === task.id)!
      expect(running.status).toBe('in_progress')
      expect(running.activeCycleRunId).toBe(`after-${nowMs}`)
      expect(running.launchSafetyMode).toBeUndefined()

      // Link manual reference session + Bot run session: manual bookmark stays, Bot run session rotates cleanly next cycle
      a.linkSession(task.id, running.version, 'bot-run-1', undefined, 'bot-1', running.activeLaunchId)
      a.command({ action: 'link', id: task.id, sessionId: 'manual-ref' })
      a.command({
        action: 'edit',
        id: task.id,
        fields: { acceptance: '- [x] Buy cartridge\n- [x] Flush 5 min' }
      })

      // Advance 20 days without finishing -> stays open, no overlapping run
      nowMs = zonedLocalToUtcMs(2026, 8, 21, 9, 0, TZ)
      a.tick(nowMs)
      expect(a.list().find((t) => t.id === task.id)?.runs).toHaveLength(1)

      // Complete on Aug 21 -> schedule.at moves to Aug 31 09:00, status back to waiting todo
      const completed = a.command({ action: 'complete', id: task.id })
      expect(completed.status).toBe('todo')
      expect(completed.activeCycleRunId).toBeUndefined()
      expect(completed.runs?.[0]).toMatchObject({ status: 'done', sessionId: 'bot-run-1' })
      expect(getZonedParts(completed.schedule!.at, TZ)).toMatchObject({
        year: 2026,
        month: 8,
        day: 31,
        hour: 9
      })

      // Undo via immediate reopen -> losslessly restores in_progress, activeCycleRunId, checklist checks, and previous schedule.at!
      const undone = a.command({ action: 'reopen', id: task.id })
      expect(undone.status).toBe('in_progress')
      expect(undone.activeCycleRunId).toBe(running.activeCycleRunId)
      expect(undone.acceptance).toBe('- [x] Buy cartridge\n- [x] Flush 5 min')
      expect(undone.runs?.[0]?.status).toBe('running')

      // Complete again on Aug 21, then sync to B and verify runs[] roundtrips cleanly
      a.command({ action: 'complete', id: task.id })
      const delta = a.exportSyncDelta({})
      b.applySyncBatch(a.getNodeId(), 'A', delta.mutations)
      const bTask = b.list().find((t) => t.id === task.id)!
      expect(bTask.runs).toHaveLength(1)
      expect(bTask.runs?.[0]?.status).toBe('done')
      expect(bTask.launchSafetyMode).toBeUndefined()

      // Advance to Aug 31 09:00 -> triggers 2nd cycle; manual bookmark does NOT block Bot dispatch, and bot-run-1 rotates out of sessionIds!
      nowMs = zonedLocalToUtcMs(2026, 8, 31, 9, 0, TZ)
      a.tick(nowMs)
      const second = a.list().find((t) => t.id === task.id)!
      expect(second.status).toBe('in_progress')
      expect(second.runs).toHaveLength(2)
      expect(a.readyForBot().map((t) => t.id)).toContain(task.id)
      const linked2 = a.linkSession(task.id, second.version, 'bot-run-2', undefined, 'bot-1', second.activeLaunchId)!
      expect(linked2.sessionIds).toEqual(['bot-run-2', 'manual-ref'])
      expect(linked2.runs?.map((r) => r.sessionId)).toContain('bot-run-1')

      // End recurrence permanently -> clears schedule and marks done
      const ended = a.command({ action: 'complete', id: task.id, endRecurrence: true })
      expect(ended.status).toBe('done')
      expect(ended.schedule).toBeUndefined()
      expect(ended.activeCycleRunId).toBeUndefined()
    } finally {
      a.close()
      b.close()
    }
  })

  it('preserves schedule.at on non-schedule edits and formats planned day in rule timeZone', () => {
    // 2026-06-02T01:30:00Z is still 2026-06-01 (21:30 EDT) in America/New_York
    let nowMs = Date.UTC(2026, 5, 2, 1, 30, 0)
    const svc = createTaskService(':memory:', { now: () => nowMs })
    try {
      const task = svc.command({
        action: 'create',
        fields: { title: 'Evening wrap-up', sessionIds: ['sess-keep'] },
        recurrence: {
          mode: 'calendar',
          frequency: 'daily',
          timeOfDay: '21:00',
          timeZone: 'America/New_York'
        }
      })
      const initialAt = task.schedule!.at
      // Advance clock 2 hours and edit title + identical recurrence -> schedule.at is preserved!
      nowMs += 2 * 3_600_000
      const edited = svc.command({
        action: 'edit',
        id: task.id,
        fields: { title: 'Evening wrap-up v2' },
        recurrence: {
          mode: 'calendar',
          frequency: 'daily',
          timeOfDay: '21:00',
          timeZone: 'America/New_York'
        }
      })
      expect(edited.schedule!.at).toBe(initialAt)
      expect(edited.sessionIds).toEqual(['sess-keep'])

      // Trigger at next cycle -> planned day uses America/New_York local date
      nowMs = initialAt + 1_000
      svc.tick(nowMs)
      const triggered = svc.list().find((t) => t.id === task.id)!
      expect(triggered.planned).toBe('2026-06-02')

      // Archive + restore after past-due advances schedule.at to future
      svc.command({ action: 'archive', id: task.id })
      nowMs = initialAt + 48 * 3_600_000
      const restored = svc.command({ action: 'restore', id: task.id })
      expect(restored.archived).toBe(false)
      expect(restored.schedule!.at).toBeGreaterThan(nowMs)
    } finally {
      svc.close()
    }
  })
})

it('keeps task holds distinct from schedule controls, overdue ticks and recurring cycles', () => {
  const svc = createTaskService(':memory:', { now: () => 1_000 })
  try {
    const { id } = svc.command({ action: 'create', fields: { title: 'Manual' } })
    svc.command({ action: 'start', id })
    svc.command({ action: 'schedule', id, at: 2_000 })
    svc.command({ action: 'pauseTask', id })
    svc.command({ action: 'pause', id })
    expect(svc.command({ action: 'resume', id }).status).toBe('paused')
    svc.tick(3_000)
    expect(svc.list()[0]).toMatchObject({ status: 'paused', schedule: { at: 2_000 } })
    for (const action of ['runNow', 'backlog', 'reopen', 'start', 'returnReview'] as const) {
      expect(() => svc.command({ action, id })).toThrow()
    }
    svc.command({ action: 'resumeTask', id })
    svc.command({ action: 'submitReview', id })
    svc.tick(4_000)
    expect(svc.list()[0]?.status).toBe('pending_review')
    expect(() => svc.command({ action: 'resumeTask', id })).toThrow()
    svc.command({ action: 'complete', id })
    const cycle = svc.command({ action: 'create', fields: { title: 'Repeat' }, at: 2_000, minutes: 60 })
    svc.command({ action: 'start', id: cycle.id })
    for (const action of ['pauseTask', 'submitReview'] as const) {
      expect(() => svc.command({ action, id: cycle.id })).toThrow()
    }
    expect(svc.command({ action: 'complete', id: cycle.id }).status).toBe('todo')
  } finally {
    svc.close()
  }
})
