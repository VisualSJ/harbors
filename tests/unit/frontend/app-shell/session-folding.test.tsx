// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  OLDER_IDLE_MS,
  SessionPicker,
  pickerGroups
} from '../../../../frontend/app-shell/internal/SessionPicker.js'
import { ProjectSessionRow } from '../../../../frontend/app-shell/internal/ProjectSessionRow.js'
import { TurnView } from '../../../../frontend/feature-agent-chat/internal/TurnView.js'
import { BotHeaderActions } from '../../../../frontend/feature-bot/internal/BotManagedPopover.js'
import type { BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'

const mount = () => createRoot(document.body.appendChild(document.createElement('div')))
let root: ReturnType<typeof mount>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = mount()
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('removes manual Start Worker UI from AppShell, AgentLauncher, and BotHeaderActions', () => {
  const appShellSrc = readFileSync(
    resolve(process.cwd(), 'frontend/app-shell/internal/AppShell.tsx'),
    'utf8'
  )
  const launcherSrc = readFileSync(
    resolve(process.cwd(), 'frontend/feature-agent/internal/AgentLauncher.tsx'),
    'utf8'
  )
  const popoverSrc = readFileSync(
    resolve(process.cwd(), 'frontend/feature-bot/internal/BotManagedPopover.tsx'),
    'utf8'
  )
  expect(appShellSrc).not.toContain('bot.startWorker')
  expect(launcherSrc).not.toContain('bot.startWorker')
  expect(popoverSrc).not.toContain('bot.startWorker')

  const bot: BotRecord = {
    botId: 'bot-1',
    name: 'Steward',
    purpose: 'Coordinate repository checks',
    agentKind: 'codex',
    homePath: '/tmp/bot-1',
    createdAtMs: 1,
    updatedAtMs: 1
  }
  const ws: WorkspaceInfo = {
    workspaceId: 'ws-1',
    path: '/repo/alpha',
    repoPath: '/repo/alpha',
    name: 'Alpha',
    branch: 'main',
    isMainWorktree: true,
    createdAtMs: 1
  }
  const worker: SessionRecord = {
    sessionId: 'w-1',
    workspaceId: 'ws-1',
    cwd: '/repo/alpha',
    agentMode: 'structured',
    agentKind: 'codex',
    cols: 80,
    rows: 24,
    title: 'Check lint',
    status: 'dormant',
    createdByBotId: 'bot-1',
    createdBySessionId: 'p-1',
    createdAtMs: 1,
    updatedAtMs: 2
  }
  act(() =>
    root.render(
      <>
        <BotHeaderActions
          bot={bot}
          managedSessions={[worker]}
          workspacesById={new Map([[ws.workspaceId, ws]])}
          open
          onOpenChange={() => {}}
          onOpenSession={() => {}}
        />
      </>
    )
  )
  expect(document.body.textContent).not.toContain('Start Worker')
  expect(document.body.textContent).not.toContain('启动 Worker')
})

it('keeps Bot SessionPicker strictly limited to clean main sessions (no nested Worker tree) while summarizing active child Workers on the parent row', () => {
  const nowMs = 10_000_000_000
  const chats = [{ sessionId: 'parent-1', title: 'Main Bot Chat', updatedAtMs: nowMs - 1000 }]
  const completedWorkers = Array.from({ length: 6 }, (_, idx) => ({
    sessionId: `done-${idx + 1}`,
    title: `Done Worker #${String(idx + 1).padStart(2, '0')}`,
    createdBySessionId: 'parent-1',
    createdByBotId: 'bot-1',
    status: 'dormant',
    dispatchStatus: 'completed',
    updatedAtMs: nowMs - (6 - idx) * 1000
  }))
  const activeWorker = {
    sessionId: 'run-1',
    title: 'Active Worker',
    createdBySessionId: 'parent-1',
    createdByBotId: 'bot-1',
    status: 'running',
    dispatchStatus: 'running',
    updatedAtMs: nowMs - 500
  }
  const approvalWorker = {
    sessionId: 'wait-1',
    title: 'Approval Worker',
    createdBySessionId: 'parent-1',
    createdByBotId: 'bot-1',
    status: 'waiting_approval',
    pendingApprovalCount: 1,
    updatedAtMs: nowMs - 200
  }

  act(() =>
    root.render(
      <SessionPicker
        bot
        nowMs={nowMs}
        chats={chats}
        workers={[approvalWorker, activeWorker, ...completedWorkers]}
        render={(row) => <span key={row.sessionId}>{row.title}</span>}
      />
    )
  )

  expect(document.body.textContent).toContain('Main Bot Chat')
  const group = document.querySelector<HTMLElement>('.hb-session-picker .hb-disclosure__trigger')!
  expect(group.getAttribute('aria-expanded')).toBe('true')
  act(() => group.click())
  expect(group.getAttribute('aria-expanded')).toBe('false')
  act(() => group.click())
  expect(group.getAttribute('aria-expanded')).toBe('true')
  expect(document.body.textContent).toContain('Main Bot Chat')
  expect(document.querySelector('.hb-worker-children')).toBeNull()
  expect(document.querySelector('.hb-worker-completed-toggle')).toBeNull()
  expect(document.body.textContent).not.toContain('Active Worker')
  expect(document.body.textContent).not.toContain('Approval Worker')
  expect(document.body.textContent).not.toContain('Done Worker #01')

  // Parent session row displays active child Worker summary subtitle
  const parentRecord: SessionRecord = {
    sessionId: 'parent-1',
    workspaceId: '__harbor_bots__',
    botId: 'bot-1',
    cwd: '/tmp',
    title: 'Harbors 优化讨论',
    agentMode: 'structured',
    agentKind: 'antigravity',
    status: 'idle',
    execution: {
      status: 'waiting_approval',
      sessionId: 'wait-1',
      pendingApprovalCount: 1,
      pendingWork: true,
      needsVerification: false,
      failedWork: false,
      reason: 'worker'
    },
    cols: 80,
    rows: 24,
    createdAtMs: nowMs - 5000,
    updatedAtMs: nowMs - 1000
  }
  const childRecords: SessionRecord[] = [
    {
      ...parentRecord,
      sessionId: 'wait-1',
      botId: null,
      workspaceId: 'ws-1',
      title: 'Approval Worker',
      status: 'waiting_approval',
      pendingApprovalCount: 1,
      execution: undefined,
      createdByBotId: 'bot-1',
      createdBySessionId: 'parent-1'
    },
    {
      ...parentRecord,
      sessionId: 'run-1',
      botId: null,
      workspaceId: 'ws-1',
      title: 'Running Worker',
      status: 'running',
      pendingApprovalCount: 0,
      execution: undefined,
      createdByBotId: 'bot-1',
      createdBySessionId: 'parent-1'
    }
  ]

  act(() =>
    root.render(
      <>
        <ProjectSessionRow
          session={parentRecord}
          active
          available
          nowMs={nowMs}
          sessionsById={new Map([[parentRecord.sessionId, parentRecord]])}
          botsById={new Map()}
          childWorkers={childRecords}
          onSelect={() => {}}
          onInspect={() => {}}
        />
      </>
    )
  )
  const sub = document.querySelector('.hb-sidebar__item-sub--warning')
  expect(sub).not.toBeNull()
  expect(sub!.textContent).toMatch(/1 approval · 1 child session running|1 待授权 · 1 个子会话运行中/)
})

it('folds completed Workers under Completed delegations in project scope and keeps viewed history in place without jumping', () => {
  const nowMs = 10_000_000_000
  const chats = [{ sessionId: 'chat-1', title: 'Project Chat', updatedAtMs: nowMs - 1000 }]
  const workers = [
    {
      sessionId: 'w-active',
      title: 'Running Worker',
      createdByBotId: 'bot-1',
      status: 'running',
      updatedAtMs: nowMs - 500
    },
    {
      sessionId: 'w-done',
      title: 'Finished Worker',
      createdByBotId: 'bot-1',
      status: 'dormant',
      dispatchStatus: 'completed',
      keepAlive: true,
      updatedAtMs: nowMs - 2000
    }
  ]

  act(() =>
    root.render(
      <SessionPicker
        nowMs={nowMs}
        chats={chats}
        workers={workers}
        render={(row) => <span key={row.sessionId}>{row.title}</span>}
      />
    )
  )

  expect(document.body.textContent).toContain('Project Chat')
  expect(document.body.textContent).toContain('Running Worker')
  expect(document.body.textContent).not.toContain('Finished Worker')

  // Viewing the completed historical Worker keeps it inside Completed delegations (auto-expanded) instead of jumping to Sessions
  const grouped = pickerGroups(chats, workers, [], [], { nowMs, activeId: 'w-done' })
  const byKey = new Map(grouped.map((g) => [g.key, g.rows.map((r) => r.sessionId)]))
  expect(byKey.get('tools.sessions')).toEqual(['w-active', 'chat-1'])
  expect(byKey.get('tools.completedDelegations')).toEqual(['w-done'])

  act(() =>
    root.render(
      <SessionPicker
        nowMs={nowMs}
        activeId="w-done"
        chats={chats}
        workers={workers}
        render={(row) => <span key={row.sessionId}>{row.title}</span>}
      />
    )
  )
  expect(document.body.textContent).toContain('Finished Worker')
})

it('auto-folds 24h idle chats and exited or 24h idle unpinned terminals into Older without jumping when viewed', () => {
  const nowMs = 10_000_000_000
  const oldTs = nowMs - OLDER_IDLE_MS - 60_000
  const freshTs = nowMs - 60_000

  type TestRow = {
    sessionId: string
    title: string
    sessionKind?: string
    runtimeKind?: string
    status?: string
    dispatchStatus?: string
    createdBySessionId?: string
    createdByBotId?: string
    updatedAtMs?: number
  }
  const chats: TestRow[] = [
    { sessionId: 'fresh', title: 'Fresh Chat', status: 'dormant', updatedAtMs: freshTs },
    { sessionId: 'old-idle', title: 'Old Idle Chat', status: 'dormant', updatedAtMs: oldTs },
    { sessionId: 'old-pinned', title: 'Old Pinned Chat', status: 'dormant', updatedAtMs: oldTs },
    { sessionId: 'old-open', title: 'Old Open Chat', status: 'dormant', updatedAtMs: oldTs },
    { sessionId: 'old-running', title: 'Old Running Chat', status: 'running', updatedAtMs: oldTs },
    { sessionId: 'old-parent', title: 'Old Parent With Active Child', status: 'dormant', updatedAtMs: oldTs },
    { sessionId: 'term-fresh', title: 'Fresh Shell', sessionKind: 'terminal', runtimeKind: 'pty', status: 'idle', updatedAtMs: freshTs },
    { sessionId: 'term-exited', title: 'Exited Shell', sessionKind: 'terminal', runtimeKind: 'pty', status: 'exited', updatedAtMs: freshTs },
    { sessionId: 'term-old', title: 'Old Shell', sessionKind: 'terminal', runtimeKind: 'pty', status: 'idle', updatedAtMs: oldTs },
    { sessionId: 'term-pinned', title: 'Pinned Shell', sessionKind: 'terminal', runtimeKind: 'pty', status: 'idle', updatedAtMs: oldTs }
  ]
  const workers: TestRow[] = [
    {
      sessionId: 'child-run',
      title: 'Child Running',
      createdBySessionId: 'old-parent',
      createdByBotId: 'bot-1',
      status: 'running',
      updatedAtMs: freshTs
    }
  ]

  const botOrder = (active: boolean) => pickerGroups(chats.slice(0, 6), workers, [], ['old-pinned'], {
    bot: true, nowMs, activeParentIds: new Set(active ? ['old-parent'] : [])
  }).find(group => group.key === 'tools.sessions')!.rows.map(row => row.sessionId)
  expect(botOrder(true).slice(0, 3)).toEqual(['old-pinned', 'old-parent', 'fresh'])
  expect(botOrder(false)).not.toContain('old-parent')

  const grouped = pickerGroups(chats, workers, [], ['old-pinned', 'term-pinned'], {
    nowMs,
    activeId: 'old-open',
    activeParentIds: new Set(['old-parent'])
  })
  const byKey = new Map(grouped.map((g) => [g.key, g.rows.map((r) => r.sessionId)]))
  expect(byKey.get('tools.sessions')).toContain('fresh')
  expect(byKey.get('tools.sessions')).toContain('old-pinned')
  expect(byKey.get('tools.sessions')).toContain('old-running')
  expect(byKey.get('tools.sessions')).toContain('old-parent')
  expect(byKey.get('tools.sessions')).not.toContain('old-open')
  expect(byKey.get('nav.terminal')).toEqual(['term-pinned', 'term-fresh'])
  expect(byKey.get('tools.older')).toEqual(
    expect.arrayContaining(['old-idle', 'old-open', 'term-exited', 'term-old'])
  )

  // P-009: SessionPicker drops its local search box and active-hidden banner.
  act(() =>
    root.render(
      <SessionPicker
        bot
        nowMs={nowMs}
        chats={chats}
        workers={[
          ...workers,
          {
            sessionId: 'child-done',
            title: 'Old Completed Delegation',
            createdBySessionId: 'old-idle',
            createdByBotId: 'bot-1',
            status: 'dormant',
            dispatchStatus: 'completed',
            updatedAtMs: oldTs
          }
        ]}
        pinnedIds={['old-pinned', 'term-pinned']}
        activeId="fresh"
        render={(row) => <span key={row.sessionId}>{row.title}</span>}
      />
    )
  )

  expect(document.body.textContent).not.toContain('Old Idle Chat')
  expect(document.body.textContent).not.toContain('Old Completed Delegation')
  expect(document.querySelector('v-input[type="search"]')).toBeNull()
  expect(document.querySelector('.hb-session-picker__active-hint')).toBeNull()
})

it('renders TurnView workerNotice as a clickable jump button to open historical Worker conversations', () => {
  const onOpenWorker = vi.fn()
  act(() =>
    root.render(
      <>
        <TurnView
          turn={{
            turnId: 't-1',
            userPrompt: '',
            status: 'completed',
            startedAtMs: 1000,
            workerNotice: {
              worker: 'sess-w1',
              title: 'Refactor auth',
              seq: 4,
              outcome: 'completed'
            },
            messages: [{ messageId: 'm-1', role: 'assistant', text: 'Done!', updatedAtMs: 1000 }],
            tools: []
          }}
          active={false}
          onOpenWorker={onOpenWorker}
        />
      </>
    )
  )

  const noticeBtn = document.querySelector<HTMLButtonElement>('.hb-chat__worker-notice')!
  expect(noticeBtn).not.toBeNull()
  expect(noticeBtn.textContent).toContain('Refactor auth')
  act(() => noticeBtn.click())
  expect(onOpenWorker).toHaveBeenCalledTimes(1)
})

it('auto-folds finished automated task Bot sessions into Older while keeping running or attention-needed ones visible', () => {
  const nowMs = 10_000_000_000
  const freshTs = nowMs - 30_000
  const chats = [
    { sessionId: 'manual-chat', title: 'Manual Bot Chat', status: 'idle', updatedAtMs: freshTs },
    { sessionId: 'auto-idle', title: 'Daily Digest · 09:00', status: 'idle', updatedAtMs: freshTs, launch: { automated: true } },
    { sessionId: 'auto-dormant', title: 'Daily Digest · 08:00', status: 'dormant', updatedAtMs: freshTs, launch: { automated: true } },
    { sessionId: 'auto-running', title: 'Hourly Audit · 10:00', status: 'running', updatedAtMs: freshTs, launch: { automated: true } },
    { sessionId: 'auto-approval', title: 'Deploy Check · 10:00', status: 'waiting_approval', pendingApprovalCount: 1, updatedAtMs: freshTs, launch: { automated: true } },
    { sessionId: 'auto-error', title: 'Broken Job · 10:00', status: 'error', updatedAtMs: freshTs, launch: { automated: true } }
  ]

  const grouped = pickerGroups(chats, [], [], [], { nowMs })
  const byKey = new Map(grouped.map((g) => [g.key, g.rows.map((r) => r.sessionId)]))

  expect(byKey.get('tools.waiting')).toEqual(expect.arrayContaining(['auto-approval', 'auto-error']))
  expect(byKey.get('tools.sessions')).toEqual(expect.arrayContaining(['manual-chat', 'auto-running']))
  expect(byKey.get('tools.sessions')).not.toContain('auto-idle')
  expect(byKey.get('tools.sessions')).not.toContain('auto-dormant')
  expect(byKey.get('tools.older')).toEqual(expect.arrayContaining(['auto-idle', 'auto-dormant']))
})
