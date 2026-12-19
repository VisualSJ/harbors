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
import { TurnView } from '../../../../frontend/feature-agent-chat/internal/TurnView.js'
import { BotHeaderActions } from '../../../../frontend/feature-bot/internal/BotManagedPopover.js'
import { TooltipProvider } from '../../../../frontend/design-system/index.js'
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
    resolve(process.cwd(), 'frontend/app-shell/internal/AgentLauncher.tsx'),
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
      <TooltipProvider>
        <BotHeaderActions
          bot={bot}
          managedSessions={[worker]}
          workspacesById={new Map([[ws.workspaceId, ws]])}
          open
          onOpenChange={() => {}}
          onOpenSession={() => {}}
        />
      </TooltipProvider>
    )
  )
  expect(document.body.textContent).not.toContain('Start Worker')
  expect(document.body.textContent).not.toContain('启动 Worker')
})

it('folds completed Workers under each Bot parent with 5/+8 stepped pagination while keeping active Workers visible', () => {
  const nowMs = 10_000_000_000
  const chats = [{ sessionId: 'parent-1', title: 'Main Bot Chat', updatedAtMs: nowMs - 1000 }]
  const completedWorkers = Array.from({ length: 14 }, (_, idx) => ({
    sessionId: `done-${idx + 1}`,
    title: `Done Worker #${String(idx + 1).padStart(2, '0')}`,
    createdBySessionId: 'parent-1',
    createdByBotId: 'bot-1',
    status: 'dormant',
    dispatchStatus: 'completed',
    updatedAtMs: nowMs - (14 - idx) * 1000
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

  act(() =>
    root.render(
      <SessionPicker
        bot
        nowMs={nowMs}
        chats={chats}
        workers={[activeWorker, ...completedWorkers]}
        render={(row) => <span key={row.sessionId}>{row.title}</span>}
      />
    )
  )

  const childrenBox = document.querySelector('.hb-worker-children')!
  expect(childrenBox.textContent).toContain('Active Worker')
  expect(childrenBox.textContent).not.toContain('Done Worker #14')

  const toggle = document.querySelector<HTMLButtonElement>('.hb-worker-completed-toggle')!
  expect(toggle).not.toBeNull()
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(toggle.textContent).toContain('14')

  // First click expands most recent 5 (#14..#10)
  act(() => toggle.click())
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(document.body.textContent).toContain('Done Worker #14')
  expect(document.body.textContent).toContain('Done Worker #10')
  expect(document.body.textContent).not.toContain('Done Worker #09')

  // First "Show more" expands by +8 -> 13 visible (#14..#02), 1 remaining
  const moreBtn1 = document.querySelector<HTMLButtonElement>('.hb-worker-completed-more')!
  expect(moreBtn1.textContent).toContain('9')
  act(() => moreBtn1.click())
  expect(document.body.textContent).toContain('Done Worker #02')
  expect(document.body.textContent).not.toContain('Done Worker #01')

  // Second "Show more" shows all 14 and turns into "Collapse"
  const moreBtn2 = document.querySelector<HTMLButtonElement>('.hb-worker-completed-more')!
  expect(moreBtn2.textContent).toContain('1')
  act(() => moreBtn2.click())
  expect(document.body.textContent).toContain('Done Worker #01')

  // Collapse hides completed list again
  const collapseBtn = document.querySelector<HTMLButtonElement>('.hb-worker-completed-more')!
  act(() => collapseBtn.click())
  expect(document.body.textContent).not.toContain('Done Worker #14')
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

  // P-009: SessionPicker drops its local search box and active-hidden banner;
  // collapsed groups stay folded and discovery lives in global WorkspaceSearch.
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
  expect(document.querySelector('input[type="search"]')).toBeNull()
  expect(document.querySelector('.hb-session-picker__active-hint')).toBeNull()
})

it('renders TurnView workerNotice as a clickable jump button to open historical Worker conversations', () => {
  const onOpenWorker = vi.fn()
  act(() =>
    root.render(
      <TooltipProvider>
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
      </TooltipProvider>
    )
  )

  const noticeBtn = document.querySelector<HTMLButtonElement>('.hb-chat__worker-notice')!
  expect(noticeBtn).not.toBeNull()
  expect(noticeBtn.textContent).toContain('Refactor auth')
  act(() => noticeBtn.click())
  expect(onOpenWorker).toHaveBeenCalledTimes(1)
})
