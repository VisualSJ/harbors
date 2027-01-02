import { temporaryGroup, temporaryProjects } from '../../../../frontend/app-shell/internal/temporary-project.js'
import { hostKey, temporaryScope } from '@harbor/contracts'
import { Fragment } from 'react'
import type { SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { agentStatusIndicator, agentStatusLabel, groupWorkers } from '../../../../frontend/agent-ui/index.js'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { t } from '../../../../frontend/design-system/index.js'
import { pickerGroups, sessionsForPicker } from '../../../../frontend/app-shell/internal/SessionPicker.js'
import { workbenchPlugin } from '../../../../frontend/app-shell/internal/workbench-plugin.js'
import { botPlugin } from '../../../../frontend/feature-bot/index.js'
import { formatParentActiveWorkerSummary } from '../../../../frontend/app-shell/internal/app-shell-helpers.js'
import { ProjectSessionRow } from '../../../../frontend/app-shell/internal/ProjectSessionRow.js'
import { ProjectRow, ProjectTree, projectMenu, projectSessionsByWorkspace } from '../../../../frontend/app-shell/internal/ProjectTree.js'
import { WorkspaceEmptyState } from '../../../../frontend/app-shell/internal/ShellChrome.js'

const alpha: WorkspaceInfo = {
  workspaceId: 'a', path: '/a', repoPath: '/a', name: 'Alpha', branch: 'main',
  createdAtMs: 1, isMainWorktree: true
}
const beta = { ...alpha, workspaceId: 'b', name: 'Beta', path: '/b' }
const shell: SessionRecord = {
  sessionId: 'shell-a', workspaceId: 'a', status: 'exited', capabilities: ['archive'],
  sessionKind: 'terminal', runtimeKind: 'pty', agentMode: 'none', agentKind: null,
  cwd: '/a', title: 'Shell', cols: 80, rows: 40, createdAtMs: 1, updatedAtMs: 1
}

describe('project session tree', () => {
  it('orders non-empty natural groups as Waiting -> Sessions -> Terminal -> Older -> Completed delegations -> Archived and respects pins', () => {
    const nowMs = 100_000_000
    const row = (sessionId: string, status: string, updatedAtMs = nowMs - 10_000, sessionKind: 'agent' | 'terminal' = 'agent') =>
      ({ sessionId, status, title: sessionId, updatedAtMs, sessionKind })
    const archived = row('archive', 'waiting_input')
    const worker = row('worker', 'dormant')
    const term = row('shell', 'running', nowMs - 5_000, 'terminal')
    const stale = row('stale', 'dormant', nowMs - 25 * 60 * 60 * 1000)
    const groups = pickerGroups(
      [
        row('old', 'dormant', nowMs - 25 * 60 * 60 * 1000),
        row('main', 'running'),
        row('active', 'running'),
        row('input', 'waiting_input'),
        row('new', 'dormant', nowMs - 2_000),
        stale,
        term,
        archived
      ],
      [worker, { ...row('failure', 'exited'), dispatchStatus: 'failed' }, { ...row('pending', 'dormant'), dispatchStatus: 'pending' }],
      [archived],
      ['old'],
      { nowMs }
    )
    expect(groups.map(group => ({ key: group.key, ids: group.rows.map(s => s.sessionId) }))).toEqual([
      { key: 'tools.waiting', ids: ['input', 'failure', 'pending'] },
      { key: 'tools.sessions', ids: ['old', 'new', 'main', 'active'] },
      { key: 'nav.terminal', ids: ['shell'] },
      { key: 'tools.older', ids: ['stale'] },
      { key: 'tools.completedDelegations', ids: ['worker'] },
      { key: 'session.archived', ids: ['archive'] }
    ])
  })

  it('groups by project and limits bulk archiving to its eligible sessions', () => {
    const remoteShell = { ...shell, workspaceId: 'b', sessionId: 'shell-b' }
    const managed = { ...shell, sessionId: 'bot-child', createdByBotId: 'bot', sessionKind: 'agent' as const }
    const archived = { ...shell, sessionId: 'archived', management: 'archived' as const }
    const locked = { ...shell, sessionId: 'locked', capabilities: [] }
    const online = { ...shell, sessionId: 'online', status: 'waiting_approval' as const, pendingApprovalCount: 2 }
    const groups = projectSessionsByWorkspace([
      shell, remoteShell, archived, managed, locked, online, { ...managed, botId: 'bot', sessionId: 'bot-main' }
    ])
    expect(groups.get('a')).toEqual({
      running: false,
      pending: 2,
      attention: true,
      error: false,
      exited: ['shell-a', 'bot-child']
    })
    expect(groups.get('b')?.exited).toEqual(['shell-b'])
  })

  it('keeps pending and failed workers visible and collapses only ended work',()=>{
    const base={...shell,createdByBotId:'owner'}
    const ended={...base,dispatchStatus:'completed' as const}
    const failed={...base,dispatchStatus:'failed' as const}
    const waiting={...ended,status:'waiting_input' as const}
    expect(groupWorkers([ended,failed,waiting,shell,{...base,management:'archived'}]))
      .toEqual({active:[failed,waiting],finished:[ended]})
  })

  it('treats manually resumed running workers with historical failed dispatchStatus as running across picker, WorkerGroup, and parent summary', () => {
    const nowMs = 100_000_000
    const recoveringWorker: SessionRecord = {
      ...shell,
      sessionId: 'w-recovering',
      sessionKind: 'agent',
      runtimeKind: 'structured',
      agentMode: 'structured',
      agentKind: 'codex',
      createdByBotId: 'bot-owner',
      createdBySessionId: 'parent-1',
      status: 'running',
      dispatchStatus: 'failed',
      updatedAtMs: nowMs - 1_000
    }
    const errorWorker: SessionRecord = {
      ...recoveringWorker,
      sessionId: 'w-still-failed',
      status: 'error',
      dispatchStatus: 'failed',
      updatedAtMs: nowMs - 2_000
    }

    // 1) SessionPicker places recovering running Worker into active sessions instead of waiting/failed
    const groups = pickerGroups([], [recoveringWorker, errorWorker], [], [], { nowMs })
    expect(groups.find((g) => g.key === 'tools.waiting')?.rows.map((r) => r.sessionId)).toEqual([
      'w-still-failed'
    ])
    expect(groups.find((g) => g.key === 'tools.sessions')?.rows.map((r) => r.sessionId)).toEqual([
      'w-recovering'
    ])

    // 2) WorkerGroup orders genuinely failed/error ahead of actively running recovery
    expect(groupWorkers([recoveringWorker, errorWorker]).active.map((s) => s.sessionId)).toEqual([
      'w-still-failed',
      'w-recovering'
    ])

    // 3) Parent sidebar summary reports running instead of failed once the failed Worker is running
    expect(formatParentActiveWorkerSummary([recoveringWorker], t)).toEqual({
      text: t('worker.parentSubRunning', { count: 1 }),
      tone: 'running'
    })
    expect(formatParentActiveWorkerSummary([errorWorker], t)).toEqual({
      text: t('worker.summaryFailed', { count: 1 }),
      tone: 'danger'
    })
  })

  it('routes each menu action to its own project, includes copy-path, and omits removed project settings', () => {
    const actions = { onImportExternal: vi.fn(), onTerminal: vi.fn(), onAgent: vi.fn(), canCreateAgent: true, canCreateTerminal: true }
    const menuA = projectMenu('a', actions, t, '/Users/dev/alpha')
    const menuB = projectMenu('b', actions, t, '/Users/dev/beta')
    menuB.find(item => item.id === 'terminal')!.onSelect()
    menuA.find(item => item.id === 'agent')!.onSelect()
    menuB.find(item => item.id === 'import')!.onSelect()
    expect(actions.onImportExternal).toHaveBeenCalledWith('b')
    expect(actions.onTerminal.mock.calls).toEqual([['b']])
    expect(actions.onAgent.mock.calls).toEqual([['a']])
    expect(menuA.find(item => item.id === 'copy-path')?.label).not.toContain('/Users/dev/alpha')
    expect(menuA.some(item => item.id === 'settings')).toBe(false)
    const disabled = projectMenu('b', { ...actions, canCreateAgent: false }, t)
    expect(disabled.find(item => item.id === 'import')?.disabled).toBe(true)
    expect(disabled.find(item => item.id === 'agent')?.disabled).toBe(true)
    expect(disabled.find(item => item.id === 'terminal')?.disabled).toBe(false)
  })

  it('keeps empty projects on one line with metadata and creation still accessible', () => {
    const html = renderToStaticMarkup(createElement(Fragment, { children: createElement(ProjectTree, {
      workspaces: [alpha], sessions: [], selectedId: 'a', sortRows: rows => rows, pinItem: () => ({ id: 'pin', label: 'Pin', onSelect: vi.fn() }),
      canCreateAgent: true, canCreateTerminal: true,
      onTerminal: vi.fn(), onAgent: vi.fn(), onAdd: vi.fn(), onSelect: vi.fn(), onRemove: vi.fn()
    }) }))
    expect(html).toContain('title="Alpha · main · ')
    expect(html).toContain('aria-label="Add project"')
    expect(html).toContain('More actions for Alpha')
    expect(html).not.toContain('Hide sessions in Alpha')
    expect(html).not.toContain('No sessions yet')
  })

  it('leaves one menu per project without expanding sessions under the active row', () => {
    const html = renderToStaticMarkup(createElement(Fragment, { children: createElement(ProjectTree, {
      workspaces: [alpha, beta], sessions: [shell, { ...shell, sessionId: 'shell-b', workspaceId: 'b' }],
      selectedId: 'a', sortRows: rows => rows, pinItem: () => ({ id: 'pin', label: 'Pin', onSelect: vi.fn() }), canCreateAgent: true, canCreateTerminal: true,
      onTerminal: vi.fn(), onAgent: vi.fn(), onAdd: vi.fn(), onSelect: vi.fn(), onRemove: vi.fn()
    }) }))
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('More actions for Alpha')
    expect(html).toContain('More actions for Beta')
    expect(html.match(/aria-haspopup="menu"/g)).toHaveLength(2)
    expect(html).not.toContain('shell-a')
    expect(html).not.toContain('shell-b')
    expect(html).not.toContain('Remove project')
    expect(html).not.toContain('hb-disclosure')
  })

  it('limits the picker to the selected project or Bot (excluding outbound Workers from Bot picker) and includes archived sessions once', () => {
    const main = { ...shell, sessionId: 'main', workspaceId: 'internal', botId: 'bot' }
    const chat = { ...main, sessionId: 'chat' }
    const archivedBotChat = { ...main, sessionId: 'archived-bot', management: 'archived' as const }
    const worker = { ...shell, sessionId: 'worker', createdByBotId: 'bot', createdBySessionId: 'chat' }
    const other = { ...worker, sessionId: 'other', workspaceId: 'b', createdBySessionId: 'main' }
    const archived = { ...worker, sessionId: 'archived', management: 'archived' as const }
    const peer = { ...worker, sessionId: 'mini/worker', createdByBotId: 'mini/bot', workspaceId: 'mini/a' }
    const rows = [chat, shell, worker, other, main, archivedBotChat, archived, peer]
    expect(sessionsForPicker(rows, botPlugin.feature, 'bot')).toEqual({
      chats: [chat, main], workers: [], archived: [archivedBotChat]
    })
    expect(sessionsForPicker(rows, workbenchPlugin.feature, alpha.workspaceId)).toEqual({
      chats: [shell], workers: [worker], archived: [archived]
    })
  })

  it('offers a single project terminal entry alongside new chat', () => {
    const items = projectMenu('a', {
      canCreateAgent: true, canCreateTerminal: true, onAgent: vi.fn(), onTerminal: vi.fn()
    }, t)
    expect(items.map(i => i.id)).toEqual(['agent', 'terminal'])
    expect(items[1]!.label).toBe(t('chat.openTerminal'))
  })

  it('enforces 4-color × pulse/static status indicators (dormant muted static, waiting_input warning pulse) and shows passive detected CLI hints on terminal rows', () => {
    expect(agentStatusIndicator('running')).toEqual({ tone: 'running', pulse: true })
    expect(agentStatusIndicator('idle')).toEqual({ tone: 'idle', pulse: false })
    expect(agentStatusIndicator('dormant')).toEqual({ tone: 'muted', pulse: false })
    expect(agentStatusIndicator('waiting_approval')).toEqual({ tone: 'warning', pulse: true })
    expect(agentStatusIndicator('waiting_input')).toEqual({ tone: 'warning', pulse: true })
    expect(agentStatusIndicator('error')).toEqual({ tone: 'error', pulse: false })
    expect(agentStatusIndicator('exited')).toEqual({ tone: 'muted', pulse: false })
    expect(agentStatusLabel('dormant', t)).toBe('Idle')
    expect(agentStatusLabel('exited', t)).toBe('Ended (read-only)')

    const stats = projectSessionsByWorkspace([
      { ...shell, workspaceId: 'ws-input', sessionId: 's-in', status: 'waiting_input' },
      { ...shell, workspaceId: 'ws-err', sessionId: 's-err', status: 'error' },
      { ...shell, workspaceId: 'ws-dormant', sessionId: 's-dorm', status: 'dormant' }
    ])
    expect(stats.get('ws-input')).toMatchObject({ attention: true, running: false, error: false })
    expect(stats.get('ws-err')).toMatchObject({ attention: false, running: false, error: true })
    expect(stats.get('ws-dormant')).toMatchObject({ attention: false, running: false, error: false })

    const renderProjectDot = (props: { attention?: boolean; running?: boolean; error?: boolean }) =>
      renderToStaticMarkup(
        createElement(Fragment, {
          children: createElement(ProjectRow, {
            name: 'Demo',
            items: [],
            ...props
          })
        })
      )
    expect(renderProjectDot({ attention: true })).toContain('hb-status-dot--warning hb-status-dot--pulse')
    expect(renderProjectDot({ running: true })).toContain('hb-status-dot--running hb-status-dot--pulse')
    expect(renderProjectDot({ error: true })).toContain('hb-status-dot--error')
    expect(renderProjectDot({ error: true })).not.toContain('hb-status-dot--pulse')
    expect(renderProjectDot({})).not.toContain('hb-status-dot ')

    const detectedTerminal: SessionRecord = {
      ...shell,
      status: 'running',
      agentMode: 'pty',
      agentKind: 'claude'
    }
    const html = renderToStaticMarkup(createElement(Fragment, {
      children: createElement(ProjectSessionRow, {
        session: detectedTerminal,
        active: false,
        available: true,
        nowMs: 1000,
        sessionsById: new Map([[detectedTerminal.sessionId, detectedTerminal]]),
        botsById: new Map(),
        onSelect: vi.fn(),
        onInspect: vi.fn()
      })
    }))
    expect(html).toContain('Detected CLI · claude')
    expect(html).not.toContain('Hibernated')
  })

  it('aligns ProjectRow with BotRow two-line left-aligned host badge layout and unifies New Chat & SessionKindIcon mappings', () => {
    // 1. Single-host ProjectRow (empty/whitespace host): omits .hb-project__meta and empty dropdown menu
    const singleHostHtml = renderToStaticMarkup(
      createElement(Fragment, {
        children: createElement(ProjectRow, {
          name: 'Harbors',
          host: '   ',
          pending: 3,
          items: [],
          onChangeIcon: vi.fn(),
          onSelect: vi.fn()
        })
      })
    )
    expect(singleHostHtml).toContain('hb-sidebar__item-main')
    expect(singleHostHtml).toContain('hb-sidebar__item-text')
    expect(singleHostHtml).toContain('hb-sidebar__item-title-row hb-project__title-row')
    expect(singleHostHtml).not.toContain('hb-project__meta')
    expect(singleHostHtml).not.toContain('hb-node-label')
    expect(singleHostHtml).not.toContain('aria-haspopup="menu"')
    expect(singleHostHtml).toContain('hb-sidebar__icon-trigger')

    // Disabled row (!onSelect) disables avatar picker trigger button
    const disabledRowHtml = renderToStaticMarkup(
      createElement(Fragment, {
        children: createElement(ProjectRow, {
          name: 'ReadonlyRepo',
          items: [],
          onChangeIcon: vi.fn()
        })
      })
    )
    expect(disabledRowHtml).not.toContain('hb-sidebar__icon-trigger')

    // 2. Multi-host ProjectRow: renders left-aligned HostLabel inside second-line .hb-project__meta and complements hover title
    const multiHostHtml = renderToStaticMarkup(
      createElement(Fragment, {
        children: createElement(ProjectRow, {
          name: 'Harbors',
          host: 'Mac-mini',
          hostTone: 2,
          description: 'Harbors · main · /srv/harbors',
          items: [{ id: 'unpin', label: 'Unpin', onSelect: vi.fn() }],
          onSelect: vi.fn()
        })
      })
    )
    expect(multiHostHtml).toContain('title="Harbors · main · /srv/harbors · Mac-mini"')
    const metaMatch = multiHostHtml.match(
      /<span class="hb-project__meta">([\s\S]*?)<\/span><\/div><\/div><\/v-button>/
    )
    expect(metaMatch).not.toBeNull()
    expect(metaMatch![1]).toContain('hb-node-label')
    expect(metaMatch![1]).toContain('data-host-tone="2"')
    expect(metaMatch![1]).toContain('>Mac-mini</small>')
    expect(multiHostHtml).toContain('aria-haspopup="menu"')

    // 3. CSS guards: no margin-left: auto on .hb-project .hb-node-label, no padding-block: 4px clamp, scoped title flex
    const css = readFileSync(
      path.resolve(process.cwd(), 'frontend/app-shell/internal/app-shell.css'),
      'utf8'
    )
    expect(css).not.toMatch(/\.hb-project\s+\.hb-node-label\s*\{\s*margin-left:\s*auto;/)
    const projectItemRule = css.match(/\.hb-project\s+\.hb-sidebar__item\s*\{[^}]*\}/)?.[0] ?? ''
    expect(projectItemRule).toContain('min-height: 36px;')
    expect(projectItemRule).not.toContain('padding-block: 4px')
    expect(css).toMatch(
      /\.hb-project__title-row\s+\.hb-sidebar__item-title\s*\{\s*flex:\s*1;\s*min-width:\s*0;\s*\}/
    )

    // 4. New Chat belongs to the project menu
    const menuItems = projectMenu(
      'a',
      {
        canCreateAgent: true,
        canCreateTerminal: true,
        onAgent: vi.fn(),
        onTerminal: vi.fn(),
      },
      t
    )
    const agentIconHtml = renderToStaticMarkup(menuItems.find((i) => i.id === 'agent')!.icon as never)
    expect(agentIconHtml).toContain('lucide-message-square')

    const emptyWorkspaceHtml = renderToStaticMarkup(
      createElement(WorkspaceEmptyState, {
        hasWorkspaces: true,
        activeWorkspace: alpha,
        connected: true,
        hasConnectionKey: true,
        onOpenProject: vi.fn(),
        onCreateBot: vi.fn(),
      })
    )
    expect(emptyWorkspaceHtml).not.toContain(t('sidebar.addAgent'))
    expect(emptyWorkspaceHtml).toContain(alpha.path)

    // 5. ProjectSessionRow uses SessionKindIcon (ChatIcon for native chat, BotIcon for delegated worker)
    const nativeChat: SessionRecord = {
      ...shell,
      sessionId: 'chat-a',
      sessionKind: 'agent',
      runtimeKind: 'structured',
      agentMode: 'structured',
      agentKind: 'codex',
      status: 'running'
    }
    const delegatedWorker: SessionRecord = {
      ...nativeChat,
      sessionId: 'worker-a',
      createdByBotId: 'bot-1'
    }
    const renderRow = (s: SessionRecord) =>
      renderToStaticMarkup(
        createElement(Fragment, {
          children: createElement(ProjectSessionRow, {
            session: s,
            active: false,
            available: true,
            nowMs: 1000,
            sessionsById: new Map([[s.sessionId, s]]),
            botsById: new Map(),
            onSelect: vi.fn(),
            onInspect: vi.fn()
          })
        })
      )
    const chatRowHtml = renderRow(nativeChat)
    const workerRowHtml = renderRow(delegatedWorker)
    expect(chatRowHtml).toContain('lucide-message-square')
    expect(chatRowHtml).toContain('data-tone="running"')
    expect(workerRowHtml).toContain('lucide-bot')
  })
})

it('counts a pending Worker once across feature badges while retaining both resource summaries', async () => {
  const { explorerSummaries } = await import('../../../../frontend/app-shell/internal/ResourceExplorer.js')
  const parent = { ...shell, sessionId: 'parent', botId: 'bot', pendingApprovalCount: 0,
    execution: { status: 'waiting_approval', pendingApprovalCount: 2 } } as SessionRecord
  const worker = { ...shell, sessionId: 'worker', createdByBotId: 'bot', createdBySessionId: 'parent',
    pendingApprovalCount: 2, status: 'waiting_approval' as const }
  const summary = explorerSummaries([parent, worker, worker, { ...worker, sessionId: 'old', management: 'archived' }])
  expect(summary.get('bot')?.count).toBe(2)
  expect(summary.get('bot:bot')?.count).toBe(2)
  expect(summary.get('project:' + worker.workspaceId)?.count).toBe(2)
  expect(summary.get('project')?.count ?? 0).toBe(0)
})

it('keeps navigation and creation accessible before the first project exists', () => {
  const html = renderToStaticMarkup(createElement(WorkspaceEmptyState, {
    sidebarToggle: createElement('button', {}, 'Browse resources'),
    hasWorkspaces: false, hideTitle: true, connected: true, hasConnectionKey: true,
    onOpenProject: vi.fn(),
    onCreateBot: vi.fn()
  }))
  expect(html).toContain('Browse resources')
  expect(html.match(/<(?:v-)?button/g)).toHaveLength(3)
  expect(html).not.toContain('disabled')
})

it('keeps unregistered conversations host-local, excluding side chats, workers and missing projects', () => {
  const session = (host: string, id: string): SessionRecord => {
    const sessionId = hostKey(host, id)
    return { ...shell, sessionId, workspaceId: temporaryScope(sessionId), agentMode: 'structured', sessionKind: 'agent' }
  }
  const local = session('', 'sess_a')
  const peer = session('a'.repeat(64), 'sess_a')
  const rows = [
    local, peer, { ...session('', 'sess_b'), sideOfSessionId: 'sess_a' },
    { ...session('', 'sess_c'), createdBySessionId: 'sess_a' },
    { ...session('', 'sess_d'), botId: 'bot' }, { ...local, workspaceId: 'removed' }
  ]
  const groups = temporaryProjects(rows, new Map(), 'No project')
  expect([...groups.keys()]).toEqual([local.workspaceId, peer.workspaceId])
  expect(temporaryGroup(local.workspaceId)).not.toBe(temporaryGroup(peer.workspaceId))
  const saved = new Map([[local.workspaceId, { ...alpha, workspaceId: local.workspaceId }]])
  expect([...temporaryProjects(rows, saved, 'No project').keys()]).toEqual([peer.workspaceId])
})
