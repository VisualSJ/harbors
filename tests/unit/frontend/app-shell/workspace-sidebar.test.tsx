// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkspaceSidebar } from '../../../../frontend/app-shell/internal/WorkspaceSidebar.js'
import { ProjectTree } from '../../../../frontend/app-shell/internal/ProjectTree.js'
import { SessionPicker } from '../../../../frontend/app-shell/internal/SessionPicker.js'
import { useSidebarOrder } from '../../../../frontend/app-shell/internal/sidebar-order.js'
import { resolveInstantProjectLaunch } from '../../../../frontend/agent-ui/index.js'
import { AgentLauncher } from '../../../../frontend/feature-agent/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { readNavigation, saveNavigation } from '../../../../frontend/app-shell/internal/navigation.js'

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

it('keeps selections in place and remembers only explicit pins across renders and reloads', () => {
  function Rows({ selected }: { selected: string }) {
    const { sortRows, pinItem } = useSidebarOrder('bot')
    return (
      <>
        {sortRows(
          ['local', 'peer', 'third'].map((id) => (
            <button aria-pressed={selected === id} key={id} onClick={() => pinItem(id).onSelect()}>
              {id}
            </button>
          ))
        )}
      </>
    )
  }
  const select = (selected: string) => act(() => root.render(<Rows selected={selected} />))
  select('peer')
  expect(document.body.textContent).toBe('localpeerthird')
  act(() => document.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')[1]!.click())
  select('third')
  expect(document.body.textContent).toBe('peerlocalthird')
  act(() => root.unmount())
  root = mount()
  select('local')
  expect(document.body.textContent).toBe('peerlocalthird')
  act(() => document.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')!.click())
  expect(document.body.textContent).toBe('localpeerthird')
})

it('keeps collapsed finished and archived rows hidden without a local SessionPicker search box', () => {
  const finished = { sessionId: 'done', title: 'Match done', status: 'exited' }
  const archived = { sessionId: 'old', title: 'Match archived', status: 'exited' }
  act(() =>
    root.render(
      <SessionPicker
        chats={[]}
        workers={[finished]}
        archived={[archived]}
        render={(row) => <div key={row.sessionId}>{row.title}</div>}
      />
    )
  )
  expect(document.querySelector('v-input')).toBeNull()
  expect(document.body.textContent).not.toContain('Match')
})

it('omits child workers and segmented host filters from Bot SessionPicker while keeping incoming delegated main chats visible', () => {
  const chats = [
    { sessionId: 'a', title: 'Parent' },
    {
      sessionId: 'inbound',
      title: 'Inbound 1-hop Chat',
      botId: 'bot-cur',
      delegatedFrom: { botId: 'bot-other', sessionId: 'p-other' }
    }
  ]
  const workers = [
    { sessionId: 'b', title: 'Build', createdBySessionId: 'a', status: 'running' },
    { sessionId: 'c', title: 'Approve', createdBySessionId: 'a', status: 'waiting_approval' }
  ]
  act(() =>
    root.render(
      <SessionPicker
        bot
        chats={chats}
        workers={workers}
        render={(row) => <span key={row.sessionId}>{row.title}</span>}
      />
    )
  )
  expect(document.querySelector('.hb-worker-children')).toBeNull()
  expect(document.body.textContent).toContain('Parent')
  expect(document.body.textContent).toContain('Inbound 1-hop Chat')
  expect(document.body.textContent).not.toContain('Build')
  expect(document.body.textContent).not.toContain('Approve')
  expect(document.querySelector('v-input[type="search"]')).toBeNull()
  expect(document.querySelector('.hb-segmented')).toBeNull()
})

it('prioritizes active-scope items and active page matches in global WorkspaceSearch', async () => {
  const { WorkspaceSearch } = await import('../../../../frontend/app-shell/internal/WorkspaceSearch.js')
  const items = [
    { label: 'Alpha other scope', context: 'Other Project', open: vi.fn() },
    { label: 'Alpha current scope', context: 'Active Project', priority: true, open: vi.fn() }
  ]
  const fakePage = {
    id: 'task-page',
    page: {
      search: ({ query }: { query: string }) => (
        <button type="button" data-value="task" data-page-hit="true">{`Task hit: ${query}`}</button>
      )
    }
  } as any

  act(() =>
    root.render(
      <WorkspaceSearch
        items={items}
        pages={[fakePage]}
        hosts={[]}
        prioritizePages
        close={vi.fn()}
        show={vi.fn()}
      />
    )
  )
  const input = document.querySelector<HTMLInputElement>('v-input[type="search"]')!
  act(() => {
    input.shadowRoot!.querySelector('input')!.value = 'alpha'
    input.shadowRoot!.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const buttons = [...document.querySelectorAll('.hb-search-results [data-value]')].map((b) => b.textContent)
  expect(buttons[0]).toContain('Task hit: alpha')
  expect(buttons[1]).toContain('Alpha current scope')
  expect(buttons[2]).toContain('Alpha other scope')
})

it('persists multi-host navigation filter in session storage without writing cross-session project launch overrides', () => {
  saveNavigation('harbor.test', { page: 'workbench', scope: 'project:a', hostFilter: 'mini' })
  expect(readNavigation('harbor.test')).toMatchObject({ page: 'workbench', scope: 'project:a', hostFilter: 'mini' })
  saveNavigation('harbor.test', { page: 'workbench', scope: 'project:a', hostFilter: 'all' })
  expect(readNavigation('harbor.test').hostFilter).toBeUndefined()
  sessionStorage.clear()
})

it('resolves instant structured project launch strictly from global defaults and falls back when global kind is PTY-only', () => {
  const catalog = [
    {
      kind: 'tui-only',
      displayName: 'TUI Only',
      description: '',
      defaultCommand: 'tui',
      resolvedBinaryPath: '/usr/local/bin/tui',
      installed: true,
      supportsStructured: false,
      supportsPty: true,
      source: 'plugin' as const
    },
    {
      kind: 'claude',
      displayName: 'Claude Code',
      description: '',
      defaultCommand: 'claude',
      resolvedBinaryPath: '/usr/local/bin/claude',
      installed: true,
      supportsStructured: true,
      supportsPty: true,
      supportsExternalDiscovery: true,
      source: 'builtin' as const
    },
    {
      kind: 'codex',
      displayName: 'Codex',
      description: '',
      defaultCommand: 'codex',
      resolvedBinaryPath: '/usr/local/bin/codex',
      installed: true,
      supportsStructured: true,
      supportsPty: true,
      supportsExternalDiscovery: true,
      source: 'builtin' as const
    }
  ]
  expect(
    resolveInstantProjectLaunch(catalog, {
      agent: 'claude',
      model: 'opus',
      effort: 'high',
      safetyMode: 'accept-edits'
    })
  ).toEqual({
    agentKind: 'claude',
    model: 'opus',
    effort: 'high',
    safetyMode: 'accept-edits'
  })
  expect(resolveInstantProjectLaunch(catalog, { agent: 'tui-only', safetyMode: 'auto' })).toEqual({
    agentKind: 'codex',
    safetyMode: 'auto'
  })
})

it('scans external CLI sessions only on explicit modal open and hides technical mode selectors', () => {
  const loadSpy = vi.fn(async () => {})
  const prevLoad = useAgentsStore.getState().loadExternalSessions
  useAgentsStore.setState({
    loadExternalSessions: loadSpy,
    externalWorkspaceId: 'ws-a',
    externalSessions: [
      { agentKind: 'claude', externalSessionId: 'ext-1', title: 'Fix auth token', cwd: '/repo/ws-a', updatedAtMs: 1000 }
    ]
  })
  const ws = {
    workspaceId: 'ws-a',
    path: '/repo/ws-a',
    repoPath: '/repo/ws-a',
    name: 'Alpha',
    branch: 'main',
    isMainWorktree: true,
    createdAtMs: 1
  }
  const catalog = [
    {
      kind: 'claude',
      displayName: 'Claude Code',
      description: '',
      defaultCommand: 'claude',
      resolvedBinaryPath: '/usr/local/bin/claude',
      installed: true,
      supportsStructured: true,
      supportsPty: true,
      supportsExternalDiscovery: true,
      source: 'builtin' as const
    },
    {
      kind: 'codex',
      displayName: 'Codex',
      description: '',
      defaultCommand: 'codex',
      resolvedBinaryPath: '/usr/local/bin/codex',
      installed: true,
      supportsStructured: true,
      supportsPty: true,
      supportsExternalDiscovery: true,
      source: 'builtin' as const
    }
  ]
  try {
    act(() =>
      root.render(
        <>
          <AgentLauncher
            remoteCatalog={catalog}
            workspace={ws}
            open={false}
            connected
            nowMs={2000}
            supports={() => true}
            onClose={() => {}}
            onCreated={() => {}}
          />
        </>
      )
    )
    expect(loadSpy).not.toHaveBeenCalled()

    act(() =>
      root.render(
        <>
          <AgentLauncher
            remoteCatalog={catalog}
            workspace={ws}
            open
            connected
            nowMs={2000}
            supports={() => true}
            onClose={() => {}}
            onCreated={() => {}}
          />
        </>
      )
    )
    expect(loadSpy).toHaveBeenCalledTimes(1)
    expect(loadSpy).toHaveBeenCalledWith('ws-a', undefined)
    expect(document.body.textContent).toContain('Fix auth token')
    expect(document.body.textContent).not.toContain('Classic terminal')
  } finally {
    useAgentsStore.setState({ loadExternalSessions: prevLoad, externalWorkspaceId: null, externalSessions: [] })
  }
})

it('toggles the project list independently of the add action', () => {
  const onAdd = vi.fn()
  act(() => root.render(
    <>
      <ProjectTree
        workspaces={[]} sessions={[]} selectedId={null} sortRows={rows => rows}
        pinItem={vi.fn()} canCreateAgent={false} canCreateTerminal={false}
        onTerminal={vi.fn()} onAgent={vi.fn()} onAdd={onAdd} onSelect={vi.fn()} onRemove={vi.fn()}
      />
    </>
  ))
  const toggle = document.querySelector<HTMLButtonElement>('.hb-projects :is(button, v-button)[aria-expanded]')!
  const list = document.querySelector<HTMLElement>('.hb-projects .hb-sidebar__list')!
  expect(list.hidden).toBe(false)
  act(() => toggle.click())
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(list.hidden).toBe(true)
  expect(onAdd).not.toHaveBeenCalled()
  act(() => document.querySelector<HTMLButtonElement>('.hb-projects .hb-btn')!.click())
  expect(onAdd).toHaveBeenCalledOnce()
  act(() => toggle.click())
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(list.hidden).toBe(false)
})

it('renders group actions on Older and Archived in Bot scope (with zero completed-delegations group) and on Completed Delegations in Project scope without expanding folds', () => {
  const run = vi.fn()
  const completed = Array.from({ length: 12 }, (_, i) => ({
    sessionId: 'done-' + i, title: 'Done', status: 'exited', createdBySessionId: 'parent'
  }))
  const orphanDelegation: {
    sessionId: string
    title: string
    status?: string
    createdByBotId?: string
    createdBySessionId?: string
    updatedAtMs?: number
  } = {
    sessionId: 'orphan-done', title: 'Orphan Done', status: 'exited', createdByBotId: 'bot-1'
  }
  act(() => root.render(
    <SessionPicker
      bot
      chats={[{ sessionId: 'parent', title: 'Parent' }, { sessionId: 'older', title: 'Old', updatedAtMs: 1 }]}
      workers={[...completed, orphanDelegation, { sessionId: 'waiting', title: 'Pending', status: 'waiting_approval', createdBySessionId: 'parent' }]}
      archived={[{ sessionId: 'archived', title: 'Archived' }]}
      render={row => <span>{row.title}</span>}
      groupAction={(rows, action) => (
        <button data-group={rows[0]?.sessionId} onClick={() => run(action, rows.map(row => row.sessionId))}>
          {action}
        </button>
      )}
    />
  ))
  expect(document.querySelector('.hb-worker-completed-header')).toBeNull()
  const botGroups = document.querySelectorAll<HTMLButtonElement>(':is(button, v-button)[data-group]')
  expect(botGroups.length).toBe(2)
  act(() => botGroups.forEach(button => button.click()))
  expect(run).toHaveBeenCalledTimes(2)
  expect(run).toHaveBeenCalledWith('archive', ['older'])
  expect(run).toHaveBeenCalledWith('delete', ['archived'])
  expect(document.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)[aria-expanded="true"]')).toBeNull()

  // Project scope still renders standalone Completed Delegations group action
  run.mockClear()
  act(() => root.render(
    <SessionPicker
      chats={[{ sessionId: 'proj-chat', title: 'Project Chat' }]}
      workers={[orphanDelegation]}
      archived={[]}
      render={row => <span>{row.title}</span>}
      groupAction={(rows, action) => (
        <button data-group={rows[0]?.sessionId} onClick={() => run(action, rows.map(row => row.sessionId))}>
          {action}
        </button>
      )}
    />
  ))
  const projGroups = document.querySelectorAll<HTMLButtonElement>(':is(button, v-button)[data-group]')
  expect(projGroups.length).toBe(1)
  act(() => projGroups[0]!.click())
  expect(run).toHaveBeenCalledWith('archive', ['orphan-done'])
})

it('archives eligible standalone completed delegations immediately in project view with eligible count label', async () => {
  const { SessionGroupAction } = await import('../../../../frontend/app-shell/internal/SessionGroupAction.js')
  const run = vi.fn()
  const workers = [
    { sessionId: 'done-1', title: 'Done 1', status: 'exited', createdByBotId: 'bot-1', management: 'active' as const, capabilities: ['archive' as const] },
    { sessionId: 'done-2', title: 'Done 2', status: 'dormant', createdByBotId: 'bot-1', management: 'active' as const, capabilities: ['archive' as const] },
    { sessionId: 'done-offline', title: 'Offline', status: 'exited', createdByBotId: 'bot-1', management: 'active' as const, capabilities: ['archive' as const] },
    { sessionId: 'done-blocked', title: 'Blocked', status: 'exited', createdByBotId: 'bot-1', management: 'active' as const, capabilities: [] }
  ]
  act(() => root.render(
    <>
      <SessionPicker
        chats={[]}
        workers={workers}
        render={row => <span>{row.title}</span>}
        groupAction={(rows, action) => (
          <SessionGroupAction
            rows={rows}
            action={action}
            name="Project Alpha"
            busy={false}
            canMutate={id => id !== 'done-offline'}
            run={run}
          />
        )}
      />
    </>
  ))
  const actionBtn = document.querySelector<HTMLButtonElement>('.hb-session-group-action')!
  expect(actionBtn).not.toBeNull()
  expect(actionBtn.textContent).toBe('')
  expect(actionBtn.getAttribute('aria-label')).toMatch(/Archive all \(2\)|一键归档（2）/)
  act(() => actionBtn.click())
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(run).toHaveBeenCalledExactlyOnceWith(['done-1', 'done-2'], 'archive')
  expect(document.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)[aria-expanded="true"]')).toBeNull()
})

it('renders icon-only bulk action button, requires confirmation on delete, and never expands a pending deletion to newly archived sessions', async () => {
  const { SessionGroupAction } = await import('../../../../frontend/app-shell/internal/SessionGroupAction.js')
  const run = vi.fn()
  const render = (ids: string[]) => act(() => root.render(
    <SessionGroupAction
      rows={ids.map(sessionId => ({ sessionId, management: 'archived', capabilities: sessionId === 'locked' ? [] : ['delete'] }))}
      name="Example" action="delete" busy={false} canMutate={id => id !== 'offline'} run={run}
    />
  ))
  render(['first', 'offline', 'locked'])
  const triggerBtn = document.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')!
  expect(triggerBtn.textContent).toBe('')
  expect(triggerBtn.getAttribute('aria-label')).toMatch(/Delete all \(1\)|一键删除（1）/)
  expect(triggerBtn.querySelector('svg')).not.toBeNull()
  act(() => triggerBtn.click())
  expect(run).not.toHaveBeenCalled()
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Example')
  render(['first', 'second'])
  act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] .hb-btn--danger')!.click())
  expect(run).toHaveBeenCalledExactlyOnceWith(['first'], 'delete')
})

it('omits duplicate list-collapse toggle from desktop WorkspaceSidebar header while keeping close button in mobile overlay drawer', async () => {
  const { WorkspaceSidebar } = await import('../../../../frontend/app-shell/internal/WorkspaceSidebar.js')
  const toggle = vi.fn()
  act(() =>
    root.render(
      <WorkspaceSidebar open toggle={toggle} name="任务中心">
        <div>list</div>
      </WorkspaceSidebar>
    )
  )
  expect(document.querySelector('.hb-workspace-sidebar__header :is(button, v-button)')).toBeNull()

  act(() =>
    root.render(
      <WorkspaceSidebar open overlay toggle={toggle} name="任务中心">
        <div>list</div>
      </WorkspaceSidebar>
    )
  )
  const closeBtn = document.querySelector<HTMLButtonElement>('.hb-workspace-sidebar__header :is(button, v-button)')!
  expect(closeBtn).not.toBeNull()
  act(() => closeBtn.click())
  expect(toggle).toHaveBeenCalledTimes(1)
})

it('keeps the closed scrim out of tab order and restores only its own opener', () => {
  const toggle = vi.fn()
  const show = (open: boolean) => act(() => root.render(
    <>
      <v-button id="opener">Browse</v-button>
      <WorkspaceSidebar open={open} overlay name="Projects" toggle={toggle}>List</WorkspaceSidebar>
      <v-button id="target">Destination</v-button>
    </>
  ))
  show(false)
  const opener = document.getElementById('opener')!
  const target = document.getElementById('target')!
  const scrim = document.querySelector<HTMLElement>('v-button.hb-session-scrim')!
  expect(scrim.tabIndex).toBe(-1)
  opener.focus()
  show(true)
  expect(scrim.tabIndex).toBe(0)
  scrim.focus()
  act(() => scrim.click())
  expect(toggle).toHaveBeenCalledOnce()
  show(false)
  expect(scrim.tabIndex).toBe(-1)
  expect(document.activeElement).toBe(opener)
  show(true)
  target.focus()
  show(false)
  expect(document.activeElement).toBe(target)
})
