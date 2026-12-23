// @vitest-environment happy-dom
import { localDay } from '../../../../frontend/feature-task/internal/task-planning.js'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'

it('groups open tasks into In Progress and To Do without a category dropdown, folds Recurring & Completed at bottom with pagination, and opens recurring instances in the editor', async () => {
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
    ...Array.from({ length: 45 }, (_, i) => ({
      ...task(i + 3),
      author: 'schedule #1',
      ...(i === 0 && { status: 'in_progress' as const }),
      ...(i === 42 && {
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
  vi.spyOn(client, 'callHost').mockImplementation(async (_, method) => ({
    ok: true,
    value: method === 'task.list' ? structuredClone(rows) : []
  }))
  await act(async () => root.render(<TaskCenter active />))
  const click = async (selector: string) =>
    act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())

  // Zero category dropdown switcher: open tasks appear directly under In Progress (2) and To Do (1)
  expect(el.querySelector('.task-list-switcher')).toBeNull()
  expect(el.querySelector('[data-group="in_progress"] .task-tree__group-title small')?.textContent).toBe('2')
  expect(el.querySelector('[data-group="todo"] .task-tree__group-title small')?.textContent).toBe('1')
  // Urgent overdue task shows urgent flag icon
  expect(el.querySelector('[data-group="in_progress"] .task-icon--urgent')).not.toBeNull()

  // Bottom collapsible folds: Recurring (1) and subdued Completed (zero count badge!), Archived omitted from sidebar
  expect(el.querySelector('[data-fold="recurring"] .task-tree__fold-toggle small')?.textContent).toBe('1')
  expect(el.querySelector('[data-fold="completed"]')).not.toBeNull()
  expect(el.querySelector('[data-fold="completed"] .task-tree__fold-toggle small')).toBeNull()
  expect(el.querySelector('[data-fold="archived"]')).toBeNull()

  // Expanding Completed fold paginates 10 items at a time with "Show more"
  await click('[data-fold="completed"] .task-tree__fold-toggle')
  expect(el.querySelectorAll('[data-fold="completed"] .task-tree__node')).toHaveLength(10)
  await click('[data-fold="completed"] .task-tree__more-btn')
  expect(el.querySelectorAll('[data-fold="completed"] .task-tree__node')).toHaveLength(20)

  // Expanding Recurring fold and clicking rule opens RecurringOverview; close rule inline draft to inspect 30 -> 45 run instances
  await click('[data-fold="recurring"] .task-tree__fold-toggle')
  await click('[data-fold="recurring"] .task-tree__rule')
  const cancelRuleBtn = [...el.querySelectorAll<HTMLButtonElement>('.recurring-inline-card button')].find((b) =>
    /取消|Cancel/.test(b.textContent || '')
  )
  if (cancelRuleBtn) await act(async () => cancelRuleBtn.click())

  expect(el.querySelectorAll('.recurring-overview [data-task-id]')).toHaveLength(30)
  const more = [...el.querySelectorAll('button')].find((b) => /Load more|加载更多/.test(b.textContent || ''))
  await act(async () => more!.click())
  expect(el.querySelectorAll('.recurring-overview [data-task-id]')).toHaveLength(45)

  await click('.recurring-overview [data-task-id=":45"]')
  expect(el.querySelector('.task-editor')?.textContent).toContain('Old note')
  await click('.task-editor .task-history .hb-disclosure__trigger')
  expect(el.querySelector('.task-editor .task-history')?.textContent).toContain('Old note')
  await click('.task-path button')
  expect(el.querySelectorAll('.recurring-overview [data-task-id]')).toHaveLength(45)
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
  expect(el.querySelector('.task-tree__session')?.textContent).toMatch(/Mini（离线）|Mini \(offline\)/)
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
    el.querySelector<HTMLButtonElement>('.task-sidebar__header-actions button[aria-label*="新建"], .task-sidebar__header-actions button[aria-label*="New"]')!.click()
  })
  expect(el.querySelector('.task-inline-host')).toBeNull()
  expect(el.querySelector('.task-tree__draft')).not.toBeNull()

  const createInput = el.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(createInput, '  New idea  ')
    createInput.dispatchEvent(new Event('input', { bubbles: true }))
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
        sessions={sessions}
        onOpenSession={open}
      />
    )
  )
  const click = (selector: string) => act(async () => el.querySelector<HTMLElement>(selector)!.click())

  // Default view: Left tree shows Task `One` expanded with its 2 deduplicated sessions; Right pane shows `One` detail!
  const treeSessions = [...el.querySelectorAll<HTMLButtonElement>('.task-tree__session')]
  expect(treeSessions).toHaveLength(2)
  expect(treeSessions.map((s) => s.textContent)).toEqual([
    expect.stringContaining('Home'),
    expect.stringContaining('Remote')
  ])
  expect(el.querySelector('.task-editor .task-inline-card__title')).toBeTruthy()

  // Clicking a session in the left tree opens that session directly
  await act(async () => treeSessions[1]!.click())
  expect(open).toHaveBeenCalledWith('@peer/local')

  // Task nodes are flatly aligned without per-task fold chevrons or link-count hints
  expect(el.querySelector('.task-tree__arrow')).toBeNull()
  expect(el.querySelector('.task-tree__link-hint')).toBeNull()
  expect(el.querySelectorAll('.task-tree__session')).toHaveLength(2)

  // Toggle 3-lane Kanban Board overview on the right
  await click('button[aria-label="看板视图"], button[aria-label="Board view"]')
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
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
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

  // Left sidebar hides Archived by default and shows only a quiet count-free Completed fold at the bottom
  expect(el.querySelector('[data-fold="archived"]')).toBeNull()
  expect(el.querySelector('[data-fold="completed"] .task-tree__fold-toggle small')).toBeNull()
  await click('[data-fold="completed"] .task-tree__fold-toggle')
  await click('[data-fold="completed"] [data-task-id=":done-1"]')
  expect(el.querySelector<HTMLTextAreaElement>('.task-editor .task-inline-card__title')?.value).toBe('Finished item')

  // Archived tasks stay tucked under topbar `··· -> Archived tasks…` until explicitly opened
  const menuTrigger = el.querySelector<HTMLButtonElement>('button[aria-label="视图与搜索"], button[aria-label="View & search"]')!
  await act(async () => {
    menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    menuTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  const archMenuItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) =>
    /已归档任务|Archived tasks/.test(m.textContent || '')
  )!
  await act(async () => archMenuItem.click())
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
  const attentionItems = [...detail.querySelectorAll<HTMLButtonElement>('.task-attention button')]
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
  expect(refreshedDetail.querySelectorAll('.task-session-item__send')).toHaveLength(1)
  expect(refreshedDetail.querySelectorAll('.task-session-item__unlink')).toHaveLength(1)
  expect(refreshedDetail.querySelector('.task-session-list')?.textContent).not.toContain('Review')
  expect(calls.mock.calls.every(([, method]) => method === 'task.list')).toBe(true)
})
