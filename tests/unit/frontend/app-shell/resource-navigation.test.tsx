// @vitest-environment happy-dom
import { connectionService, useConnectionRuntime } from '../../../../frontend/state-connection/index.js'
import type { ExplorerProps } from '../../../../frontend/plugin-api/index.js'
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { act, useContext } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { hostKey, ok, type SessionRecord } from '@harbor/contracts'
import { AppShell, SessionPresentation, type ShellPlugin } from '../../../../frontend/app-shell/index.js'
import { botPlugin } from '../../../../frontend/feature-bot/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { useBotsStore } from '../../../../frontend/state-bots/index.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'
import { useWorkspacesStore } from '../../../../frontend/state-workspaces/index.js'

import { LOCAL_WS, LOCAL_BOT, LOCAL_SESSION, BOOT_1, setupShellFixture } from './shell-fixture.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useAgentsStore.getState().reset()
  useBotsStore.getState().reset()
  useTerminalsStore.getState().reset()
  useWorkspacesStore.getState().reset()
  document.body.replaceChildren()
  localStorage.clear()
  sessionStorage.clear()
})

function mockConnectedMac(id: string) {
  vi.spyOn(connectionService, 'nodeStatus').mockResolvedValue(ok({
    enabled: true, nodeId: 'local', name: 'Mini', pairingVersion: 3, discovery: false,
    port: 4310, hosts: [], nearby: [],
    peers: [{ nodeId: id, name: 'Mac', online: true, paused: false, supportsControl: true, workbench: true }]
  }))
}

