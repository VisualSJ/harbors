import { expect, it } from 'vitest'
import type { SessionRecord, TaskRecord } from '@harbor/contracts'
import { taskState } from '../internal/task-state.js'

it('routes to the exact pending request, then returns to discussion or follow-up', () => {
  const t = {
    status:'in_progress', phase:'discussing', linked:['main'],
    runs:[{kind:'work', start:1, end:2}], author:'user'
  } as TaskRecord
  const session = (status: SessionRecord['status']) => (id:string) =>
    ({sessionId:id, status:'idle', execution: {
      status, sessionId:'child', reason: status === 'error' ? 'failure' : 'worker'
    }} as SessionRecord)
  expect(taskState(t,session('waiting_approval'))).toEqual({signal:'approval',actionSession:'child'})
  expect(taskState(t,session('idle')).signal).toBe('decision')
  t.discussion = 'Which plan?'
  expect(taskState(t,session('waiting_approval')).signal).toBe('decision')
  expect(taskState(t,session('waiting_input')).signal).toBe('decision')
  delete t.discussion
  t.phase = 'tracking'
  expect(taskState(t,session('running')).signal).toBe('worker')
  expect(taskState(t,session('error')).signal).toBe('checkWorker')
  expect(taskState(t,session('idle')).signal).toBe('blocked')
  t.author = 'schedule #1'
  expect(taskState(t,session('idle'))).toEqual({})
})
