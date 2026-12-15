import { expect, it } from 'vitest'
import type { SessionRecord, TaskRecord } from '@harbor/contracts'
import { taskState } from '../internal/task-state.js'

it('routes to the exact pending request, then returns to discussion or follow-up', () => {
  const t = {
    status:'in_progress', phase:'discussing', linked:['main'],
    runs:[{kind:'work', start:1, end:2}], author:'user'
  } as TaskRecord
  const worker = {worker:'child', blocked:true, status:'running', count:1, latest:'d', title:'test'} as const
  const session = (status: SessionRecord['status']) => (id:string) =>
    ({sessionId:id,status:id === 'main' ? 'idle' : status} as SessionRecord)
  expect(taskState(t,[worker],session('waiting_approval'))).toEqual({signal:'approval',actionSession:'child'})
  expect(taskState(t,[],session('idle')).signal).toBe('decision')
  t.phase = 'tracking'
  expect(taskState(t,[worker],session('running')).signal).toBe('worker')
  expect(taskState(t,[{...worker,status:'failed',failures:['d']}],session('idle')).signal).toBe('checkWorker')
  expect(taskState(t,[],session('idle')).signal).toBe('blocked')
  t.author = 'schedule #1'
  expect(taskState(t,[],session('idle'))).toEqual({})
})
