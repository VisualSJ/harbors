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
})

describe('recurring dual guardrails, missed policies, runNow, and confirmMissedRun', () => {
  it('coalesces 10 missed periods into 1 card, enforces overlap Forbid, and resets checklist checkboxes', () => {
    let nowMs = zonedLocalToUtcMs(2026, 6, 1, 8, 0, TZ)
    const svc = createTaskService(':memory:', { now: () => nowMs })
    try {
      const rule = svc.command({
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

      // Downtime of 4 days (within 7-day cutoff) -> coalesces to ONLY 1 latest card
      nowMs = zonedLocalToUtcMs(2026, 6, 5, 11, 0, TZ)
      svc.tick(nowMs)
      const spawnedList = svc.list().filter((t) => t.sourceRuleId === rule.id)
      expect(spawnedList).toHaveLength(1)
      const firstRun = spawnedList[0]!
      expect(firstRun.id).toBe(`rec-${rule.id}-2026-06-05T09-00`)
      expect(firstRun.acceptance).toBe('- [ ] Check logs\n- [ ] Review alerts\n- [ ] Write summary')

      // Advance 2 more days while firstRun is STILL todo -> Hard guardrail 1 forbids 2nd card
      nowMs = zonedLocalToUtcMs(2026, 6, 7, 10, 0, TZ)
      svc.tick(nowMs)
      expect(svc.list().filter((t) => t.sourceRuleId === rule.id)).toHaveLength(1)

      // Complete firstRun -> next day spawns normally
      svc.command({ action: 'complete', id: firstRun.id })
      nowMs = zonedLocalToUtcMs(2026, 6, 8, 9, 5, TZ)
      svc.tick(nowMs)
      expect(svc.list().filter((t) => t.sourceRuleId === rule.id)).toHaveLength(2)

      // Run-now trial spawns immediately with reset checklist
      const trial = svc.command({ action: 'runNow', id: rule.id })
      expect(trial.sourceRuleId).toBe(rule.id)
      expect(trial.acceptance).toBe('- [ ] Check logs\n- [ ] Review alerts\n- [ ] Write summary')
    } finally {
      svc.close()
    }
  })

  it('enforces 7-day stale cutoff and Bot missed policies (remind_only >15m, catch_up_once >2h downgrade, skip)', () => {
    const baseAt = zonedLocalToUtcMs(2026, 7, 1, 9, 0, TZ)
    let nowMs = zonedLocalToUtcMs(2026, 7, 1, 8, 0, TZ)
    const svc = createTaskService(':memory:', { now: () => nowMs })
    try {
      // 1. Bot rule defaults to remind_only and inherits the Bot launch mode
      const remindRule = svc.command({
        action: 'create',
        fields: { title: 'Bot inspection', assigneeBotId: 'bot-1' },
        recurrence: {
          mode: 'calendar',
          frequency: 'daily',
          timeOfDay: '09:00',
          timeZone: TZ
        }
      })
      expect(remindRule.schedule?.recurrence?.missedPolicy).toBe('remind_only')
      expect(remindRule.schedule?.recurrence?.launchSafetyMode).toBeUndefined()

      // Missed by > 15m -> spawns card with missedScheduleAtMs, NOT in readyForBot
      nowMs = baseAt + ON_TIME_WINDOW_MS + 60_000
      svc.tick(nowMs)
      const remindRun = svc.list().find((t) => t.sourceRuleId === remindRule.id)!
      expect(remindRun.missedScheduleAtMs).toBe(baseAt)
      expect(remindRun.launchSafetyMode).toBeUndefined()
      expect(svc.readyForBot(nowMs).map((t) => t.id)).not.toContain(remindRun.id)

      // One-click confirmMissedRun clears missedScheduleAtMs and enables Bot dispatch
      const confirmed = svc.command({ action: 'confirmMissedRun', id: remindRun.id })
      expect(confirmed.missedScheduleAtMs).toBeUndefined()
      expect(svc.readyForBot(nowMs).find((t) => t.id === remindRun.id)?.launchSafetyMode).toBeUndefined()

      // 2. Bot rule with explicit catch_up_once: lag > 2h safely degrades to remind-only confirmation
      const catchUpRule = svc.command({
        action: 'create',
        fields: { title: 'Catch up Bot', assigneeBotId: 'bot-2' },
        at: baseAt,
        recurrence: {
          mode: 'calendar',
          frequency: 'daily',
          timeOfDay: '09:00',
          timeZone: TZ,
          missedPolicy: 'catch_up_once',
          launchSafetyMode: 'auto'
        }
      })
      nowMs = baseAt + BOT_CATCH_UP_MAX_LAG_MS + 60_000
      svc.tick(nowMs)
      const downgraded = svc.list().find((t) => t.sourceRuleId === catchUpRule.id)!
      expect(downgraded.missedScheduleAtMs).toBe(baseAt)
      expect(downgraded.launchSafetyMode).toBe('auto')
      expect(svc.readyForBot(nowMs).map((t) => t.id)).not.toContain(downgraded.id)

      // 3. Skip policy > 15m creates zero card
      const skipRule = svc.command({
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
      expect(svc.list().filter((t) => t.sourceRuleId === skipRule.id)).toHaveLength(0)

      // 4. Stale > 7 days: Bot rule skips, personal catch_up_once creates 1 reminder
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
      nowMs = staleBase + STALE_CUTOFF_MS + 3_600_000
      svc.tick(nowMs)
      expect(svc.list().filter((t) => t.sourceRuleId === stalePersonal.id)).toHaveLength(1)
      expect(svc.list().filter((t) => t.sourceRuleId === staleBot.id)).toHaveLength(0)
    } finally {
      svc.close()
    }
  })

  it('schedules after_completion rules only after latest instance reaches done or cancelled and syncs metadata', () => {
    let nowMs = zonedLocalToUtcMs(2026, 8, 1, 9, 0, TZ)
    const a = createTaskService(':memory:', { nodeId: 'a'.repeat(64), now: () => nowMs })
    const b = createTaskService(':memory:', { nodeId: 'b'.repeat(64), now: () => nowMs })
    try {
      const rule = a.command({
        action: 'create',
        fields: { title: 'Replace water filter', assigneeBotId: 'bot-1' },
        at: nowMs,
        recurrence: {
          mode: 'after_completion',
          afterDays: 10,
          timeOfDay: '09:00',
          timeZone: TZ,
          missedPolicy: 'remind_only',
          launchSafetyMode: 'plan'
        }
      })

      // First tick spawns initial instance on time
      a.tick(nowMs)
      const first = a.list().find((t) => t.sourceRuleId === rule.id)!
      expect(first.id).toBe(`rec-${rule.id}-after-initial`)
      expect(first.launchSafetyMode).toBe('plan')

      // Advance 20 days without finishing first -> still blocked by Forbid guardrail
      nowMs = zonedLocalToUtcMs(2026, 8, 21, 9, 0, TZ)
      a.tick(nowMs)
      expect(a.list().filter((t) => t.sourceRuleId === rule.id)).toHaveLength(1)

      // Complete first on Aug 21 -> rule.schedule.at moves to Aug 31 09:00
      a.command({ action: 'complete', id: first.id })
      const updatedRule = a.list().find((t) => t.id === rule.id)!
      expect(getZonedParts(updatedRule.schedule!.at, TZ)).toMatchObject({
        year: 2026,
        month: 8,
        day: 31,
        hour: 9
      })

      // Sync to B and confirm sourceRuleId + launchSafetyMode roundtrip cleanly
      const delta = a.exportSyncDelta({})
      b.applySyncBatch(a.getNodeId(), 'A', delta.mutations)
      const bFirst = b.list().find((t) => t.id === first.id)!
      expect(bFirst.sourceRuleId).toBe(rule.id)
      expect(bFirst.launchSafetyMode).toBe('plan')

      // Advance to Aug 31 09:00 -> spawns deterministic rec-<rule>-after-<first.id>
      nowMs = zonedLocalToUtcMs(2026, 8, 31, 9, 0, TZ)
      a.tick(nowMs)
      const second = a.list().find((t) => t.id === `rec-${rule.id}-after-${first.id}`)!
      expect(second).toBeDefined()
    } finally {
      a.close()
      b.close()
    }
  })

  it('preserves current checkable task via keepCurrentInstance and formats planned day in rule timeZone', () => {
    // 2026-06-02T01:30:00Z is still 2026-06-01 (21:30 EDT) in America/New_York
    let nowMs = Date.UTC(2026, 5, 2, 1, 30, 0)
    const svc = createTaskService(':memory:', { now: () => nowMs })
    try {
      // 1. Existing normal task with linked session converted from date popover
      const existing = svc.command({
        action: 'create',
        fields: { title: 'Evening wrap-up', sessionIds: ['sess-keep'] }
      })
      const kept = svc.command({
        action: 'schedule',
        id: existing.id,
        keepCurrentInstance: true,
        recurrence: {
          mode: 'calendar',
          frequency: 'daily',
          timeOfDay: '21:00',
          timeZone: 'America/New_York'
        }
      })
      // Current task remains a normal task (no schedule on itself), keeps sessionIds, gets NY local day 2026-06-01, and can be completed!
      expect(kept.schedule).toBeUndefined()
      expect(kept.sessionIds).toEqual(['sess-keep'])
      expect(kept.planned).toBe('2026-06-01')
      expect(kept.sourceRuleId).toBeTruthy()

      const createdRule = svc.list().find((t) => t.id === kept.sourceRuleId)!
      expect(createdRule.schedule?.recurrence?.frequency).toBe('daily')

      // Completing the current task works without "循环规则本身仅支持..." error
      const completed = svc.command({ action: 'complete', id: kept.id })
      expect(completed.status).toBe('done')

      // 2. Brand-new inline task created with recurrence + keepCurrentInstance
      const inlineCreated = svc.command({
        action: 'create',
        fields: { title: 'Morning standup' },
        keepCurrentInstance: true,
        recurrence: {
          mode: 'calendar',
          frequency: 'weekdays',
          timeOfDay: '09:00',
          timeZone: 'America/New_York'
        }
      })
      expect(inlineCreated.schedule).toBeUndefined()
      expect(inlineCreated.planned).toBe('2026-06-01')
      expect(inlineCreated.sourceRuleId).toBeTruthy()

      // Selecting "Never" (unschedule with keepCurrentInstance) archives the linked rule and detaches cleanly
      const detached = svc.command({
        action: 'unschedule',
        id: inlineCreated.id,
        keepCurrentInstance: true
      })
      expect(detached.sourceRuleId).toBeUndefined()
      expect(svc.list().find((t) => t.id === inlineCreated.sourceRuleId)?.archived).toBe(true)
    } finally {
      svc.close()
    }
  })
})
