// @vitest-environment happy-dom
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
  const badges = () => [...el.querySelectorAll('.task-shortcuts .hb-segmented__badge')].map(x => x.textContent)
  expect(badges()).toEqual(['2', '47', '1'])
  await click('.task-shortcuts button:last-child')
  expect(badges()).toEqual(['2', '47', '1'])
  expect(el.querySelectorAll('[data-task-id]')).toHaveLength(30)
  const more = [...el.querySelectorAll('button')].find(b => /Load more|加载更多/.test(b.textContent))
  await act(async () => more!.click())
  await click('[data-task-id=":45"]')
  await click('.task-runs .hb-disclosure__trigger')
  expect(el.querySelector('.task-runs')?.textContent).toContain('Old run')
  await click('.task-worker .hb-disclosure__trigger')
  expect(el.querySelector('.task-worker code')?.textContent).toBe('dispatch_a')
  await click('.task-title button')
  expect(el.querySelectorAll('[data-task-id]')).toHaveLength(45)
  expect(document.activeElement?.getAttribute('data-task-id')).toBe(':45')
  expect(badges()).toEqual(['2', '47', '1'])
})
