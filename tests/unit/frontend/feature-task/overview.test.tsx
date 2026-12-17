// @vitest-environment happy-dom
import { localDay } from '../../../../frontend/feature-task/internal/task-planning.js'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'

it('keeps counts, expanded page and focus when returning from a recurring run', async () => {
  const now = Date.now()
  const task = (id: number) => ({
    id, title: 'Task ' + id, priority: 2, description: '', status: 'done', author: 'user',
    history: [{ time: now, author: 'user', action: 'create', note: '' }],
    stage: '', archived: false, acceptance: '',  created: now - id * 60000,
    depends: [], parent: null, tags: [], runs: [], version: 1, bot: ''
  })
  const rows = [
    { ...task(1), status: 'todo', schedule: { minutes: 20, at: now + 60000 } },
    { ...task(2), status: 'needs_me', attention: 'decision' },
    ...Array.from({ length: 45 }, (_, i) => ({
      ...task(i + 3), author: 'schedule #1',
      ...(i === 0 && { status: 'in_progress', phase: 'tracking', signal: 'checkWorker' }),
      ...(i === 42 && {
        runs: [
          { kind: 'work', start: 1, end: 2, bot: 'bot', result: 'Old run' },
          { kind: 'work', start: 3, end: 4, bot: 'bot', result: 'Latest run' }
        ],
        workerRuns: [{ worker: 'w', title: 'Worker', latest: 'dispatch_a', status: 'failed',
          blocked: true, count: 1, failures: ['dispatch_a'] }]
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
    ok: true, value: method === 'task.list' ? structuredClone(rows) : []
  }))
  await act(async () => root.render(<TaskCenter active projects={[]} sessions={[]} bots={[]} openSession={vi.fn()} />))
  const click = async (selector: string) => act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())
  const badges = () => ['needs_me', 'all', 'recurring'].map(key =>
    el.querySelector('.task-lists [data-list-key=' + key + '] small')?.textContent)
  expect(badges()).toEqual(['2', '47', '1'])
  await click('.task-lists [data-list-key=recurring]')
  expect(badges()).toEqual(['2', '47', '1'])
  expect(el.querySelectorAll('[data-task-id]')).toHaveLength(30)
  const more = [...el.querySelectorAll('button')].find(b => /Load more|加载更多/.test(b.textContent))
  await act(async () => more!.click())
  await click('[data-task-id=":45"]')
  const nav = el.querySelector('.task-lists')!
  expect(nav.querySelector('[aria-current=page]')?.getAttribute('data-list-key')).toBe('recurring')
  await click('.task-runs .hb-disclosure__trigger')
  expect(el.querySelector('.task-runs')?.textContent).toContain('Old run')
  await click('.task-worker .hb-disclosure__trigger')
  expect(el.querySelector('.task-worker code')?.textContent).toBe('dispatch_a')
  await click('.task-title button')
  expect(el.querySelectorAll('[data-task-id]')).toHaveLength(45)
  expect(document.activeElement?.getAttribute('data-task-id')).toBe(':45')
  expect(el.querySelector('.task-lists')).toBe(nav)
  await click('[data-task-id=":45"]')
  await click('.task-lists [data-list-key=recurring]')
  expect(document.activeElement?.getAttribute('data-task-id')).toBe(':45')
  await click('[data-task-id=":45"]')
  await click('.task-lists [data-list-key=needs_me]')
  expect(el.querySelector('.task-inspector')).toBeNull()
  expect(nav.querySelector('[aria-current=page]')?.getAttribute('data-list-key')).toBe('needs_me')
  expect(badges()).toEqual(['2', '47', '1'])
})

it('keeps quick capture in the current list and changes only the selected host and task version', async () => {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const task = {
    id: 8, version: 4, status: 'todo', title: 'Same ID', created: Date.now(), author: 'user',
    history: [{ action: 'create', time: 1, author: 'user', note: '' }], bot: '', runs: [], tags: [],
    description: '', acceptance: '', depends: [], priority: 2, parent: null
  }
  const changes: unknown[] = []
  let fail = true
  vi.spyOn(client, 'callHost').mockImplementation(async (host, method, args) => {
    if (method === 'task.list') return { ok: true, value: [structuredClone(task)] }
    expect(method).toBe('task.change')
    changes.push([host, args])
    if (fail) return { ok: false, error: { code: 'UNAVAILABLE', message: 'Try later' } }
    return { ok: true, value: { id: 8 } }
  })
  await act(async () => root.render(<TaskCenter active projects={[]} sessions={[]} bots={[]} openSession={vi.fn()}
    hosts={[{id:'mini',name:'Mini'}]} />))
  const click = async (selector: string) => act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())
  await click('[data-task-id="mini:8"] + .task-plan-trigger')
  const first = el.querySelector<HTMLButtonElement>('.task-plan-editor button')!
  expect(document.activeElement).toBe(first)
  await act(async () => { first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(el.querySelector('.task-plan-editor')).toBeNull()
  expect(changes).toHaveLength(0)
  fail = false
  await click('[data-task-id="mini:8"] + .task-plan-trigger')
  await click('.task-plan-editor button')
  expect(changes[0]).toEqual(['mini', expect.objectContaining({
    action: 'edit', id: 8, version: 4, fields: expect.objectContaining({ planned: localDay() })
  })])
  await click('.task-lists [data-list-key=today]')
  const input = el.querySelector<HTMLInputElement>('.task-capture input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '  New idea  ')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  fail = true
  await click('.task-capture button')
  expect(el.textContent).toContain('Try later')
  expect(input.value.trim()).toBe('New idea')
  fail = false
  await click('.task-capture button')
  expect(changes).toHaveLength(3)
  expect(changes[2]).toEqual(['', expect.objectContaining({
    action: 'create', fields: expect.objectContaining({title: 'New idea', planned: localDay()})
  })])
  expect(input.value).toBe('')
  expect(document.activeElement).toBe(input)
  expect(el.querySelector('.task-lists [aria-current=page]')?.getAttribute('data-list-key')).toBe('today')
})