it('keeps the unified task-and-session sidebar with native panels, preserves drafts across switches and back navigation, and retires page history on disable', async () => {
  const remote = hostKey('a'.repeat(64), LOCAL_SESSION.sessionId)
  const { emitSnapshot } = setupShellFixture()
  mockConnectedMac('a'.repeat(64))
  const sessions: SessionRecord[] = [LOCAL_SESSION, {
    ...LOCAL_SESSION, sessionId: remote, runtimeKind: 'pty', sessionKind: 'terminal'
  }]
  const panelPlugin: ShellPlugin = {
    id: 'test.panels', label: 'nav.workspaceViews',
    panels: (['structured', 'pty'] as const).map(kind => ({
      id: kind, kind, commandId: kind + '.open', menu: { id: kind + '.menu', label: 'nav.workspaceViews' },
      async load() {
        return ({ resource }) => <input data-session={resource.sessionId} />
      }
    }))
  }
  const base = {
    id: 'root', title: 'Root', planned: '2020-01-01', status: 'todo', description: '', priority: 2,
    tags: [], depends: [], acceptance: 'Plain text', version: 1, history: [], created: 1,
    sessionIds: [LOCAL_SESSION.sessionId]
  }
  const calls = vi.spyOn(sharedProtocolClient, 'callHost').mockImplementation(async (_, method) =>
    ok(method === 'task.list' ? [base, {
      ...base, id: 'child', parent: 'root', title: 'Child', sessionIds: [remote]
    }] : []))
  const send = vi.spyOn(sharedProtocolClient, 'sendAgentTurn')
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const find = (selector: string) => container.querySelector<HTMLElement>(selector)!
  const click = async (selector: string) => act(async () => find(selector).click())
  const current = () => find('.hb-dock-panel:not([inert]) input') as HTMLInputElement
  const pop = async (hash: string) => act(async () => {
    window.history.replaceState({}, '', hash)
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  try {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
    await act(async () => root.render(<AppShell plugins={[taskPlugin, panelPlugin]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useTerminalsStore.setState({ sessions }))
    await click('.task-entry')
    const initialHash = location.hash
    expect(initialHash).toBe('#/plugin/harbor.tasks')

    // Left sidebar shows unified task-and-session tree (no category dropdown, no per-task fold) with Root & Child sessions directly visible
    expect(container.querySelector('.task-list-switcher')).toBeNull()
    expect(find('[data-group="todo"]')).toBeTruthy()
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Root')
    expect(container.querySelectorAll('.task-tree__session')).toHaveLength(2)

    // Click Root's session directly in the left tree -> opens native structured panel while keeping the left tree
    await click('.task-tree__session')
    const chatHash = location.hash
    expect(chatHash).not.toBe(initialHash)
    expect(current().dataset.session).toBe(LOCAL_SESSION.sessionId)
    current().value = 'chat draft'
    expect(find('.task-tree__session[aria-current="page"]')).toBeTruthy()

    // Click task pill in native session topbar -> switches right pane back to Root detail
    await click('.hb-session-canvas .task-path__back')
    const rootHash = location.hash
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Root')

    // A descendant session needs input while parent's own session remains idle
    act(() => useTerminalsStore.setState({ sessions: [LOCAL_SESSION, {
      ...sessions[1]!, status: 'waiting_input'
    }] }))
    expect(find('.task-attention__item').textContent).toContain('Child')
    await click('.task-attention__item')
    const terminalHash = location.hash
    expect(current().dataset.session).toBe(remote)
    expect(find('.task-tree__children .task-tree__session[aria-current="page"]')).toBeTruthy()
    current().value = 'terminal draft'

    // Select Child task in left tree and type an unsaved note draft
    await click('.task-tree [data-task-id=":child"]')
    const childHash = location.hash
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Child')
    const textarea = find('.task-editor .task-inline-card__notes') as HTMLTextAreaElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'unsaved')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Switch back to Root's chat session in the left tree -> chat draft preserved!
    await click('.task-tree__session')
    expect(current().value).toBe('chat draft')

    // Browser Back/Forward restores Child unsaved note draft and Terminal draft cleanly
    await pop(childHash)
    expect((find('.task-editor .task-inline-card__notes') as HTMLTextAreaElement).value).toBe('unsaved')
    await pop(terminalHash)
    expect(current().value).toBe('terminal draft')
    await pop(rootHash)
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Root')
    await pop(terminalHash)

    // Disconnecting makes zero task write calls and preserves terminal draft; disabling taskPlugin cleans up task UI
    await act(async () => emitSnapshot({ state: 'disconnected', error: null, wsUrl: '', serverInfo: null }))
    expect(current().value).toBe('terminal draft')
    expect(calls.mock.calls.filter(([, method]) => method.startsWith('task.') && method !== 'task.list')).toEqual([])
    expect(send).not.toHaveBeenCalled()
    await act(async () => root.render(<AppShell plugins={[panelPlugin]} />))
    expect(find('.task-tree')).toBeNull()
    expect(find('.task-entry')).toBeNull()
    expect(find('.hb-rail-scroll v-button')?.getAttribute('aria-label')).toBe('Projects')
    expect(current().value).toBe('terminal draft')
  } finally {
    act(() => root.unmount())
  }
})

it('navigates between a task-embedded main session and its child Workers in-place without leaving TaskCenter', async () => {
  const { emitSnapshot } = setupShellFixture()
  const mainSession: SessionRecord = {
    sessionId: 'sess-bot-main',
    workspaceId: '__harbor_bots__',
    botId: LOCAL_BOT.botId,
    cwd: LOCAL_BOT.homePath,
    title: 'Main Bot Chat',
    agentMode: 'structured',
    agentKind: 'codex',
    runtimeKind: 'structured',
    status: 'idle',
    cols: 80,
    rows: 24,
    createdAtMs: 10,
    updatedAtMs: 10
  }
  const childWorker: SessionRecord = {
    sessionId: 'sess-worker-1',
    workspaceId: LOCAL_WS.workspaceId,
    createdByBotId: LOCAL_BOT.botId,
    createdBySessionId: mainSession.sessionId,
    cwd: LOCAL_WS.path,
    title: 'Frontend Audit Worker',
    agentMode: 'structured',
    agentKind: 'codex',
    runtimeKind: 'structured',
    status: 'running',
    cols: 80,
    rows: 24,
    createdAtMs: 20,
    updatedAtMs: 20
  }

  const panelPlugin: ShellPlugin = {
    id: 'test.panels',
    label: 'nav.workspaceViews',
    panels: [
      {
        id: 'structured',
        kind: 'structured',
        commandId: 'structured.open',
        menu: { id: 'structured.menu', label: 'nav.workspaceViews' },
        async load() {
          return function MockStructuredPane({ resource }) {
            const getPres = useContext(SessionPresentation)
            const pres = resource.sessionId ? getPres(resource.sessionId) : {}
            const openInlineWorker = pres.workerAction?.(childWorker.sessionId)
            return (
              <div data-pane-session={resource.sessionId}>
                <input data-session={resource.sessionId} />
                {openInlineWorker && (
                  <button
                    type="button"
                    data-inline-worker={childWorker.sessionId}
                    onClick={openInlineWorker}
                  >
                    Open inline worker
                  </button>
                )}
                {pres.composerPerch}
              </div>
            )
          }
        }
      }
    ]
  }

  const taskRow = {
    id: 'task-bot',
    title: 'Ship UI Alignment',
    planned: '2026-12-24',
    status: 'in_progress',
    description: '',
    priority: 1,
    tags: [],
    depends: [],
    acceptance: '',
    version: 1,
    history: [{ time: 1, action: 'create', author: 'user', note: '' }],
    created: 1,
    archived: false,
    assigneeBotId: LOCAL_BOT.botId,
    sessionIds: [mainSession.sessionId]
  }

  vi.spyOn(sharedProtocolClient, 'callHost').mockImplementation(async (_host, method) => {
    if (method === 'task.list') return ok([taskRow])
    if (method === 'bot.list') return ok([LOCAL_BOT])
    if (method === 'workspace.list') return ok([LOCAL_WS])
    return ok([])
  })

  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const find = (selector: string) => container.querySelector<HTMLElement>(selector)!
  const click = async (selector: string) => act(async () => find(selector).click())
  const focusedSessionId = () =>
    (find('.hb-dock-panel:not([inert]) input') as HTMLInputElement).dataset.session

  try {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
    await act(async () => root.render(<AppShell plugins={[botPlugin, taskPlugin, panelPlugin]} />))
    await act(async () =>
      emitSnapshot({
        state: 'connected',
        wsUrl: 'ws://127.0.0.1:4311/ws',
        error: null,
        serverInfo: { authenticated: true, bootId: BOOT_1 }
      })
    )
    act(() => {
      useWorkspacesStore.setState({ workspaces: [LOCAL_WS], activeWorkspaceId: LOCAL_WS.workspaceId })
      useBotsStore.setState({ bots: [LOCAL_BOT], activeBotId: null })
      useTerminalsStore.setState({ sessions: [mainSession, childWorker] })
    })

    const entries = [...container.querySelectorAll('.hb-rail-scroll :is(button, v-button)')]
    expect(entries[0]).toBe(find('.task-entry'))
    expect(entries.slice(1).map(button => button.getAttribute('aria-label'))).toEqual(['Bots', 'Projects'])
    expect(entries[2]?.getAttribute('aria-current')).toBe('true')
    // 1. Enter TaskCenter and open the linked main Bot session
    await click('.task-entry')
    expect(location.hash).toBe('#/plugin/harbor.tasks')
    await click('.task-tree__session')
    expect(focusedSessionId()).toBe(mainSession.sessionId)
    expect(location.hash.startsWith('#/plugin/harbor.tasks/')).toBe(true)
    expect(find('.task-entry[aria-current="page"]')).toBeTruthy()
    expect(find('.task-tree')).toBeTruthy()
    expect(find('.task-tree__session[aria-current="page"]')).toBeTruthy()

    // 2. Open WorkerMascotPerch in bottom-right of main session and click child Worker
    await click('.hb-dock-panel:not([inert]) .hb-worker-perch')
    const workerOption = [...document.querySelectorAll<HTMLButtonElement>('.hb-worker-popover__item')].find(
      (btn) => btn.textContent?.includes('Frontend Audit Worker')
    )!
    expect(workerOption).toBeTruthy()
    await act(async () => workerOption.click())

    // Stays inside TaskCenter (does NOT jump sidebar to Bots or Projects!), shows child Worker,
    // keeps parent linked session highlighted in TaskTree, and renders both task breadcrumb & `← 主会话` pill!
    expect(focusedSessionId()).toBe(childWorker.sessionId)
    expect(location.hash.startsWith('#/plugin/harbor.tasks/')).toBe(true)
    expect(find('.task-entry[aria-current="page"]')).toBeTruthy()
    expect(find('.task-tree')).toBeTruthy()
    expect(container.querySelector('.hb-bot-row.hb-sidebar__row--active')).toBeNull()
    expect(container.querySelector('.hb-project .hb-sidebar__row--active')).toBeNull()
    expect(find('.task-tree__session[aria-current="page"]')).toBeTruthy()
    expect(find('.hb-session-canvas .task-path__back').textContent).toContain('Ship UI Alignment')
    expect(find('.hb-session-canvas .hb-back-parent-pill')).toBeTruthy()

    // 3. Click topbar `← 主会话` -> returns in-place to main Bot session while remaining in TaskCenter!
    await click('.hb-session-canvas .hb-back-parent-pill')
    expect(focusedSessionId()).toBe(mainSession.sessionId)
    expect(location.hash.startsWith('#/plugin/harbor.tasks/')).toBe(true)
    expect(find('.task-entry[aria-current="page"]')).toBeTruthy()
    expect(find('.task-tree')).toBeTruthy()
    expect(container.querySelector('.hb-session-canvas .hb-back-parent-pill')).toBeNull()
    expect(find('.hb-session-canvas .task-path__back').textContent).toContain('Ship UI Alignment')

    // 4. Click inline chat worker notice (`workerAction`) -> also switches in-place to child Worker inside TaskCenter
    await click('.hb-dock-panel:not([inert]) [data-inline-worker="sess-worker-1"]')
    expect(focusedSessionId()).toBe(childWorker.sessionId)
    expect(location.hash.startsWith('#/plugin/harbor.tasks/')).toBe(true)
    expect(find('.task-entry[aria-current="page"]')).toBeTruthy()
    expect(find('.hb-session-canvas .hb-back-parent-pill')).toBeTruthy()

    // 5. Return via `← 主会话`, then click task breadcrumb `.task-path__back` -> cleanly returns to Task Detail!
    await click('.hb-session-canvas .hb-back-parent-pill')
    expect(focusedSessionId()).toBe(mainSession.sessionId)
    await click('.hb-session-canvas .task-path__back')
    expect(find('.hb-page-frame').hidden).toBe(false)
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Ship UI Alignment')
    expect(find('.task-tree [data-task-id=":task-bot"][aria-current="page"]')).toBeTruthy()
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

it('installs a data-only feature, customized rows and a full explorer using one shared object view and page history', async () => {
  const { emitSnapshot } = setupShellFixture()
  const run = vi.fn()
  const collection = {
    kind: 'collection' as const, root: 'folder', children: ['note'], icon: 'Notes', order: 40,
    useCollection: () => ({
      items: [
        { kind: 'folder', id: 'parent', host: '', title: 'Notebook' },
        { kind: 'note', id: 'one', host: 'remote', title: 'First note', parent: { id: 'parent', host: '' } }
      ],
      empty: 'Choose a note', commands: [{ id: 'add', label: 'Add note', run }]
    })
  }
  const plain: ShellPlugin = {
    id: 'notes', label: 'nav.workspaceViews', panels: [], feature: collection,
    objectViews: [{ kind: 'note', View: ({ item }) => <article>{item.host}/{item.title}</article> }]
  }
  const custom: ShellPlugin = {
    id: 'favorites', label: 'nav.workspaceViews', panels: [],
    feature: { ...collection, icon: 'Stars',
      Toolbar: () => <button>Sort notes</button>,
      Row: ({ item, open }) => <button onClick={open}>Star {item.title}</button> }
  }
  const full: ShellPlugin = {
    id: 'recent', label: 'nav.workspaceViews', panels: [],
    feature: { ...collection, order: 15, icon: 'Recent',
      Explorer: ({ items, open }: ExplorerProps) => <button onClick={() => open(items[1]!)}>Last note</button> }
  }
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  async function click(label: string) {
    const target = [...el.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')].find(button => button.textContent === label)
    expect(target, label).toBeDefined()
    await act(async () => target!.click())
  }
  try {
    await act(async () => root.render(<AppShell plugins={[plain, custom, full]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    expect([...el.querySelectorAll('.hb-rail-scroll :is(button, v-button)')].map(b => b.textContent || b.getAttribute('aria-label')))
      .toEqual(['Recent', 'Projects', 'Notes', 'Stars'])
    await click('Notes')
    await click('Add note')
    expect(run).toHaveBeenCalledOnce()
    await click('First note')
    const noteHash = location.hash
    expect(noteHash).toContain('#/plugin/notes')
    expect(noteHash).not.toContain('remote')
    expect(el.querySelector('article')?.textContent).toBe('remote/First note')
    await click('Stars')
    expect(el.querySelector('.hb-workspace-sidebar__header')?.textContent).toContain('Sort notes')
    await click('Star First note')
    expect(el.querySelector('.hb-feature-view:not([hidden]) article')?.textContent).toBe('remote/First note')
    await click('Recent')
    await click('Last note')
    expect(el.querySelector('.hb-feature-view:not([hidden]) article')?.textContent).toBe('remote/First note')
    await act(async () => {
      window.history.replaceState({}, '', noteHash)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(el.querySelector('.hb-explorer-list [aria-current]')?.textContent).toContain('First note')
  } finally {
    act(() => root.unmount())
  }
})

const chatPanel: ShellPlugin = {
  id: 'chat-fixture', label: 'nav.agentChat',
  panels: [{
    id: 'chat.view', kind: 'structured', commandId: 'chat.open',
    menu: { id: 'chat.menu', label: 'nav.agentChat' },
    async load() { return ({ resource }) => <input data-session={resource.sessionId} /> }
  }]
}

it.each([390, 960, 961, 1440])('leaves browser shortcuts and current work untouched at %ipx', async width => {
  const { emitSnapshot } = setupShellFixture()
  vi.stubGlobal('innerWidth', width)
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const drawer = () => el.querySelector('#hb-workspace-sidebar')?.getAttribute('data-state')
  const click = (selector: string) => act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())
  const narrow = width <= 960
  try {
    await act(async () => root.render(<AppShell plugins={[botPlugin, chatPanel]} />))
    expect(el.querySelector('.hb-scope-rail')).toBeNull()
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useTerminalsStore.setState({ sessions: [
      { ...LOCAL_SESSION, updatedAtMs: Date.now() },
      { ...LOCAL_SESSION, sessionId: 'older', title: 'Older chat' }
    ] }))
    const hash = location.hash
    const push = vi.spyOn(window.history, 'pushState')
    expect(el.querySelector('.hb-rail-search')).toBeNull()
    if (narrow) await click('.hb-mobile-nav-trigger')
    push.mockClear()
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const event = new KeyboardEvent('keydown', { key: 'k', cancelable: true, ...modifier })
      await act(async () => { window.dispatchEvent(event) })
      expect(event.defaultPrevented).toBe(false)
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(drawer()).toBe('open')
      expect(location.hash).toBe(hash)
      expect(push).not.toHaveBeenCalled()
    }
  } finally {
    act(() => root.unmount())
  }
})

it('browses other resources without selecting, replacing the session or losing its draft', async () => {
  const { emitSnapshot } = setupShellFixture()
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const click = (selector: string) => act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())
  try {
    await act(async () => root.render(<AppShell plugins={[botPlugin, chatPanel]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useTerminalsStore.setState({ sessions: [
      { ...LOCAL_SESSION, updatedAtMs: Date.now() }, { ...LOCAL_SESSION, updatedAtMs: Date.now(), sessionId: 'other', botId: LOCAL_BOT.botId, title: 'Other' }
    ] }))
    const left = el.querySelector('#hb-workspace-sidebar')
    await click('.hb-resource__head [aria-expanded="false"]')
    await click('.hb-session-picker .hb-sidebar__item')
    const input = el.querySelector<HTMLInputElement>('input[data-session]')!
    input.value = 'keep me'
    const hash = location.hash
    await click('.hb-resource__head > :is(button, v-button):first-child')
    await click('.hb-rail-scroll :is(button, v-button)[aria-label="Bots"]')
    expect(el.querySelector('#hb-workspace-sidebar')).toBe(left)
    await click('.hb-rail-scroll :is(button, v-button)[aria-label="Projects"]')
    await click('.hb-resource__head [aria-expanded="false"]')
    await click('.hb-session-picker .hb-sidebar__item')
    expect(location.hash).toBe(hash)
    expect(el.querySelector('.hb-session-picker')?.textContent).toContain('Chat 1')
    expect(el.querySelector('input[data-session]')).toBe(input)
    await click('.hb-rail-scroll :is(button, v-button)[aria-label="Bots"]')
    expect(el.querySelector('.hb-session-picker')).toBeNull()
    let finish!: (session: SessionRecord) => void
    const delayed = new Promise<SessionRecord>(resolve => { finish = resolve })
    const create = vi.spyOn(useBotsStore.getState(), 'createConversation').mockReturnValueOnce(delayed)
    expect(el.querySelector('.hb-resource__head > .hb-btn')).toBeNull()
    await act(async () => {
      el.querySelector<HTMLElement>('.hb-resource__head .hb-sidebar__details')!.click()
    })
    await act(async () => document.querySelector<HTMLElement>('[role="menuitem"]')!.click())
    expect(create).toHaveBeenCalledWith(LOCAL_BOT.botId, '')
    await click('.hb-resource__head :is(button, v-button)[aria-expanded]')
    expect(el.querySelector('.hb-session-picker')?.textContent).toContain('Other')
    expect(location.hash).toBe(hash)
    expect(el.querySelector('input[data-session]')).toBe(input)
    expect(input.value).toBe('keep me')
    expect(useBotsStore.getState().activeBotId).toBeNull()
    await click('.hb-session-picker .hb-sidebar__item')
    expect(useBotsStore.getState().activeBotId).toBe(LOCAL_BOT.botId)
    expect(location.hash).not.toBe(hash)
    const chosen = location.hash
    await act(async () => finish({ ...LOCAL_SESSION, botId: LOCAL_BOT.botId, sessionId: 'late' }))
    expect(useTerminalsStore.getState().sessions.some(row => row.sessionId === 'late')).toBe(true)
    expect(location.hash).toBe(chosen)
    expect(el.querySelector('.hb-dock-panel:not([inert]) input[data-session]')?.getAttribute('data-session')).toBe('other')
  } finally {
    act(() => root.unmount())
  }
})

it('hosts a third session resource with its own selection, membership and create command', async () => {
  const { emitSnapshot } = setupShellFixture()
  const select = vi.fn()
  const create = vi.fn()
  const plugin: ShellPlugin = {
    id: 'reviews', label: 'nav.workspaceViews', panels: [],
    feature: {
      kind: 'sessions', root: 'review', children: ['structured'], order: 1,
      label: 'nav.workspaceViews', icon: 'Reviews',
      activeResource: scope => scope ? 'today' : undefined,
      resourceId: row => row.title === 'Chat 1' ? 'today' : undefined,
      useActions: ctx => ({
        select, create: { label: 'sidebar.addProject', run: () => create(ctx.activeId) }
      }),
      Explorer: ({ ctx, select }) => ctx.branch.wrap('today', 'Today',
        <button data-review onClick={() => select('today')}>Today</button>)
    }
  }
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  try {
    await act(async () => root.render(<AppShell plugins={[plugin]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useTerminalsStore.setState({ sessions: [{ ...LOCAL_SESSION, updatedAtMs: Date.now() },
      { ...LOCAL_SESSION, updatedAtMs: Date.now(), sessionId: 'excluded', title: 'Unrelated' }] }))
    act(() => el.querySelector<HTMLElement>('.hb-resource__head [aria-expanded="false"]')!.click())
    const picker = el.querySelector('.hb-session-picker')
    expect(picker?.textContent).toContain('Chat 1')
    expect(picker?.textContent).not.toContain('Unrelated')
    act(() => el.querySelector<HTMLButtonElement>('[data-review]')!.click())
    act(() => el.querySelector<HTMLButtonElement>('.hb-workspace-sidebar__header :is(button, v-button)')!.click())
    expect(select).toHaveBeenCalledWith('today')
    expect(create).toHaveBeenCalledWith('today')
  } finally {
    act(() => root.unmount())
  }
})

it('keeps disclosure independent of resource selection and restores the prior layout after focus', async () => {
  const { emitSnapshot } = setupShellFixture()
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const click = (selector: string) => act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())
  const expanded = () => Array.from(el.querySelectorAll('.hb-resource__head > :is(button, v-button):first-child'),
    button => button.getAttribute('aria-expanded'))
  try {
    await act(async () => root.render(<AppShell plugins={[botPlugin]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useWorkspacesStore.setState({ workspaces: [LOCAL_WS,
      { ...LOCAL_WS, name: 'Mobile', workspaceId: 'mobile' },
      { ...LOCAL_WS, name: 'Knowledge', workspaceId: 'knowledge' }] }))
    const choose = (n: number) => click('.hb-resource:nth-child(' + n + ') .hb-resource__head .hb-sidebar__item')
    await choose(2)
    await choose(3)
    expect(expanded()).toEqual(['false', 'false', 'false'])
    await click('.hb-resource__head > :is(button, v-button):first-child')
    await choose(2)
    expect(expanded()).toEqual(['true', 'false', 'false'])
    await click('.hb-resource:nth-child(2) .hb-resource__head > :is(button, v-button):first-child')
    await choose(2)
    expect(expanded()).toEqual(['true', 'true', 'false'])
    expect(el.querySelectorAll('.hb-session-area__empty .hb-dock-bar__leading v-button')).toHaveLength(1)
    await click('.hb-session-area__empty .hb-dock-bar__leading [aria-pressed=false]')
    expect(el.querySelector('.hb-sidebar')?.getAttribute('aria-hidden')).toBe('true')
    await click('.hb-session-area__empty .hb-dock-bar__leading [aria-pressed=true]')
    expect(el.querySelector('.hb-sidebar')?.getAttribute('aria-hidden')).toBe('false')
    expect(el.querySelector('.hb-workspace-sidebar')?.getAttribute('data-state')).toBe('open')
  } finally {
    act(() => root.unmount())
  }
})

it('keeps Mac online in the task UI when its session query fails and restores the link on retry', async () => {
  const { emitSnapshot } = setupShellFixture()
  const id = 'a'.repeat(64)
  const sid = hostKey(id, 'session')
  const ws = { ...LOCAL_WS, workspaceId: hostKey(id, 'workspace'), name: 'Peer Demo' }
  const bot = { ...LOCAL_BOT, botId: hostKey(id, 'bot'), name: 'Mac Bot' }
  const session = { ...LOCAL_SESSION, sessionId: sid, workspaceId: ws.workspaceId }
  mockConnectedMac(id)
  let failed = true
  vi.spyOn(sharedProtocolClient, 'callHost').mockImplementation(async (host, method) => {
    if (method === 'task.list') return ok([{
      id: 'linked', title: 'Check Mac', planned: '2020-01-01', status: 'todo', description: '', priority: 2,
      tags: [], depends: [], acceptance: '', version: 1, history: [], created: 1, sessionIds: [sid],
      sessionRefs: { [sid]: { hostId: id, hostName: 'Mac', title: 'Session', scopeName: 'Peer Demo', kind: 'project' } }
    }])
    if (host !== id) return ok([])
    if (method === 'session.list' && failed) throw Error('timeout')
    return ok(method === 'workspace.list' ? [ws] : method === 'bot.list' ? [bot] : [session])
  })
  let runtime!: ReturnType<typeof useConnectionRuntime>
  function Probe() {
    runtime = useConnectionRuntime()
    return null
  }
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const click = (selector: string) => act(async () => el.querySelector<HTMLElement>(selector)!.click())
  try {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
    await act(async () => root.render(<><AppShell plugins={[taskPlugin, botPlugin]} /><Probe /></>))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    await click('.task-entry')
    expect(runtime.catalogItems[id]?.catalog?.bots).toEqual([bot])
    expect(runtime.catalogItems[id]?.catalog?.workspaces).toEqual([ws])
    expect(el.querySelector('.task-editor')?.textContent).toMatch(/会话未就绪|session not ready/i)
    await click('.task-tree__session')
    expect(el.textContent).toMatch(/会话目录同步失败|Failed to sync the session catalog/i)
    failed = false
    await act(async () => runtime.catalogItems[id]?.retry?.())
    expect(runtime.catalogItems[id]?.error).toBeFalsy()
    expect(useTerminalsStore.getState().sessions.some(s => s.sessionId === sid)).toBe(true)
    expect(el.querySelector('.task-editor')?.textContent).not.toMatch(/会话未就绪|session not ready/i)
  } finally {
    act(() => root.unmount())
  }
})
