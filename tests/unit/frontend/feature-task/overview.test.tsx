// @vitest-environment happy-dom
import { taskRecord } from './task-fixture.js'
import { localDay } from '../../../../frontend/feature-task/internal/task-planning.js'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'

it('groups open tasks into In Progress, Scheduled, and To Do with collapsible headers and bottom Completed fold with pagination', async () => {
  const now = Date.now()
  const today = localDay()
  const task = (id: number) => ({
    id: String(id),
    title: 'Task ' + id,
    priority: 2,
    description: '',
    status: 'done' as const,
    author: 'user',
    history: [{ time: now, author: 'user', action: 'create', note: '' }],
    archived: false,
    acceptance: '',
    created: now - id * 60000,
    depends: [],
    parent: null,
    planned: null,
    due: null,
    source: '',
    tags: [],
    version: 1
  })
  const rows = [
    { ...task(1), status: 'todo' as const, schedule: { minutes: 20, at: now + 60000 } },
    { ...task(2), status: 'in_progress' as const, planned: today, due: now - 1000 },
    { ...task(99), status: 'todo' as const, planned: null },
    ...Array.from({ length: 25 }, (_, i) => ({
      ...task(i + 3),
      ...(i === 0 && { status: 'in_progress' as const }),
      ...(i === 2 && {
        history: Array.from({ length: 7 }, (__, h) => ({
          time: now + h,
          author: 'user',
          action: h === 0 ? 'create' : 'comment',
          note: h === 1 ? 'Old note' : `Note ${h}`
        }))
      })
    }))
  ]
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(connectedSnap)
    return () => {}
  })
  vi.spyOn(client, 'callHost').mockImplementation(async (_, method) => ({
    ok: true,
    value: method === 'task.list' ? structuredClone(rows) : []
  }))
  await act(async () => root.render(<TaskCenter active />))
  const click = async (selector: string) =>
    act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())

  // Three top collapsible sections: In Progress (2), Scheduled (1), To Do (1) — no legacy Recurring fold!
  expect(el.querySelector('.task-list-switcher, .task-bot-digest')).toBeNull()
  expect(el.querySelector('[data-group="in_progress"] .task-tree__group-toggle small')?.textContent).toBe('2')
  expect(el.querySelector('[data-group="upcoming"] .task-tree__group-toggle small')?.textContent).toBe('1')
  expect(el.querySelector('[data-group="todo"] .task-tree__group-toggle small')?.textContent).toBe('1')
  expect(el.querySelector('[data-fold="recurring"]')).toBeNull()
  // Urgent overdue task shows urgent flag icon
  expect(el.querySelector('[data-group="in_progress"] .task-icon--urgent')).not.toBeNull()

  // The toggle keeps its accessible relationship while the list is unmounted.
  const upcomingToggle = el.querySelector('[data-group="upcoming"] .task-tree__group-toggle')!
  const panel = el.querySelector('[data-group="upcoming"] .hb-disclosure__panel')!
  expect(upcomingToggle.getAttribute('aria-controls')).toBe(panel.id)
  await click('[data-group="upcoming"] .task-tree__group-toggle')
  expect(upcomingToggle.getAttribute('aria-expanded')).toBe('false')
  expect(panel.hasAttribute('inert')).toBe(true)
  expect(el.querySelectorAll('[data-group="upcoming"] .task-tree__node')).toHaveLength(0)
  await click('[data-group="upcoming"] .task-tree__group-toggle')
  expect(upcomingToggle.getAttribute('aria-expanded')).toBe('true')
  expect(panel.hasAttribute('inert')).toBe(false)
  expect(el.querySelectorAll('[data-group="upcoming"] .task-tree__node')).toHaveLength(1)

  // Bottom fixed entry bar replaces legacy inline folds; opens full-width All tasks view
  expect(el.querySelector('.task-tree__folds')).toBeNull()
  expect(el.querySelector('.task-tree [data-archive-entry]')).toBeNull()
  expect(el.querySelector('.hb-sidebar-footer [data-archive-entry="true"]')?.textContent).toMatch(/^(全部任务|All tasks)$/)
  expect(el.querySelector('[data-archive-quick="true"]')).toBeNull()

  await click('[data-archive-entry="true"]')
  expect(el.querySelector('[data-archive-view="true"]')).not.toBeNull()
  expect(el.querySelector('[data-segment="unarchived"] small')?.textContent).toBe('24')
  expect(el.querySelectorAll('.task-archive__row')).toHaveLength(28)

  expect(el.querySelector('[data-archive-row=":2"] v-checkbox')?.hasAttribute('disabled')).toBe(true)
  expect(el.querySelector('[data-archive-row=":2"] .task-archive__action-btn')).toBeNull()
  await click('[data-segment="in_progress"]')
  expect(el.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-segment')).toBe('in_progress')
  const statusFilter = () => el.querySelector(
    '.task-archive__filter-pills v-select:is([aria-label="状态筛选"], [aria-label="Filter by status"])'
  )
  expect(statusFilter()).toBeNull()
  expect(el.querySelectorAll('.task-archive__row')).toHaveLength(2)
  expect(el.querySelector('.task-archive__batch-bar')).toBeNull()
  await click('[data-segment="todo"]')
  expect(el.querySelectorAll('.task-archive__row')).toHaveLength(2)
  await click('[data-segment="all"]')
  expect(statusFilter()).not.toBeNull()

  // Clicking a completed item in the archive view opens it in the editor with history & notes intact and a one-click return pill
  await click('[data-archive-task-id=":5"]')
  expect(el.querySelector('[data-return-archive="true"]')).not.toBeNull()
  expect(el.querySelector('.task-editor')?.textContent).toContain('Old note')
  await click('.task-editor .task-history .hb-disclosure__trigger')
  expect(el.querySelector('.task-editor .task-history')?.textContent).toContain('Old note')

  // Clicking "← 返回全部任务" returns straight to the full-width archive view
  await click('[data-return-archive="true"]')
  expect(el.querySelector('[data-archive-view="true"]')).not.toBeNull()
})

