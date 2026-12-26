// @vitest-environment happy-dom
import { hasActiveUnloadProtection } from '../../../../frontend/design-system/index.js'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'
import { localDay } from '../../../../frontend/feature-task/internal/task-planning.js'

const makeTask = (id: string, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  title: `Task ${id}`,
  description: '',
  acceptance: '',
  priority: 2,
  tags: [],
  parent: null,
  depends: [],
  planned: null,
  due: null,
  source: '',
  version: 1,
  status: 'todo',
  archived: false,
  created: Date.now() - 10_000,
  author: 'user',
  history: [],
  ...overrides
})

it('sorts Scheduled section (missed/error first -> active asc -> paused last), keeps active personal recurring in To Do, and supports run history + cycle undo', async () => {
  const now = Date.now()
  const today = localDay()

  const missedBot = makeTask('t-missed', {
    title: 'Weekday briefing',
    assigneeBotId: 'bot-rd',
    launchSafetyMode: 'plan',
    missedScheduleAtMs: now - 3_600_000,
    schedule: {
      at: now + 72_000_000,
      recurrence: {
        mode: 'calendar',
        frequency: 'weekdays',
        timeOfDay: '09:00',
        missedPolicy: 'remind_only',
        launchSafetyMode: 'plan'
      }
    },
    runs: Array.from({ length: 6 }, (_, i) => ({
      runId: `slot-${i + 1}`,
      triggeredAtMs: now - (6 - i) * 86_400_000,
      status: i === 5 ? ('failed' as const) : ('done' as const),
      ...(i === 5 ? { error: 'timeout' } : {}),
      sessionId: `sess-run-${i + 1}`
    }))
  })

  const soonerOneShot = makeTask('t-once', {
    title: 'Evening deploy',
    schedule: { at: now + 3_600_000 }
  })

  const pausedRec = makeTask('t-paused', {
    title: 'Paused cleanup',
    schedule: {
      at: now + 1_800_000,
      paused: true,
      recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '09:00' }
    }
  })

  const activePersonalCycle = makeTask('t-personal-active', {
    title: 'Daily standup note',
    planned: today,
    activeCycleRunId: 'slot-today',
    schedule: {
      at: now + 86_400_000,
      recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '09:00' }
    },
    runs: [{ runId: 'slot-today', triggeredAtMs: now - 1000, status: 'todo' }]
  })

  const actions: unknown[] = []
  const openedSettings: string[] = []
  const openedSessions: string[] = []

  const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(connectedSnap)
    return () => {}
  })
  vi.spyOn(client, 'call').mockImplementation(async (method) => {
    if (method === 'daemon.autostart') {
      return { ok: true, value: { supported: true, enabled: false, platform: 'darwin' } }
    }
    return { ok: true, value: {} }
  })
  const rows = [missedBot, soonerOneShot, pausedRec, activePersonalCycle]
  vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, args: any) => {
    if (method === 'task.list') return { ok: true, value: structuredClone(rows) }
    actions.push(args)
    const found = rows.find((r) => r.id === args?.id) ?? missedBot
    return { ok: true, value: { ...structuredClone(found), version: found.version + 1 } }
  })

  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  await act(async () =>
    root.render(
      <TaskCenter
        active
        assignees={[{ id: 'bot-rd', name: 'RD Bot', host: '' }]}
        onOpenSettings={(section) => openedSettings.push(section)}
        onOpenSession={(sid) => {
          openedSessions.push(sid)
          return { status: 'opened' }
        }}
      />
    )
  )

  // Scheduled section order: missed/error first (t-missed), then active by schedule.at asc (t-once), then paused last (t-paused)
  const upcomingIds = [...el.querySelectorAll('[data-group="upcoming"] [data-task-id]')].map((n) =>
    n.getAttribute('data-task-id')
  )
  expect(upcomingIds).toEqual([':t-missed', ':t-once', ':t-paused'])
  expect(el.querySelector('[data-group="upcoming"] .task-tree__item[data-paused="true"]')).not.toBeNull()

  // Active personal recurring cycle lives in To Do with a repeat icon
  const todoIds = [...el.querySelectorAll('[data-group="todo"] [data-task-id]')].map((n) =>
    n.getAttribute('data-task-id')
  )
  expect(todoIds).toEqual([':t-personal-active'])
  expect(el.querySelector('[data-group="todo"] .task-tree__sched[data-recurring="true"]')).not.toBeNull()

  // Auto-selected t-missed shows missed banner, autostart gentle tip, schedule strip, and Run history (6) capped at 5
  expect(el.textContent).toMatch(/错过 .* 预定运行|Missed .* run/)
  expect(el.querySelector('.task-autostart-tip')).not.toBeNull()
  const settingsBtn = el.querySelector<HTMLButtonElement>('.task-autostart-tip :is(button, v-button)')!
  await act(async () => settingsBtn.click())
  expect(openedSettings).toEqual(['autostart'])

  // Confirm missed run button dispatches confirmMissedRun
  const confirmBtn = [...el.querySelectorAll<HTMLButtonElement>('.hb-banner :is(button, v-button)')].find((b) =>
    /立即运行|Run now/.test(b.textContent || '')
  )!
  await act(async () => confirmBtn.click())
  expect(actions[0]).toMatchObject({ action: 'confirmMissedRun', id: 't-missed' })

  // Run history shows 5 latest runs + "Show 1 more" button, and clicking session jumps directly to historical Bot session
  expect(el.querySelectorAll('.task-run-row')).toHaveLength(5)
  const moreRunsBtn = el.querySelector<HTMLButtonElement>('.task-runs-more')!
  await act(async () => moreRunsBtn.click())
  expect(el.querySelectorAll('.task-run-row')).toHaveLength(6)
  const firstRunSessionBtn = el.querySelector<HTMLButtonElement>('.task-run-row__session')!
  await act(async () => firstRunSessionBtn.click())
  expect(openedSessions).toEqual(['sess-run-6'])

  // Ticking checkbox on recurring personal task sends complete, shows cycle-complete Toast with Undo -> sends reopen
  const personalCheck = el.querySelector<HTMLButtonElement>(
    '[data-group="todo"] .task-checkbox'
  )!
  await act(async () => personalCheck.click())
  expect(actions.at(-1)).toMatchObject({ action: 'complete', id: 't-personal-active' })
  expect(el.querySelector('.task-undo-toast')?.textContent).toMatch(/已完成本期|Completed this cycle/)
  await act(async () => el.querySelector<HTMLButtonElement>('.task-undo-toast :is(button, v-button)')!.click())
  expect(actions.at(-1)).toMatchObject({ action: 'reopen', id: 't-personal-active' })
})

