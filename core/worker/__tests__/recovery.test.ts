import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import { createEventBus } from '../../event-bus/index.js'
import { createWorkerService } from '../index.js'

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

it('reconciles a committed result once, retains uncertain sends and never invents another prompt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-dispatch-'))
  const path = join(dir, 'state.db')
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE agent_events(session_id TEXT,seq INTEGER,timestamp_ms INTEGER,event_json TEXT);
    CREATE TABLE sessions(session_id TEXT,management TEXT,created_by_session_id TEXT DEFAULT 'p',
      workspace_id TEXT,agent_mode TEXT DEFAULT 'structured',agent_kind TEXT,title TEXT,status TEXT,resumable INTEGER,updated_at_ms INTEGER);
    INSERT INTO sessions(session_id,management) VALUES('w','active'),('w2','active');`)
  const bus = createEventBus()
  let workers = createWorkerService(path, bus)
  onTestFinished(() => {
    workers.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const first = workers.start(args)
  const second = workers.start({ ...args, workerSessionId: 'w2', requestId: 'two' })
  workers.close()
  const append = db.prepare("INSERT INTO agent_events VALUES('w',?,?,?)")
  append.run(1, 10, JSON.stringify({ type: 'turn.started', turnId: 'turn' }))
  append.run(2, 20, JSON.stringify({ type: 'turn.finished', turnId: 'turn', outcome: 'completed' }))
  workers = createWorkerService(path, bus)
  expect(workers.get(first.dispatchId)).toMatchObject({ status: 'completed', endSeq: 2 })
  expect(workers.get(second.dispatchId)?.status).toBe('uncertain')
  expect(workers.outbox.due()).toHaveLength(1)
  expect(workers.context('p', '9/0')).toContain(first.dispatchId)
  workers.outbox.transition(first.dispatchId, 2, 'pending', 'sending')
  workers.close()
  workers = createWorkerService(path, bus)
  expect(workers.outbox.due()).toHaveLength(0)
  expect(workers.byParent('p')).toHaveLength(2)
  expect(workers.resolve(second.dispatchId)).toBe(true)
  expect(workers.archiveBlocker('p')).toContain('pending')
  workers.outbox.consume(first.dispatchId, 2)
  expect(workers.archiveBlocker('p')).toBeUndefined()
})

it('blocks unhandled failures, accepts a later resolution and excludes unrelated work', () => {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:', bus)
  onTestFinished(() => workers.close())
  const d = workers.start(args)
  workers.fail(d.dispatchId, 'failed')
  const task = { id: 9, history: [] } as unknown as TaskRecord
  expect(workers.taskRuns(task)[0]?.blocked).toBe(true)
  task.history.push({
    time: Date.now(),
    action: 'execution',
    worker: 'w',
    note: 'verified mitigation',
    author: 'b'
  })
  expect(workers.taskRuns(task)[0]?.blocked).toBe(false)
  workers.start({ ...args, requestId: 'two', unlinked: true })
  expect(workers.byTask(9)).toHaveLength(1)
  expect(workers.latest('w')?.taskId).toBeNull()
})
