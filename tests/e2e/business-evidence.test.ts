import { expect, it, onTestFinished } from 'vitest'
import type { SessionRecord, TaskRecord } from '../../contracts/index.js'
import { createEventBus, createWorkerService, executionEvidence } from '../../core/index.js'

const args = {
  workerSessionId: 'w',
  parentSessionId: 'p',
  botId: 'b',
  source: 'bot' as const,
  requestId: 'one',
  title: 'Review',
  beforeSeq: 0,
  binding: '9/0'
}

it('blocks unhandled failures, accepts a later resolution and excludes unrelated work', () => {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:', bus)
  onTestFinished(() => workers.close())
  const d = workers.start(args)
  workers.fail(d.dispatchId, 'failed')
  const task = { id: 9, history: [] } as unknown as TaskRecord
  expect(workers.taskRuns(executionEvidence(task))[0]?.blocked).toBe(true)
  for (const invalid of [{ time: 0 }, { worker: 'other' }, { dispatch: 'other' }, { note: ' ' }]) {
    task.history.push({
      time: Date.now(), action: 'execution', worker: 'w', dispatch: d.dispatchId,
      note: 'verified mitigation', author: 'b', ...invalid
    })
    expect(workers.taskRuns(executionEvidence(task))[0]?.blocked).toBe(true)
    expect(workers.execution({ sessionId: 'p', status: 'idle' } as SessionRecord, () => 0, executionEvidence(task)).failedWork).toBe(true)
  }
  task.history.push({
    time: Date.now(),
    action: 'execution',
    worker: 'w',
    dispatch: d.dispatchId,
    note: 'verified mitigation',
    author: 'b'
  })
  expect(workers.taskRuns(executionEvidence(task))[0]?.blocked).toBe(false)
  workers.start({ ...args, requestId: 'two', unlinked: true })
  expect(workers.byTask(9)).toHaveLength(1)
  expect(workers.latest('w')?.taskId).toBeNull()
})

it('requires an explicit resolution for the failed dispatch even after unrelated success', () => {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:',bus)
  onTestFinished(()=>workers.close())
  const failure = workers.start(args)
  workers.fail(failure.dispatchId,'migration failed')
  workers.start({...args,requestId:'docs'})
  bus.publish({kind:'agent',payload:{sessionId:'w',workspaceId:'ws',seq:1,timestampMs:1,event:{type:'turn.started',turnId:'docs'}}})
  bus.publish({kind:'agent',payload:{sessionId:'w',workspaceId:'ws',seq:2,timestampMs:2,event:{type:'turn.finished',turnId:'docs',outcome:'completed'}}})
  const task = {id:9,history:[]} as unknown as TaskRecord
  expect(workers.taskRuns(executionEvidence(task))[0]).toMatchObject({status:'completed',blocked:true,failures:[failure.dispatchId]})
})

it('keeps uncertain and unresolved dispatches visible until checked', () => {
  const workers = createWorkerService(':memory:', createEventBus())
  onTestFinished(() => workers.close())
  const task = { id: 9, history: [] } as unknown as TaskRecord
  const state = () => workers.execution({ sessionId: 'p', status: 'idle' } as SessionRecord, () => 0, executionEvidence(task))
  const first = workers.start(args)
  workers.fail(first.dispatchId, 'timeout', true)
  expect(state().reason).toBe('uncertain')
  workers.resolve(first.dispatchId)
  expect(state().status).toBe('idle')
  const second = workers.start({ ...args, requestId: 'two' })
  workers.fail(second.dispatchId, 'failed')
  expect(state().reason).toBe('failure')
  task.history.push({ time: Date.now(), action: 'execution', worker: 'w',
    dispatch: second.dispatchId, note: 'checked', author: 'b' })
  expect(state().status).toBe('idle')
})

it('projects a stable resolution snapshot without passing task history or review content', () => {
  const task = { id: 4, linked: ['p'], history: [
    { action: 'execution', dispatch: 'd', worker: 'w', time: 12, note: 'verified' },
    { action: 'execution', dispatch: 'd', worker: 'w', time: 3, note: 'older' },
    { action: 'accept', dispatch: 'd', worker: 'w', time: 33, note: 'review only' }
  ] } as unknown as TaskRecord
  const facts = executionEvidence(task)
  expect(Object.keys(facts).sort()).toEqual(['id', 'linked', 'resolved'])
  task.linked!.push('another')
  task.history.length = 0
  expect(facts.linked).toEqual(['p'])
  expect(facts.resolved('d', 'w', 12)).toBe(true)
  expect(facts.resolved('d', 'w', 13)).toBe(false)
  expect(facts.resolved('d', 'another', 12)).toBe(false)
  expect(facts.resolved('different', 'w', 12)).toBe(false)
})
