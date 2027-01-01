// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskCenter } from '../../../../frontend/feature-task/internal/TaskCenter.js'
import { flaggedRoots, useTaskFlags } from '../../../../frontend/feature-task/internal/task-flags.js'
import type { HostedTask } from '../../../../frontend/state-tasks/index.js'

function task(id: string, parent?: string, host = ''): HostedTask {
  return {
    id, host, parent: parent ?? null, planned: null, due: null, source: '', title: 'Task ' + id, priority: 2, status: 'todo', archived: false,
    created: 1, author: 'user', tags: [], history: [], depends: [], description: '', acceptance: '', version: 1
  }
}

it('only promotes the highest marked ancestor on the same host', () => {
  const rows = [task('1'), task('2', '1'), task('3', '2'), task('3', '2', 'remote')]
  expect([...flaggedRoots(rows, [':3', 'remote:3', ':1', 'offline:4']).keys()]).toEqual(['remote:3', ':1'])
  expect([...flaggedRoots(rows, [':3', 'remote:3']).keys()]).toEqual([':3', 'remote:3'])
})

it('flags, merges, reorders and restores task trees without changing the service records', async () => {
  const rows = [task('1'), task('2', '1'), task('3')]
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const key = 'test.task-tree'
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    localStorage.removeItem(key + '.flagged')
    sessionStorage.removeItem(key)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const snapshot = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(snapshot)
  vi.spyOn(client, 'onConnectionState').mockImplementation(cb => { cb(snapshot); return () => {} })
  const calls = vi.spyOn(client, 'callHost').mockImplementation(async () => ({ ok: true, value: structuredClone(rows) }))
  const render = (index: number) => act(async () => root.render(<TaskCenter key={index} active storageKey={key} />))
  const flag = (id: number) => el.querySelector<HTMLElement>('[data-task-id=":' + id + '"] + .task-tree__flag')!
  const toggle = (id: number) => act(async () => flag(id).click())
  const ids = () => [...el.querySelectorAll('[data-group="flagged"] [data-task-id]')].map(t => t.getAttribute('data-task-id'))
  await render(1)
  await toggle(2)
  expect(ids()).toEqual([':2'])
  expect(el.querySelector('.task-tree__parent')?.textContent).toContain('Task 1')
  await toggle(1)
  expect(ids()).toEqual([':1', ':2'])
  expect(el.querySelectorAll('.task-tree [data-task-id]')).toHaveLength(3)
  await toggle(1)
  expect(ids()).toEqual([':2'])
  await toggle(3)
  await act(async () => {
    flag(3).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }))
  })
  expect(ids()).toEqual([':3', ':2'])
  await render(2)
  expect(ids()).toEqual([':3', ':2'])
  await act(async () => {
    const start = new Event('dragstart', { bubbles: true })
    Object.defineProperty(start, 'dataTransfer', { value: { setData: vi.fn() } })
    flag(3).closest('.task-tree__item')!.dispatchEvent(start)
    flag(2).closest('.task-tree__item')!.dispatchEvent(new Event('drop', { bubbles: true }))
  })
  expect(ids()).toEqual([':2', ':3'])
  await toggle(2)
  expect(el.querySelector('[data-group="todo"] .task-tree__children [data-task-id=":2"]')).not.toBeNull()
  rows[2]!.status = 'done'
  await render(3)
  expect(el.querySelector('[data-group="flagged"]')).toBeNull()
  expect(localStorage.getItem(key + '.flagged')).toBe('[]')
  expect(calls.mock.calls.every(([, method]) => method === 'task.list')).toBe(true)
})

it('preserves independent flags from two views sharing the same key', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const views: ReturnType<typeof useTaskFlags>[] = []
  function View({ id }: { id: number }) {
    views[id] = useTaskFlags('audit', [])
    return null
  }
  const root = createRoot(document.createElement('div'))
  onTestFinished(() => {
    act(() => root.unmount())
    localStorage.removeItem('audit.flagged')
    vi.unstubAllGlobals()
  })
  act(() => root.render(<><View id={0} /><View id={1} /></>))
  act(() => views[0]!.toggle(':1'))
  act(() => views[1]!.toggle(':2'))
  expect(JSON.parse(localStorage.getItem('audit.flagged')!)).toEqual([':1', ':2'])
  expect(views[0]!.order).toEqual([':1', ':2'])
  localStorage.setItem('audit.flagged', '[":3"]')
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'audit.flagged' })) })
  expect(views[1]!.order).toEqual([':3'])
})

it('migrates this boot’s flags and retains order across boots only for the same node', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.setItem('boot1.flagged', '[":2",":1"]')
  let flags!: ReturnType<typeof useTaskFlags>
  function View({ boot, node }: { boot: string; node: string }) {
    flags = useTaskFlags(boot, [], node)
    return null
  }
  const root = createRoot(document.createElement('div'))
  onTestFinished(() => {
    act(() => root.unmount())
    localStorage.removeItem('boot1.flagged')
    localStorage.removeItem('harbor.taskFlags.node1')
    vi.unstubAllGlobals()
  })
  act(() => root.render(<View key="one" boot="boot1" node="node1" />))
  expect(flags.order).toEqual([':2', ':1'])
  act(() => root.render(<View key="two" boot="boot2" node="node1" />))
  expect(flags.order).toEqual([':2', ':1'])
  act(() => root.render(<View key="three" boot="boot3" node="node2" />))
  expect(flags.order).toEqual([])
})
