// @vitest-environment happy-dom
import { localDay } from '../../../../frontend/feature-task/internal/task-planning.js'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'

it('hides zero counts in the 7 lists, shows Today urgent red badge, and opens recurring instances in the editor and retains the expanded result count', async () => {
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

  // `inbox` and `upcoming` have 0 items so their `<small>` counts are completely hidden;
  // `today` has 1 item which is overdue, so both urgent badge `1` and total `1` render.
  expect(el.querySelector('.task-lists [data-list-key=inbox] small')).toBeNull()
  expect(el.querySelector('.task-lists [data-list-key=upcoming] small')).toBeNull()
  expect(el.querySelector('.task-lists [data-list-key=today] .task-lists__urgent')?.textContent).toBe('1')
  expect(el.querySelector('.task-lists [data-list-key=today] small')?.textContent).toBe('1')
  expect(el.querySelector('.task-lists [data-list-key=in_progress] small')?.textContent).toBe('2')
  expect(el.querySelector('.task-lists [data-list-key=recurring] small')?.textContent).toBe('1')

  await click('.task-lists [data-list-key=recurring]')
  expect(el.querySelectorAll('[data-task-id]')).toHaveLength(30)
  const more = [...el.querySelectorAll('button')].find((b) => /Load more|加载更多/.test(b.textContent || ''))
  await act(async () => more!.click())
  await click('[data-task-id=":45"]')
  expect(el.querySelector('.task-editor')?.textContent).toContain('Old note')
  await click('.task-editor [aria-label="动态与依赖"], .task-editor [aria-label="Activity & dependencies"]')
  expect(el.querySelector('.task-drawer')).not.toBeNull()
  await click('.task-history .hb-disclosure__trigger')
  expect(el.querySelector('.task-history')?.textContent).toContain('Old note')
  await click('.task-detail__header button[aria-label]')
  expect(el.querySelector('.task-drawer')).toBeNull()
  await click('.task-path button')
  expect(el.querySelectorAll('[data-task-id]')).toHaveLength(45)
})

