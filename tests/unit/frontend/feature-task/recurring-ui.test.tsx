// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'
import { localDay } from '../../../../frontend/feature-task/internal/task-planning.js'

async function openRecurringOverview(el: HTMLElement) {
  await act(async () => {
    el.querySelector<HTMLButtonElement>('[data-fold="recurring"] .task-tree__fold-toggle')!.click()
  })
}

it('renders inline calendar recurring rules, autostart reminder banner, run-now, and missed-run confirm button', async () => {
  const now = Date.now()
  const today = localDay()
  const rule: TaskRecord = {
    id: 'rule-1',
    title: 'Weekday briefing',
    description: 'Summarize open PRs',
    acceptance: '- [ ] Check CI',
    priority: 2,
    tags: [],
    parent: null,
    depends: [],
    planned: null,
    due: null,
    source: '',
    assigneeBotId: 'bot-rd',
    version: 1,
    status: 'todo',
    archived: false,
    created: now - 10_000,
    author: 'user',
    schedule: {
      at: now + 86_400_000,
      recurrence: {
        mode: 'calendar',
        frequency: 'weekdays',
        timeOfDay: '09:00',
        missedPolicy: 'remind_only',
        launchSafetyMode: 'plan'
      }
    },
    executionGrant: {
      grantId: 'grant-rule-1',
      grantedBy: { kind: 'local_admin' },
      grantScope: 'persistent_automation',
      taskContentHash: 'a'.repeat(64),
      targetHost: '',
      assigneeBotId: 'bot-rd',
      maxSafetyMode: 'plan',
      allowSchedule: true,
      allowMissedCatchUp: false,
      grantedAtMs: now - 10_000,
      authorizationStatus: 'active'
    },
    history: []
  }
  const missedInstance: TaskRecord = {
    id: 'rec-rule-1-2026-12-19T09-00',
    sourceRuleId: 'rule-1',
    title: 'Weekday briefing',
    description: '',
    acceptance: '- [ ] Check CI',
    priority: 2,
    tags: [],
    parent: null,
    depends: [],
    planned: today,
    due: null,
    source: '',
    assigneeBotId: 'bot-rd',
    launchSafetyMode: 'plan',
    missedScheduleAtMs: now - 3_600_000,
    version: 1,
    status: 'todo',
    archived: false,
    created: now - 1_000,
    author: 'schedule rule-1',
    history: []
  }

  const actions: unknown[] = []
  const openedSettings: string[] = []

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
  vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, args) => {
    if (method === 'task.list') {
      return { ok: true, value: [structuredClone(rule), structuredClone(missedInstance)] }
    }
    actions.push(args)
    return { ok: true, value: structuredClone(missedInstance) }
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
      />
    )
  )

  // In Today list, auto-selected missed instance displays missed time + one-click Run now button calling confirmMissedRun
  expect(el.textContent).toMatch(/错过 .* 预定运行|Missed .* run/)
  const confirmBtn = [...el.querySelectorAll('button')].find((b) =>
    /立即运行|Run now/.test(b.textContent || '')
  )!
  await act(async () => confirmBtn.click())
  expect(actions[0]).toMatchObject({ action: 'confirmMissedRun', id: missedInstance.id })

  // Expand bottom Recurring fold and open Recurring overview
  await openRecurringOverview(el)
  await act(async () => {})

  expect(el.querySelector('.task-tree__rule')?.textContent).toContain('Weekday briefing')
  expect(el.textContent).toMatch(/每个工作日 09:00|Weekdays 09:00/)
  expect(el.textContent).toMatch(/等待当前一期完成后继续|Waiting for current run to finish/)
  expect(el.textContent).toContain('RD Bot · plan')

  // Gentle autostart banner opens settings -> connection
  const openSettingsBtn = [...el.querySelectorAll('button')].find((b) =>
    /去设置开启|Open settings/.test(b.textContent || '')
  )!
  await act(async () => openSettingsBtn.click())
  expect(openedSettings).toEqual(['connection'])

  // Rule row inline run-now triggers runNow
  const runNowRuleBtn = [...el.querySelectorAll<HTMLButtonElement>('.recurring-rule button')].find((b) =>
    /立即运行|Run now/.test(b.textContent || '')
  )!
  await act(async () => runNowRuleBtn.click())
  expect(actions[1]).toMatchObject({ action: 'runNow', id: rule.id })

  // Clicking rule in left tree bottom fold directly opens inline rule editor (no modal!)
  await act(async () => el.querySelector<HTMLButtonElement>('[data-fold="recurring"] .task-tree__rule')!.click())
  expect(el.querySelector('.recurring-inline-card')).not.toBeNull()
  expect(el.querySelector('.hb-modal.task-schedule')).toBeNull()
})

it('shows re-authorization badge and triggers resume when a Bot recurring rule lacks an active executionGrant', async () => {
  const now = Date.now()
  const rule: TaskRecord = {
    id: 'rule-legacy',
    title: 'Legacy digest',
    description: '',
    acceptance: '',
    priority: 2,
    tags: [],
    parent: null,
    depends: [],
    planned: null,
    due: null,
    source: '',
    assigneeBotId: 'bot-rd',
    version: 3,
    status: 'todo',
    archived: false,
    created: now - 10_000,
    author: 'user',
    schedule: {
      at: now + 86_400_000,
      paused: true,
      recurrence: {
        mode: 'calendar',
        frequency: 'weekdays',
        timeOfDay: '09:00',
        missedPolicy: 'remind_only',
        launchSafetyMode: 'plan'
      }
    },
    history: []
  }

  const actions: unknown[] = []
  const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(connectedSnap)
    return () => {}
  })
  vi.spyOn(client, 'call').mockResolvedValue({ ok: true, value: { supported: true, enabled: true, platform: 'darwin' } })
  vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, args) => {
    if (method === 'task.list') return { ok: true, value: [structuredClone(rule)] }
    actions.push(args)
    return { ok: true, value: structuredClone(rule) }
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
    root.render(<TaskCenter active assignees={[{ id: 'bot-rd', name: 'RD Bot', host: '' }]} />)
  )
  await openRecurringOverview(el)
  await act(async () => {})

  expect(el.querySelector('[data-testid="recurring-reauth-badge"]')).not.toBeNull()
  const btn = el.querySelector<HTMLButtonElement>('[data-testid="recurring-reauth-btn"]')!
  expect(btn).not.toBeNull()
  await act(async () => btn.click())
  expect(actions[0]).toMatchObject({ action: 'resume', id: 'rule-legacy', version: 3 })
})
