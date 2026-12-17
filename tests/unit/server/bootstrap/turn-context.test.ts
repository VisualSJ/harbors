import { expect, it } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import { taskGuidance, taskSnapshot } from '@harbor/core'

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

it('scopes delivery guidance to linked work and marks incomplete criteria', () => {
  expect(taskGuidance(false)).not.toContain('--event criteria')
  expect(taskGuidance(true)).toContain('--event criteria')
  expect(taskGuidance(true)).toContain('Before submitting')
  const task = { acceptance: 'x'.repeat(601), runs: [], history: [] } as unknown as TaskRecord
  expect(taskSnapshot(task)).toContain('"acceptanceTruncated":true')
})