it('operates on the single local roaming ledger without polling remote compute nodes and shows offline session snapshots', async () => {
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
  vi.spyOn(client, 'onConnectionState').mockImplementation((cb) => { cb(connectedSnap); return () => {} })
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
  const click = async (selector: string) =>
    act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())

  // Pure compute nodes are NEVER polled for personal task.list!
  expect(polledHosts.every((h) => h === '')).toBe(true)

  // Switch to Anytime, open `:local-8`, edit its title, and confirm no host selector exists
  await click('.task-lists [data-list-key=anytime]')
  await click('[data-task-id=":local-8"]')
  const editorTitle = el.querySelector<HTMLTextAreaElement>('[data-task-expanded=":local-8"] .task-inline-card__title')!
  expect(editorTitle.value).toBe('Roaming Task')
  expect(el.textContent).toMatch(/Mini（离线）|Mini \(offline\)/)
  await act(async () => {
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

  // Switch to Today and test inline create has zero host picker and stays in Today
  await click('.task-lists [data-list-key=today]')
  await click('.task-bottom-bar__btn--primary')
  expect(el.querySelector('.task-inline-host')).toBeNull()
  const createInput = el.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(createInput, '  New idea  ')
    createInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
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
  expect(changes[2]).toEqual([
    '',
    expect.objectContaining({
      action: 'create',
      fields: expect.objectContaining({ title: 'New idea', planned: localDay() })
    })
  ])
  expect(el.querySelector('.task-inline-card--create')).toBeNull()
  expect(el.querySelector('.task-lists [aria-current=page]')?.getAttribute('data-list-key')).toBe('today')
})

it.each(['list', 'tree', 'board'])('opens the editor once in %s and isolates row actions', async layout => {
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
    id: 'one', title: 'One', planned: localDay(), status: 'todo', description: '', priority: 2,
    tags: [], depends: [], acceptance: 'free text', version: 1, history: [], created: 1,
    sessionIds: ['local', '@peer/local', 'local']
  }
  const conn = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(conn)
  vi.spyOn(client, 'onConnectionState').mockImplementation(cb => { cb(conn); return () => {} })
  const calls = vi.spyOn(client, 'callHost').mockImplementation(async (_, method) =>
    method === 'task.list' ? { ok: true, value: [row] } : { ok: false, error: { code: 'UNAVAILABLE', message: 'Try later' } })
  const open = vi.fn()
  const sessions = ['local', '@peer/local'].map((id, i) => ({
    id, host: i ? 'peer' : '', title: 'Same title', scopeName: 'Scope', kind: 'project' as const,
    updatedAtMs: 1, mirror: { state: 'waiting_input' as const }
  }))
  sessionStorage.setItem('task-test', JSON.stringify({ layout }))
  await act(async () => root.render(<TaskCenter active storageKey="task-test" hosts={[{ id: 'peer', name: 'Remote' }]}
    localName="Home" sessions={sessions} onOpenSession={open} />))
  const click = (selector: string) => act(async () => el.querySelector<HTMLElement>(selector)!.click())
  expect(el.querySelector('.task-board')?.getAttribute('data-list')).toBe(String(layout !== 'board'))
  expect(!!el.querySelector('.task-branch')).toBe(layout === 'tree')
  const menu = (selector: string) => act(async () => {
    el.querySelector(selector)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await click('.task-row .task-attr-chip')
  expect(document.querySelector('.task-date-popover')).toBeTruthy()
  await act(async () => {
    document.querySelector('.task-date-popover')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  await menu('.task-bot-pill')
  const choices = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')]
  expect(choices.map(item => item.textContent)).toEqual([expect.stringContaining('Home'), expect.stringContaining('Remote')])
  await act(async () => choices[1]!.click())
  expect(open).toHaveBeenCalledWith('@peer/local')
  await menu('.task-row .task-attr-chip:last-child')
  expect(document.querySelector('[role=menuitem]')).toBeTruthy()
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  expect(el.querySelector('.task-editor')).toBeNull()
  await click('.task-row')
  expect(el.querySelector('.task-editor .task-inline-card__title')).toBeTruthy()
  expect(el.querySelector('.task-board .task-inline-card')).toBeNull()
  expect(el.querySelector('.task-tree')).toBeTruthy()
  await click('.task-tree__line button[aria-expanded]')
  expect(el.querySelector('.task-tree__session')).toBeNull()
  await click('.task-path button')
  expect(document.activeElement).toBe(el.querySelector('.task-card'))
  await click('.task-row__title')
  await act(async () => {
    el.querySelector('.task-inline-card__title')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(el.querySelector('.task-editor')).toBeNull()
  expect(calls.mock.calls.every(([, method]) => method === 'task.list')).toBe(true)
  await click('.task-checkbox')
  expect(el.querySelector('.task-editor')).toBeNull()
  expect(calls.mock.calls.at(-1)?.[2]).toMatchObject({ action: 'complete' })
})

it('retains failed edits across navigation and restores the nearest filtered row when the source moves', async () => {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const rows = ['a', 'b', 'c'].map((id, i) => ({
    id, title: 'Task ' + id, planned: localDay(), status: 'todo', description: '', priority: 1,
    tags: [], depends: [], acceptance: '', version: 1, history: [], created: 3 - i
  }))
  const conn = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(conn)
  vi.spyOn(client, 'onConnectionState').mockImplementation(cb => { cb(conn); return () => {} })
  vi.spyOn(client, 'callHost').mockImplementation(async (_, method) => method === 'task.list'
    ? { ok: true, value: structuredClone(rows) }
    : { ok: false, error: { code: 'UNAVAILABLE', message: 'Save failed' } })
  await act(async () => root.render(<TaskCenter active />))
  const click = (selector: string) => act(async () => el.querySelector<HTMLElement>(selector)!.click())
  async function type(selector: string, value: string) {
    const field = el.querySelector<HTMLElement>(selector)!
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await click('.task-subfilter-pill:nth-child(2)')
  await click('.task-bottom-bar button:last-child')
  await type('.task-search input', 'Task')
  await click('[data-task-id=":b"]')
  await type('.task-editor .task-inline-card__title', 'Retry later')
  await act(async () => {
    el.querySelector('.task-editor .task-inline-card__title')!.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }))
  })
  expect(el.querySelector('.task-editor')?.textContent).toContain('Save failed')
  await click('.task-path button')
  rows[1]!.status = 'done'
  await click('[data-task-id=":b"]')
  expect(el.querySelector<HTMLTextAreaElement>('.task-editor .task-inline-card__title')?.value).toBe('Retry later')
  await click('.task-tree button')
  expect(el.querySelector('.task-moved')?.textContent).toMatch(/日志|Logbook/)
  expect(el.querySelector<HTMLInputElement>('.task-search input')?.value).toBe('Task')
  expect(el.querySelector('.task-subfilter-pill:nth-child(2)')?.getAttribute('aria-selected')).toBe('true')
  expect(document.activeElement).toBe(el.querySelector('[data-task-id=":c"]'))
})

it('offers tied child sessions by host and owner, without adding parent send or unlink controls', async () => {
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
    id: 'p', title: 'Parent', planned: localDay(), status: 'todo', description: '', priority: 2,
    tags: [], depends: [], acceptance: '', version: 1, history: [], created: 1, sessionIds: ['idle']
  }
  const rows = [parent, ...['same', remote, remote].map((id, i) => ({
    ...parent, parent: 'p', id: 'c' + i, title: 'Child ' + i, planned: null, sessionIds: [id]
  }))]
  const conn = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(conn)
  vi.spyOn(client, 'onConnectionState').mockImplementation(cb => { cb(conn); return () => {} })
  const calls = vi.spyOn(client, 'callHost').mockResolvedValue({ ok: true, value: rows })
  const sessions = ['idle', 'same', remote].map(id => ({
    id, host: id === remote ? peer : '', title: id === 'idle' ? 'Direct' : 'Review',
    scopeName: 'API', kind: 'project' as const, updatedAtMs: 1,
    mirror: { state: id === 'idle' ? 'idle' as const : 'waiting_input' as const }
  }))
  const open = vi.fn()
  await act(async () => root.render(<TaskCenter active localName="Home" hosts={[{ id: peer, name: 'Mini' }]}
    sessions={sessions} onOpenSession={open} />))
  const pill = el.querySelector('.task-bot-pill')!
  expect(pill.textContent).toMatch(/3 个会话.*2 待处理|3 sessions.*2 pending/)
  await act(async () => {
    pill.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  const choices = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')]
  expect(choices.map(item => item.textContent)).toEqual([
    expect.stringMatching(/Child 0.*API.*Home.*Review/), expect.stringMatching(/Child 1.*API.*Mini.*Review/)
  ])
  await act(async () => choices[1]!.click())
  expect(open).toHaveBeenCalledWith(remote)
  await act(async () => el.querySelector<HTMLButtonElement>('.task-card')!.click())
  const detail = el.querySelector('.task-editor')!
  expect(detail.querySelectorAll('.task-attention button')).toHaveLength(2)
  expect(detail.querySelector('.task-attention')?.textContent).toMatch(/Child 1.*Mini.*Review/)
  expect(detail.querySelectorAll('.task-session-item__send')).toHaveLength(1)
  expect(detail.querySelectorAll('.task-session-item__unlink')).toHaveLength(1)
  expect(detail.querySelector('.task-session-list')?.textContent).not.toContain('Review')
  expect(calls.mock.calls.every(([, method]) => method === 'task.list')).toBe(true)
})
