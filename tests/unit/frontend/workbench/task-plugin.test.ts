import { expect, it, vi } from 'vitest'
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { WorkbenchHost } from '../../../../frontend/workbench/internal/host.js'

it('registers and removes the task page without creating a session tab', () => {
  const host = new WorkbenchHost(vi.fn())
  const stop = host.start(taskPlugin)
  expect(host.getSnapshot().owners.map(owner => owner.plugin)).toEqual([taskPlugin])
  expect(host.getSnapshot().instances).toEqual([])
  expect(host.start(taskPlugin)).toBeUndefined()
  stop!()
  expect(host.getSnapshot().owners).toEqual([])
  host.start(taskPlugin)
  expect(host.getSnapshot().owners).toHaveLength(1)
  host.dispose()
})
