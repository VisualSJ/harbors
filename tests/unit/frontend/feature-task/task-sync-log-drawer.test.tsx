// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ok, type TaskUnmergePreview } from '@harbor/contracts'
import { tasks } from '../../../../frontend/state-tasks/index.js'
import { TaskSyncLogDrawer } from '../../../../frontend/feature-task/internal/TaskSyncLogDrawer.js'

const batch = {
  batchId: 'batch-a', peerNodeId: 'peer-b', peerNameSnapshot: 'Fixture',
  appliedAtMs: 1, insertedCount: 1, updatedCount: 0, cycleFixes: []
}
const preview: TaskUnmergePreview = {
  batchIds: [batch.batchId], peerNodeIds: [batch.peerNodeId],
  purelyIntroduced: [], updatedExisting: [], activeLocalSessions: ['session-a', 'session-b'],
  dirtyLocally: [{
    taskUid: 'local-edit', originNodeId: batch.peerNodeId, title: 'Draft',
    sessionIds: ['session-a'], category: 'dirty_locally'
  }]
}

async function renderLog() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  })
  const syncLog = vi.spyOn(tasks, 'syncLog').mockResolvedValue(ok({
    nodeId: 'local', batches: [batch], clockDrifts: [],
    peers: [{ peerNodeId: 'other', enabled: true, versionVector: {}, updatedAtMs: 1 }]
  }))
  const inspect = vi.spyOn(tasks, 'unmergePreview').mockResolvedValue(ok(preview))
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const execute = vi.spyOn(tasks, 'unmerge').mockImplementation(async () => {
    await pending
    return ok({ purgedTasks: 0, restoredTasks: 0, keptDirtyTasks: 0, stoppedSessions: [], disabledPeers: [] })
  })
  const onRolledBack = vi.fn()
  await act(async () => root.render(
    <TaskSyncLogDrawer open onClose={() => {}} onRolledBack={onRolledBack} />
  ))
  const open = (index: number) => act(async () => document.querySelectorAll<HTMLElement>(
    '.task-sync-log__actions v-button'
  )[index]!.click())
  const boxes = () => [...document.querySelectorAll<HTMLElementTagNameMap['v-checkbox']>(
    'dialog[open] .task-sync-log__check v-checkbox'
  )]
  const choices = () => boxes().map(box => box.checked)
  const click = (button: HTMLElement) => act(async () => button.click())
  return { syncLog, inspect, execute, onRolledBack, finish, open, click, boxes, choices }
}

it('associates both explicit labels, cancels without a command and resets choices for the peer', async () => {
  const { open, click, inspect, boxes, choices, execute, finish, onRolledBack, syncLog } = await renderLog()
  await open(0)
  expect(inspect).toHaveBeenCalledExactlyOnceWith({ batchId: 'batch-a' })
  expect(choices()).toEqual([true, false])
  const ids = boxes().map(box => box.id)
  expect(new Set(ids).size).toBe(2)
  for (const box of boxes()) {
    expect(box.id).toBeTruthy()
    expect(box.closest('label')).toBeNull()
    const label = box.parentElement!.querySelector('label')!
    expect(label.htmlFor).toBe(box.id)
    expect(label.textContent).toMatch(/保留|停止|Keep|stop/)
    expect(document.getElementById(label.htmlFor)).toBe(box)
    await click(box)
  }
  expect(choices()).toEqual([false, true])
  const dialog = boxes()[0]!.closest('dialog')!
  expect(dialog.querySelector('[role="alert"]')?.textContent).toMatch(/其他已开启|other peers/)
  await click(dialog.querySelector<HTMLElement>('.hb-modal__footer .hb-btn--ghost')!)
  expect(execute).not.toHaveBeenCalled()
  expect(onRolledBack).not.toHaveBeenCalled()
  await open(1)
  expect(inspect).toHaveBeenLastCalledWith({ fromNodeId: 'peer-b' })
  expect(choices()).toEqual([true, false])
  await click(boxes()[1]!)
  expect(choices()).toEqual([true, true])
  const confirm = boxes()[0]!.closest('dialog')!.querySelector<HTMLElement>('.hb-btn--danger')!
  await click(confirm)
  expect(execute).toHaveBeenCalledExactlyOnceWith({
    fromNodeId: 'peer-b', keepDirty: true, stopSessions: true
  })
  expect(boxes().map(box => box.disabled)).toEqual([true, true])
  await click(boxes()[0]!)
  await click(confirm)
  expect(choices()).toEqual([true, true])
  expect(execute).toHaveBeenCalledTimes(1)
  expect(onRolledBack).not.toHaveBeenCalled()
  await act(async () => finish())
  expect(onRolledBack).toHaveBeenCalledTimes(1)
  expect(syncLog).toHaveBeenCalledTimes(2)
})

it('keeps the hidden stop option false and sends the batch id only after confirmation', async () => {
  const { open, inspect, boxes, choices, click, execute, finish } = await renderLog()
  inspect.mockResolvedValueOnce(ok({ ...preview, activeLocalSessions: [] }))
  await open(0)
  expect(choices()).toEqual([true])
  await click(boxes()[0]!)
  expect(execute).not.toHaveBeenCalled()
  await click(boxes()[0]!.closest('dialog')!.querySelector<HTMLElement>('.hb-btn--danger')!)
  expect(execute).toHaveBeenCalledExactlyOnceWith({
    batchId: 'batch-a', keepDirty: false, stopSessions: false
  })
  await act(async () => finish())
})
