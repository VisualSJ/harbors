// @vitest-environment happy-dom
import { localDay } from '../../../../frontend/feature-task/internal/task-planning.js'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'

it('hides zero counts in the 7 lists, shows Today urgent red badge, and opens secondary drawer for recurring runs', async () => {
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
  expect(el.querySelector('.task-drawer')).not.toBeNull()
  await click('.task-history .hb-disclosure__trigger')
  expect(el.querySelector('.task-history')?.textContent).toContain('Old note')
  await click('.task-detail__header button[aria-label]')
  expect(el.querySelector('.task-drawer')).toBeNull()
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

  // Switch to Anytime, expand `:local-8` inline, edit its title, and confirm no host selector exists
  await click('.task-lists [data-list-key=anytime]')
  await click('[data-task-id=":local-8"]')
  const expandedTitle = el.querySelector<HTMLInputElement>('[data-task-expanded=":local-8"] .task-inline-card__title')!
  expect(expandedTitle.value).toBe('Roaming Task')
  expect(el.textContent).toMatch(/Mini（离线）|Mini \(offline\)/)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(expandedTitle, 'Updated locally')
    expandedTitle.dispatchEvent(new Event('input', { bubbles: true }))
    expandedTitle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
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