it('operates on the single local roaming ledger without polling remote compute nodes, shows offline snapshots, and renders wide right-pane create draft', async () => {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const remoteSid = '@' + 'a'.repeat(64) + '/sess-9'
  const task = {
    id: 'local-8',
    version: 4,
    status: 'todo',
    title: 'Roaming Task',
    created: Date.now(),
    author: 'user',
    history: [{ action: 'create', time: 1, author: 'user', note: '' }],
    tags: [],
    description: '',
    acceptance: '',
    depends: [],
    priority: 2,
    parent: null,
    planned: null,
    due: null,
    source: '',
    archived: false,
    sessionIds: [remoteSid],
    sessionRefs: {
      [remoteSid]: {
        hostId: 'a'.repeat(64),
        hostName: 'Mini',
        scopeName: 'API',
        title: 'Debug worker',
        kind: 'project',
        lastState: 'idle'
      }
    }
  }
  const polledHosts: string[] = []
  const changes: unknown[] = []
  let fail = false
  const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(connectedSnap)
    return () => {}
  })
  vi.spyOn(client, 'callHost').mockImplementation(async (host, method, args: any) => {
    if (method === 'task.list') {
      polledHosts.push(host)
      return { ok: true, value: [structuredClone(task)] }
    }
    expect(method).toBe('task.change')
    changes.push([host, args])
    if (fail) return { ok: false, error: { code: 'UNAVAILABLE', message: 'Try later' } }
    return { ok: true, value: { ...task, ...(args.fields ?? {}), version: task.version + 1 } }
  })
  await act(async () => root.render(<TaskCenter active hosts={[{ id: 'mini', name: 'Mini' }]} />))

  // Pure compute nodes are NEVER polled for personal task.list!
  expect(polledHosts.every((h) => h === '')).toBe(true)

  // Unscheduled `:local-8` appears immediately in unified left tree AND auto-selects in right detail pane without switching categories!
  const editorTitle = el.querySelector<HTMLTextAreaElement>('[data-task-expanded=":local-8"] .task-inline-card__title')!
  expect(editorTitle.value).toBe('Roaming Task')
  const treeSession = el.querySelector<HTMLButtonElement>('.task-tree__session')!
  expect(treeSession.querySelector('.task-tree__session-state')).toBeNull()
  expect(treeSession.querySelector('.task-tree__host')?.textContent).toBe('M')
  expect(treeSession.querySelector('.task-tree__disconnect')).toBeTruthy()
  expect(treeSession.textContent).not.toMatch(/Mini（离线）|Mini \(offline\)/)
  expect(treeSession.getAttribute('title')).toMatch(/Mini（离线）|Mini \(offline\)/)
  expect(treeSession.querySelector('.hb-status-dot')?.getAttribute('title')).toMatch(/Mini（离线）|Mini \(offline\)/)
  expect(el.querySelector('.task-editor')?.textContent).toMatch(/Mini（离线）|Mini \(offline\)/)

  // Pressing Enter on title saves title and moves focus to notes WITHOUT kicking user out of the detail editor
  await act(async () => {
    editorTitle.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editorTitle, 'Updated locally')
    editorTitle.dispatchEvent(new Event('input', { bubbles: true }))
    editorTitle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(changes[0]).toEqual([
    '',
    expect.objectContaining({
      action: 'edit',
      id: 'local-8',
      version: 4,
      fields: expect.objectContaining({ title: 'Updated locally' })
    })
  ])
  expect(el.querySelector('.task-editor')).not.toBeNull()
  expect(document.activeElement).toBe(el.querySelector('.task-editor .task-inline-card__notes'))

  // Test right-pane create canvas + left-tree live draft preview
  await act(async () => {
    el.querySelector<HTMLButtonElement>('.task-sidebar__header-actions :is(button, v-button)[aria-label*="新建"], .task-sidebar__header-actions :is(button, v-button)[aria-label*="New"]')!.click()
  })
  expect(el.querySelector('.task-inline-host')).toBeNull()
  expect(el.querySelector('.task-tree__draft')).not.toBeNull()

  const createInput = el.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  await act(async () => {
    createInput.shadowRoot!.querySelector('input')!.value = '  New idea  '
    createInput.shadowRoot!.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(el.querySelector('.task-tree__draft-title')?.textContent).toBe('New idea')

  fail = true
  await act(async () => {
    createInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(el.textContent).toContain('Try later')
  expect(createInput.value.trim()).toBe('New idea')

  fail = false
  await act(async () => {
    createInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(changes.at(-1)).toEqual([
    '',
    expect.objectContaining({
      action: 'create',
      fields: expect.objectContaining({ title: 'New idea', planned: localDay() })
    })
  ])
  expect(el.querySelector('.task-inline-card--create')).toBeNull()
})

it('shows tasks and multi-host sessions directly in the left tree, isolates checkbox/fold actions, and toggles 3-lane board overview', async () => {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    sessionStorage.removeItem('task-test')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const row = {
    id: 'one',
    title: 'One',
    planned: localDay(),
    status: 'todo',
    description: '',
    priority: 2,
    tags: [],
    depends: [],
    acceptance: 'free text',
    version: 1,
    history: [],
    created: 1,
    sessionIds: ['local', '@peer/local', 'local']
  }
  const conn = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(conn)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(conn)
    return () => {}
  })
  const calls = vi.spyOn(client, 'callHost').mockImplementation(async (_, method) =>
    method === 'task.list'
      ? { ok: true, value: [row] }
      : { ok: false, error: { code: 'UNAVAILABLE', message: 'Try later' } }
  )
  const open = vi.fn()
  const sessions = ['local', '@peer/local'].map((id, i) => ({
    id,
    host: i ? 'peer' : '',
    title: 'Same title',
    scopeName: 'Scope',
    kind: 'project' as const,
    updatedAtMs: 1,
    mirror: { state: 'waiting_input' as const }
  }))
  await act(async () =>
    root.render(
      <TaskCenter
        active
        storageKey="task-test"
        hosts={[{ id: 'peer', name: 'Remote' }]}
        localName="Home"
        sessions={[...sessions, { ...sessions[0]!, id: 'archive', title: 'Archived chat', archived: true }]}
        onOpenSession={open}
      />
    )
  )
  const click = (selector: string) => act(async () => el.querySelector<HTMLElement>(selector)!.click())

  // Default view: Left tree shows Task `One` expanded with its 2 deduplicated sessions; Right pane shows `One` detail!
  const treeSessions = [...el.querySelectorAll<HTMLButtonElement>('.task-tree__session')]
  expect(treeSessions).toHaveLength(2)
  expect(treeSessions.map((s) => s.querySelector('.task-tree__session-title')?.textContent))
    .toEqual(['Same title', 'Same title'])
  expect(treeSessions.map((s) => s.querySelector('.task-tree__host')?.textContent)).toEqual(['H', 'R'])
  expect(treeSessions[0]!.title).toMatch(/Home（在线）|Home \(Online\)/)
  expect(treeSessions[1]!.title).toMatch(/Remote（在线）|Remote \(Online\)/)
  expect(el.querySelector('.task-tree__disconnect')).toBeNull()
  expect(el.querySelector('.task-editor .task-inline-card__title')).toBeTruthy()

  expect(el.querySelector('[data-sessions-entry]')).toBeNull()
  await click('[data-archive-entry]')
  expect(el.querySelector('.task-topbar-actions')).toBeNull()

  // Clicking a session in the left tree opens that session directly
  await act(async () => treeSessions[1]!.click())
  expect(open).toHaveBeenCalledWith('@peer/local')

  // Task nodes are flatly aligned without per-task fold chevrons or link-count hints
  expect(el.querySelector('.task-tree__arrow')).toBeNull()
  expect(el.querySelector('.task-tree__link-hint')).toBeNull()
  expect(el.querySelectorAll('.task-tree__session')).toHaveLength(2)

  // Toggle 3-lane Kanban Board overview on the right
  await click(':is(button, v-button)[aria-label="看板视图"], :is(button, v-button)[aria-label="Board view"]')
  expect(el.querySelector('.task-board')?.getAttribute('data-list')).toBe('false')
  await click('.task-row .task-attr-chip')
  expect(document.querySelector('.task-date-popover')).toBeTruthy()
  await act(async () => {
    document.querySelector('.task-date-popover')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  // Clicking card on Kanban board exits board overview and shows task detail
  await click('.task-board .task-card')
  expect(el.querySelector('.task-board')).toBeNull()
  expect(el.querySelector('.task-editor')).not.toBeNull()
  expect(calls.mock.calls.every(([, method]) => method === 'task.list')).toBe(true)

  // Clicking checkbox in left tree completes task directly
  await click('.task-tree .task-checkbox')
  expect(calls.mock.calls.at(-1)?.[2]).toMatchObject({ action: 'complete' })
})

it('retains failed edits across task switches and supports Logbook completed/archived segmented view', async () => {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const rows: any[] = [
    ...['a', 'b'].map((id, i) => ({
      id,
      title: 'Task ' + id,
      planned: localDay(),
      status: 'todo',
      description: '',
      priority: 1,
      tags: [],
      depends: [],
      acceptance: '',
      version: 1,
      history: [],
      created: 3 - i,
      archived: false
    })),
    {
      id: 'done-1',
      title: 'Finished item',
      planned: null,
      status: 'done',
      description: 'Completed summary',
      priority: 2,
      tags: [],
      depends: [],
      acceptance: '',
      version: 2,
      history: [],
      created: 1,
      archived: false
    },
    {
      id: 'arch-1',
      title: 'Archived item',
      planned: null,
      status: 'done',
      description: '',
      priority: 2,
      tags: [],
      depends: [],
      acceptance: '',
      version: 3,
      history: [],
      created: 0,
      archived: true
    }
  ]
  const conn = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(conn)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(conn)
    return () => {}
  })
  vi.spyOn(client, 'callHost').mockImplementation(async (_, method) =>
    method === 'task.list'
      ? { ok: true, value: structuredClone(rows) }
      : { ok: false, error: { code: 'UNAVAILABLE', message: 'Save failed' } }
  )
  await act(async () => root.render(<TaskCenter active />))
  const click = (selector: string) => act(async () => el.querySelector<HTMLElement>(selector)!.click())
  async function type(selector: string, value: string) {
    const field = el.querySelector<HTMLElement>(selector)!
    await act(async () => {
      const control = field.shadowRoot?.querySelector('input') ?? field
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, value)
      control.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  // Select Task b in left tree, edit title with failed save, switch to Task a and back to Task b -> draft preserved!
  await click('.task-tree [data-task-id=":b"]')
  await type('.task-editor .task-inline-card__title', 'Retry later')
  await act(async () => {
    el.querySelector('.task-editor .task-inline-card__title')!.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })
    )
  })
  expect(el.querySelector('.task-editor')?.textContent).toContain('Save failed')
  await click('.task-tree [data-task-id=":a"]')
  expect(el.querySelector<HTMLTextAreaElement>('.task-editor .task-inline-card__title')?.value).toBe('Task a')
  await click('.task-tree [data-task-id=":b"]')
  expect(el.querySelector<HTMLTextAreaElement>('.task-editor .task-inline-card__title')?.value).toBe('Retry later')

  // Left sidebar shows the All tasks entry without a count
  expect(el.querySelector('.task-tree__folds')).toBeNull()
  expect(el.querySelector('[data-archive-entry="true"]')?.textContent).toMatch(/^(全部任务|All tasks)$/)
  await click('[data-archive-entry="true"]')
  expect(el.querySelector('[data-segment="all"][data-active="true"]')).not.toBeNull()
  await click('[data-archive-task-id=":done-1"]')
  expect(el.querySelector<HTMLTextAreaElement>('.task-editor .task-inline-card__title')?.value).toBe('Finished item')

  // Navigation belongs to the task explorer, not the selected task.
  const menuTrigger = el.querySelector<HTMLButtonElement>(':is(button, v-button)[aria-label="任务操作"], :is(button, v-button)[aria-label="Task actions"]')!
  await act(async () => {
    menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    menuTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  const labels = Array.from(document.querySelectorAll('[role="menuitem"]'), item => item.textContent).join(' ')
  expect(labels).toMatch(/复制当前任务|Duplicate task/)
  expect(labels).not.toMatch(/已归档任务|Archived tasks|看板|Kanban|同步|Sync|搜索|Search|详情视图|Tasks & detail/)
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  await click('[data-archive-entry]')
  expect(el.querySelector('.task-archive__header')?.textContent).toMatch(/同步与合并记录|Sync & merge log/)
  await click('[data-segment="archived"]')
  expect(el.querySelector('[data-segment="archived"][data-active="true"]')).not.toBeNull()
  await click('[data-archive-task-id=":arch-1"]')
  expect(el.querySelector<HTMLTextAreaElement>('.task-editor .task-inline-card__title')?.value).toBe('Archived item')
})

it('shows descendant pending sessions in parent detail and left tree without adding parent send or unlink controls', async () => {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const peer = 'a'.repeat(64)
  const remote = '@' + peer + '/same'
  const parent = {
    id: 'p',
    title: 'Parent',
    planned: localDay(),
    status: 'todo',
    description: '',
    priority: 2,
    tags: [],
    depends: [],
    acceptance: '',
    version: 1,
    history: [],
    created: 1,
    sessionIds: ['idle']
  }
  const rows = [
    parent,
    ...['same', remote, remote].map((id, i) => ({
      ...parent,
      parent: 'p',
      id: 'c' + i,
      title: 'Child ' + i,
      planned: null,
      sessionIds: [id]
    }))
  ]
  const conn = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(conn)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(conn)
    return () => {}
  })
  const calls = vi.spyOn(client, 'callHost').mockResolvedValue({ ok: true, value: rows })
  const sessions = ['idle', 'same', remote].map((id) => ({
    id,
    host: id === remote ? peer : '',
    title: id === 'idle' ? 'Direct' : 'Review',
    scopeName: 'API',
    kind: 'project' as const,
    updatedAtMs: 1,
    mirror: { state: id === 'idle' ? ('idle' as const) : ('waiting_input' as const) }
  }))
  const open = vi.fn()
  await act(async () =>
    root.render(
      <TaskCenter
        active
        localName="Home"
        hosts={[{ id: peer, name: 'Mini' }]}
        sessions={sessions}
        onOpenSession={open}
      />
    )
  )

  // Parent is auto-selected on the right, showing deduplicated descendant sessions needing attention
  const detail = el.querySelector('.task-editor')!
  const attentionItems = [...detail.querySelectorAll<HTMLButtonElement>('.task-attention :is(button, v-button)')]
  expect(attentionItems).toHaveLength(2)
  expect(attentionItems.map((b) => b.textContent)).toEqual([
    expect.stringMatching(/Child 0.*API.*Home.*Review/),
    expect.stringMatching(/Child 1.*API.*Mini.*Review/)
  ])
  await act(async () => attentionItems[1]!.click())
  expect(open).toHaveBeenCalledWith(remote)

  // Re-select Parent to verify direct session send/unlink isolation
  await act(async () => el.querySelector<HTMLButtonElement>('.task-tree [data-task-id=":p"]')!.click())
  const refreshedDetail = el.querySelector('.task-editor')!
  expect(refreshedDetail.querySelectorAll('.task-session-item__send')).toHaveLength(0)
  expect(refreshedDetail.querySelectorAll('.task-session-item__unlink')).toHaveLength(1)
  expect(refreshedDetail.querySelector('.task-session-list')?.textContent).not.toContain('Review')
  expect(calls.mock.calls.every(([, method]) => method === 'task.list')).toBe(true)
})

it('supports buttonless inline subtask Enter chaining, non-empty blur auto-insert, and Escape cancel without race duplication', async () => {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  let seq = 100
  const ledger: any[] = [
    {
      id: 'root-1',
      version: 1,
      status: 'todo',
      title: 'Parent Feature',
      description: '',
      acceptance: '',
      priority: 2,
      tags: [],
      parent: null,
      depends: [],
      planned: localDay(),
      due: null,
      source: '',
      archived: false,
      created: 1000,
      author: 'user',
      history: [{ time: 1000, action: 'create', note: '', author: 'user' }]
    }
  ]

  const conn = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(conn)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(conn)
    return () => {}
  })

  const createCalls: any[] = []
  vi.spyOn(client, 'callHost').mockImplementation(async (_host, method, args: any) => {
    if (method === 'task.list') {
      return { ok: true, value: structuredClone(ledger) }
    }
    if (method === 'task.change' && args.action === 'create') {
      createCalls.push(args)
      seq += 1
      const created = {
        id: `sub-${seq}`,
        version: 1,
        status: 'todo',
        title: args.fields.title,
        description: '',
        acceptance: '',
        priority: args.fields.priority ?? 2,
        tags: [],
        parent: args.fields.parent ?? null,
        depends: [],
        planned: args.fields.planned ?? null,
        due: null,
        source: '',
        archived: false,
        created: seq,
        author: 'user',
        history: [{ time: seq, action: 'create', note: '', author: 'user' }]
      }
      ledger.push(created)
      return { ok: true, value: structuredClone(created) }
    }
    return { ok: false, error: { code: 'UNAVAILABLE', message: 'Unexpected call' } }
  })

  await act(async () => root.render(<TaskCenter active />))

  const setInputValue = (input: HTMLInputElement, val: string) => {
    input.shadowRoot!.querySelector('input')!.value = val
    input.shadowRoot!.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }))
  }

  // 1. Open inline subtask input from progressive bar
  const openSubBtn = [...el.querySelectorAll<HTMLButtonElement>('.task-progressive-btn')].find((b) =>
    /子任务|Subtask/.test(b.textContent ?? '')
  )!
  await act(async () => openSubBtn.click())

  let subInput = el.querySelector<HTMLInputElement>('.task-subtask-add--active v-input')!
  expect(subInput).not.toBeNull()
  expect(document.activeElement).toBe(subInput)

  // Typing characters never renders a trailing "添加 / Add" button inside .task-subtask-add
  await act(async () => setInputValue(subInput, '  First subtask  '))
  expect(el.querySelector('.task-subtask-add :is(button, v-button)')).toBeNull()

  // IME composition Enter must NOT submit
  await act(async () => {
    subInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }))
  })
  expect(createCalls).toHaveLength(0)
  expect(subInput.value).toBe('  First subtask  ')

  // 2. Non-composing Enter creates subtask immediately, clears draft, and keeps input focused for chaining
  await act(async () => {
    subInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(createCalls).toHaveLength(1)
  expect(createCalls[0]).toMatchObject({
    action: 'create',
    fields: { title: 'First subtask', parent: 'root-1' }
  })
  subInput = el.querySelector<HTMLInputElement>('.task-subtask-add--active v-input')!
  expect(subInput).not.toBeNull()
  expect(subInput.value).toBe('')
  expect(document.activeElement).toBe(subInput)

  // Chain a second subtask via Enter, plus simulate blur while create RPC is in-flight -> zero duplicate creation!
  let resolveRpc: (() => void) | null = null
  vi.mocked(client.callHost).mockImplementationOnce(async (_host, _method, args: any) => {
    createCalls.push(args)
    await new Promise<void>((r) => {
      resolveRpc = r
    })
    seq += 1
    const created = {
      ...ledger[0],
      id: `sub-${seq}`,
      title: args.fields.title,
      parent: args.fields.parent,
      planned: null,
      created: seq
    }
    ledger.push(created)
    return { ok: true, value: structuredClone(created) }
  })

  await act(async () => {
    setInputValue(subInput, 'Second subtask')
  })
  await act(async () => {
    subInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    // Blur fires before async create resolves
    subInput.blur()
    subInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  })
  expect(createCalls).toHaveLength(2)
  await act(async () => {
    resolveRpc?.()
  })
  // Still strictly 2 create calls (no duplicate from blur during Enter) and collapsed cleanly since user blurred away
  expect(createCalls).toHaveLength(2)
  expect(el.querySelector('.task-subtask-add--active')).toBeNull()

  // 3. Re-open via section header "+ 添加", press Enter on empty input -> collapses without creating
  const sectionAddBtn = el.querySelector<HTMLButtonElement>(
    '.task-subtasks-section .task-session-list__add'
  )!
  await act(async () => sectionAddBtn.click())
  subInput = el.querySelector<HTMLInputElement>('.task-subtask-add--active v-input')!
  expect(subInput).not.toBeNull()
  await act(async () => {
    subInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(createCalls).toHaveLength(2)
  expect(el.querySelector('.task-subtask-add--active')).toBeNull()

  // 4. Re-open, type non-empty text, and blur -> auto-creates subtask and collapses row
  await act(async () => sectionAddBtn.click())
  subInput = el.querySelector<HTMLInputElement>('.task-subtask-add--active v-input')!
  await act(async () => {
    setInputValue(subInput, 'Blur-created subtask')
  })
  await act(async () => {
    subInput.blur()
    subInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  })
  expect(createCalls).toHaveLength(3)
  expect(createCalls[2]).toMatchObject({
    action: 'create',
    fields: { title: 'Blur-created subtask', parent: 'root-1' }
  })
  expect(el.querySelector('.task-subtask-add--active')).toBeNull()

  // 5. Re-open, type non-empty draft, press Escape -> clears draft and collapses WITHOUT triggering blur creation
  await act(async () => sectionAddBtn.click())
  subInput = el.querySelector<HTMLInputElement>('.task-subtask-add--active v-input')!
  await act(async () => {
    setInputValue(subInput, 'Discarded via Escape')
  })
  await act(async () => {
    subInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    subInput.blur()
    subInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  })
  expect(createCalls).toHaveLength(3)
  expect(el.querySelector('.task-subtask-add--active')).toBeNull()
  expect(el.querySelector('.task-subtasks-section')?.textContent).not.toContain('Discarded via Escape')
  expect(el.querySelectorAll('.task-subtask-row')).toHaveLength(3)
})

it('keeps an online peer with a missing session clickable and distinguishes sync failure from not found', async () => {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const host = 'a'.repeat(64)
  const id = `@${host}/sess-9`
  const task = taskRecord(1, { sessionIds: [id], sessionMirrors: { [id]: { state: 'exited' } } })
  const connected = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connected)
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => {
    cb(connected)
    return () => {}
  })
  vi.spyOn(client, 'callHost').mockResolvedValue({ ok: true, value: [task] })
  let reason: 'catalog_failed' | 'not_found' = 'catalog_failed'
  const renderHost = (offline: boolean) => act(async () => root.render(
    <TaskCenter active hosts={[{ id: host, name: 'Mac', offline }]} resolveSessionMirror={() => undefined}
      onOpenSession={() => ({ status: 'unavailable', reason })} />
  ))
  await renderHost(true)
  const hostIcon = el.querySelector<HTMLElement>('.task-tree__host')!
  expect(hostIcon.dataset.offline).toBe('true')
  expect(el.querySelector('.task-tree__disconnect')).toBeTruthy()
  await renderHost(false)
  expect(el.querySelector<HTMLElement>('.task-tree__host')!.dataset.offline).toBeUndefined()
  expect(el.querySelector('.task-tree__disconnect')).toBeNull()
  const session = el.querySelector<HTMLButtonElement>('.task-tree__session')!
  const notReady = /Mac（会话未就绪）|Mac \(session not ready\)/
  expect(session.title).toMatch(notReady)
  expect(el.querySelector('.task-editor')?.textContent).toMatch(notReady)
  await act(async () => session.click())
  expect(el.textContent).toMatch(/会话目录同步失败，请重试|Failed to sync the session catalog. Please retry/)
  reason = 'not_found'
  await act(async () => session.click())
  expect(el.textContent).toMatch(/未找到关联会话|Linked session not found/)
})
