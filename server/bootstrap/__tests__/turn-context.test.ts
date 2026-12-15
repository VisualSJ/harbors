import { expect, it } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import { taskSnapshot } from '../internal/turn-context.js'

it('refreshes version and feedback, drops stale bindings and bounds history', () => {
  const task = { id: 5, version: 1, title: 'Bits', acceptance: 'inspect', runs: [],
    history: [{ action: 'reject', note: 'include ticket' }] } as unknown as TaskRecord
  expect(taskSnapshot(task)).toContain('include ticket')
  task.version++
  task.history.push(...Array(10).fill({action:'progress', note:'x'.repeat(2000)}))
  expect(taskSnapshot(task)).toContain('"version":2')
  expect(taskSnapshot(task)).not.toContain('include ticket')
  expect(taskSnapshot(task).length).toBeLessThan(1600)
  expect(taskSnapshot(undefined, true)).toContain('Discard')
  expect(taskSnapshot()).toBe('')
})