it('omits permissions and fixed deadline for recurring Bot tasks', async () => {
  const createOpenedSettings: string[] = []
  const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(connectedSnap)
    return () => {}
  })
  vi.spyOn(client, 'call').mockResolvedValue({ ok: true, value: { supported: true, enabled: false, platform: 'darwin' } })
  vi.spyOn(client, 'callHost').mockResolvedValue({ ok: true, value: [] })

  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  await act(async () =>
    root.render(
      <TaskCenter
        active
        onOpenSettings={(section) => createOpenedSettings.push(section)}
        assignees={[{ id: 'bot-rd', name: 'RD Bot', host: '', agentKind: 'claude' }]}
      />
    )
  )

  // Open create card
  await act(async () => {
    el.querySelector<HTMLButtonElement>(
      '.task-sidebar__header-actions :is(button, v-button)[aria-label*="新建"], .task-sidebar__header-actions :is(button, v-button)[aria-label*="New"]'
    )!.click()
  })

  // Open Schedule popover, switch to Recurring, apply -> deadline chip hidden, Assign Bot chip appears
  const schedChip = el.querySelector<HTMLButtonElement>(
    '.task-inline-card--create :is(button, v-button)[aria-label*="定时触发"], .task-inline-card--create :is(button, v-button)[aria-label*="Schedule trigger"]'
  )!
  await act(async () => schedChip.click())
  const recurringSegment = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="task-schedule-popover"] :is(button, v-button)')].find((b) =>
    /循环定时|Recurring/.test(b.textContent || '')
  )!
  await act(async () => recurringSegment.click())
  const popoverSettingsBtn = document.querySelector<HTMLButtonElement>(
    '[data-testid="task-schedule-popover"] .task-schedule-popover__autostart :is(button, v-button)'
  )!
  expect(popoverSettingsBtn).not.toBeNull()
  await act(async () => popoverSettingsBtn.click())
  expect(createOpenedSettings).toEqual(['autostart'])

  // Reopen schedule popover and apply recurring schedule
  await act(async () => schedChip.click())
  const recurringSegmentAgain = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="task-schedule-popover"] :is(button, v-button)')].find((b) =>
    /循环定时|Recurring/.test(b.textContent || '')
  )!
  await act(async () => recurringSegmentAgain.click())
  const applyBtn = [...document.querySelectorAll<HTMLButtonElement>('.task-schedule-popover__footer :is(button, v-button)')].find((b) =>
    /确定|Apply/.test(b.textContent || '')
  )!
  await act(async () => {
    applyBtn.click()
  })
  await vi.waitFor(() => {
    expect(document.querySelector('[data-testid="task-schedule-popover"]')).toBeNull()
    expect(document.activeElement).toBe(schedChip)
  })

  expect(
    el.querySelector('.task-inline-card--create :is(button, v-button)[aria-label*="截止日期"], .task-inline-card--create :is(button, v-button)[aria-label*="Deadline"]')
  ).toBeNull()

  const botChip = el.querySelector<HTMLButtonElement>('.task-inline-card--create :is(button, v-button)[aria-label*="指派 Bot"], .task-inline-card--create :is(button, v-button)[aria-label*="Assign Bot"]')
  expect(hasActiveUnloadProtection()).toBe(true)
  expect(botChip).not.toBeNull()
  await act(async () => {
    botChip!.click()
  })
  expect(botChip!.getAttribute('aria-expanded')).toBe('true')
  const rdBotOption = [...document.querySelectorAll<HTMLButtonElement>('.task-popover-preset')].find((b) =>
    b.textContent?.includes('RD Bot')
  )
  expect(rdBotOption).toBeDefined()
  await act(async () => rdBotOption!.click())
  expect(
    el.querySelector('.task-inline-card--create :is(button, v-button)[aria-label*="权限"], .task-inline-card--create :is(button, v-button)[aria-label*="permission" i]')
  ).toBeNull()
})
