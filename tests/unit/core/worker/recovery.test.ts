import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { AgentEvent, SessionRecord } from '@harbor/contracts'
import { createEventBus } from '../../../../core/event-bus/index.js'
import { createWorkerService } from '../../../../core/worker/index.js'

const args = {
  workerSessionId: 'w',
  parentSessionId: 'p',
  botId: 'b',
  source: 'bot' as const,
  requestId: 'one',
  title: 'Review',
  beforeSeq: 0
}

it('reconciles a committed result once, closes dead restart dispatches as daemon_restart failed and never invents another prompt', () => {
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
  const first = workers.start({ ...args, taskId: 'task', cycleRunId: 'cycle' })
  const second = workers.start({ ...args, workerSessionId: 'w2', requestId: 'two' })
  workers.close()
  const append = db.prepare("INSERT INTO agent_events VALUES('w',?,?,?)")
  append.run(1, 10, JSON.stringify({ type: 'turn.started', turnId: 'turn' }))
  append.run(2, 20, JSON.stringify({ type: 'turn.finished', turnId: 'turn', outcome: 'completed' }))
  workers = createWorkerService(path, bus)
  expect(workers.get(first.dispatchId)).toMatchObject({ status: 'completed', endSeq: 2, taskId: 'task', cycleRunId: 'cycle' })
  expect(workers.get(second.dispatchId)).toMatchObject({
    status: 'failed',
    failureReason: 'daemon_restart'
  })
  expect(workers.get(second.dispatchId)?.finishedAtMs).toEqual(expect.any(Number))
  expect(workers.outbox.due()).toHaveLength(2)
  expect(workers.context('p')).toContain(first.dispatchId)
  db.exec("UPDATE sessions SET workspace_id=CASE session_id WHEN 'w' THEN 'project' ELSE '__harbor_bots__' END")
  const childContext = workers.context('p', true)
  expect(childContext).toContain(first.dispatchId)
  expect(childContext).not.toContain(second.dispatchId)
  workers.outbox.transition(first.dispatchId, 2, 'pending', 'sending')
  workers.outbox.consume(second.dispatchId, Number.MAX_SAFE_INTEGER)
  workers.close()
  workers = createWorkerService(path, bus, true)
  workers.recover(() => 'unknown')
  expect(workers.outbox.due()).toHaveLength(0)
  expect(workers.byParent('p')).toHaveLength(2)
  expect(workers.archiveBlocker('p')).toContain('pending')
  workers.outbox.consume(first.dispatchId, 2)
  expect(workers.archiveBlocker('p')).toBeUndefined()
})

it('suppresses late reports after owner interruption without suppressing later assignments', () => {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:', bus)
  onTestFinished(()=>workers.close())
  const emit = (sessionId:string,seq:number,event:import('@harbor/contracts').AgentEvent) =>
    bus.publish({kind:'agent',payload:{sessionId,seq,event,timestampMs:Date.now(),workspaceId:'ws'}})
  workers.start(args)
  emit('w',1,{type:'turn.started',turnId:'old'})
  emit('p',2,{type:'turn.finished',turnId:'owner',outcome:'interrupted'})
  emit('w',3,{type:'turn.finished',turnId:'old',outcome:'completed'})
  expect(workers.outbox.due()).toEqual([])
  const fresh = workers.start({...args,requestId:'new',beforeSeq:3})
  emit('w',4,{type:'turn.started',turnId:'next'})
  emit('w',5,{type:'turn.finished',turnId:'next',outcome:'completed'})
  expect(workers.outbox.due()).toMatchObject([{dispatchId:fresh.dispatchId}])
})

it('keeps attached Workers running and reports interrupted task work to its owner only once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-restart-'))
  const path = join(dir, 'state.db')
  const db = new DatabaseSync(path)
  const bus = createEventBus()
  const workers = createWorkerService(path, bus, true)
  onTestFinished(() => {
    workers.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.exec('CREATE TABLE agent_events(session_id TEXT,seq INTEGER,timestamp_ms INTEGER,event_json TEXT)')
  const append = db.prepare('INSERT INTO agent_events VALUES(?,?,?,?)')
  for (const worker of ['live', 'stopped']) {
    workers.start({ ...args, workerSessionId: worker, requestId: worker })
    append.run(worker, 1, 10, JSON.stringify({ type: 'turn.started', turnId: worker }))
  }
  append.run('stopped', 2, 20, JSON.stringify({
    type: 'session.status', status: 'dormant', reason: 'Daemon restarted; session hibernated'
  }))
  workers.recover(d => d.workerSessionId === 'live' ? 'live' : 'stopped')
  workers.recover(() => 'live')
  expect(workers.latest('live')?.status).toBe('running')
  const dispatchId = workers.latest('stopped')!.dispatchId
  expect(workers.latest('stopped')).toMatchObject({ status: 'failed', endSeq: 2 })
  expect(workers.outbox.due()).toHaveLength(1)
  workers.outbox.transition(dispatchId, 2, 'pending', 'unknown')
  append.run('p', 3, 30, JSON.stringify({ type: 'turn.started', workerNotice: { dispatchId, seq: 2 } }))
  workers.recover(() => 'live')
  expect(db.prepare('SELECT status FROM worker_dispatch_notifications WHERE dispatch_id=?')
    .get(dispatchId)?.status).toBe('sent')
  expect(workers.outbox.due()).toHaveLength(0)
})

it('stays active across parallel Workers, hibernation, delivery and a parent turn', async () => {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:', bus)
  onTestFinished(() => workers.close())
  const changes: string[] = []
  workers.onChange(id => changes.push(id))
  const state = (status: SessionRecord['status'] = 'idle') =>
    workers.execution({ sessionId: 'p', status } as SessionRecord, () => 0)
  const emit = (sessionId: string, seq: number, event: AgentEvent) =>
    bus.publish({ kind: 'agent', payload: { sessionId, seq, event, timestampMs: Date.now(), workspaceId: 'ws' } })
  const a = workers.start(args)
  const b = workers.start({ ...args, workerSessionId: 'w2', requestId: 'two' })
  await Promise.resolve()
  expect(changes).toEqual(['p'])
  expect(state('dormant').status).toBe('running')
  for (const id of ['w', 'w2']) emit(id, 1, { type: 'turn.started', turnId: id })
  emit('w', 2, { type: 'session.status', status: 'waiting_input' })
  emit('w2', 2, { type: 'session.status', status: 'waiting_approval' })
  expect(state()).toMatchObject({ status: 'waiting_approval', sessionId: 'w2', pendingApprovalCount: 1 })
  emit('w2', 3, { type: 'turn.finished', turnId: 'w2', outcome: 'completed' })
  expect(state()).toMatchObject({ status: 'waiting_input', sessionId: 'w' })
  workers.outbox.consume(b.dispatchId, 3)
  emit('w', 3, { type: 'turn.finished', turnId: 'w', outcome: 'completed' })
  expect(state()).toMatchObject({ status: 'running', reason: 'report' })
  workers.outbox.transition(a.dispatchId, 3, 'pending', 'sending')
  expect(state().status).toBe('running')
  workers.outbox.transition(a.dispatchId, 3, 'sending', 'unknown')
  expect(state().reason).toBe('uncertain')
  workers.outbox.consume(a.dispatchId, 3)
  expect(state('running').status).toBe('running')
  expect(state().status).toBe('idle')
})

it.each(['missing', 'wrong-parent', 'wrong-dispatch', 'wrong-seq', 'exact'])(
  'keeps a live claim intact until takeover and checks the durable receipt (%s)', (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-claim-'))
    const path = join(dir, 'state.db')
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE agent_events(session_id TEXT,seq INTEGER,timestamp_ms INTEGER,event_json TEXT)')
    const owner = createWorkerService(path, createEventBus())
    const { dispatchId } = owner.start(args)
    owner.fail(dispatchId, 'fixture')
    owner.outbox.notify(owner.get(dispatchId)!, 7, 'failed')
    expect(owner.outbox.transition(dispatchId, 7, 'pending', 'sending')).toBe(true)
    const status = () => db.prepare('SELECT status FROM worker_dispatch_notifications').get()?.status
    const standby = createWorkerService(path, createEventBus(), true)
    onTestFinished(() => {
      standby.close()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    })
    expect(status()).toBe('sending')
    expect(() => owner.assertIdle()).toThrow()
    if (kind !== 'missing') {
      db.prepare('INSERT INTO agent_events VALUES(?,?,?,?)').run(
        kind === 'wrong-parent' ? 'other' : 'p', 88, 10, JSON.stringify({
          type: 'turn.started', workerNotice: {
            dispatchId: kind === 'wrong-dispatch' ? 'other' : dispatchId,
            seq: kind === 'wrong-seq' ? 8 : 7
          }
        }))
    }
    owner.close()
    standby.recover()
    standby.recover()
    expect(status()).toBe(kind === 'exact' ? 'sent' : 'unknown')
    expect(standby.outbox.due()).toEqual([])
    expect(standby.byParent('p')).toHaveLength(1)
  }
)

it('preserves the request key and current owner turn through restart and ignores earlier interruption', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-request-'))
  const path = join(dir, 'state.db')
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE agent_events(session_id TEXT,seq INTEGER,timestamp_ms INTEGER,event_json TEXT)')
  const bus = createEventBus()
  let workers = createWorkerService(path, bus)
  onTestFinished(() => {
    workers.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const dispatch = workers.start(args)
  workers.fail(dispatch.dispatchId, 'test', false, 8)
  workers.outbox.notify(dispatch, 8, 'failed')
  workers.close()
  workers = createWorkerService(path, bus, false, () => ({ seq: 9, id: 'E2' }))
  expect(workers.prior('p', args.requestId)?.dispatchId).toBe(dispatch.dispatchId)
  expect(() => workers.start({ ...args, workerSessionId: 'second' })).toThrow()
  expect(workers.byParent('p')).toHaveLength(1)
  bus.publish({ kind: 'agent', payload: { sessionId: 'p', workspaceId: 'ws', seq: 10, timestampMs: 20,
    event: { type: 'turn.finished', turnId: 'E1', outcome: 'interrupted' } } })
  expect(workers.outbox.due()).toMatchObject([{ dispatchId: dispatch.dispatchId, seq: 8 }])
})

it('defers failed notifications without losing the attempt count', () => {
  const workers = createWorkerService(':memory:', createEventBus())
  onTestFinished(() => workers.close())
  const dispatch = workers.start(args)
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  workers.outbox.notify(dispatch, 1, 'failed')
  expect(workers.outbox.transition(dispatch.dispatchId, 1, 'pending', 'pending', 60000)).toBe(true)
  expect(workers.outbox.due()).toEqual([])
  vi.advanceTimersByTime(60000)
  expect(workers.outbox.due()).toMatchObject([{ dispatchId: dispatch.dispatchId, attempts: 1 }])
})

it('retains a pending remote follow-up across restart and reports its verified result once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-remote-recovery-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.db')
  const db = new DatabaseSync(path)
  onTestFinished(() => db.close())
  db.exec('CREATE TABLE agent_events(session_id TEXT,seq INTEGER,timestamp_ms INTEGER,event_json TEXT)')
  const bus = createEventBus()
  const workerSessionId = '@' + 'a'.repeat(64) + '/child'
  const first = createWorkerService(path, bus)
  const follow = { ...args, workerSessionId, requestId: 'follow', beforeSeq: 12 }
  let dispatchId: string
  try {
    const initial = first.start({ ...args, workerSessionId })
    first.syncRemote(initial.dispatchId, { status: 'completed', endSeq: 12 })
    first.outbox.consume(initial.dispatchId, 12)
    dispatchId = first.start(follow).dispatchId
  } finally {
    first.close()
  }
  const restored = createWorkerService(path, bus)
  onTestFinished(() => restored.close())
  expect(restored.prior('p', 'follow')).toMatchObject({ dispatchId, status: 'uncertain', beforeSeq: 12 })
  expect(restored.outbox.due()).toEqual([])
  expect(() => restored.start(follow)).toThrow('unfinished')
  restored.syncRemote(dispatchId, { status: 'completed', endSeq: 17 })
  restored.syncRemote(dispatchId, { status: 'completed', endSeq: 17 })
  expect(restored.outbox.due()).toMatchObject([{ dispatchId, seq: 17 }])
})

it('does not write synthetic endSeq on remote sync without summary and advances beforeSeq cleanly', () => {
  const workers = createWorkerService(':memory:', createEventBus())
  onTestFinished(() => workers.close())
  const workerSessionId = '@' + 'b'.repeat(64) + '/child'
  const first = workers.start({ ...args, workerSessionId, requestId: 'first', beforeSeq: 0 })
  const failed = workers.syncRemote(first.dispatchId, {
    status: 'failed',
    errorMessage: 'remote error before events'
  })
  expect(failed).toMatchObject({ status: 'failed', endSeq: null })
  // Outbox still receives a monotonic notification seq and can be consumed cleanly.
  expect(workers.outbox.due()).toMatchObject([{ dispatchId: first.dispatchId, seq: 2, outcome: 'failed' }])
  workers.outbox.consume(first.dispatchId, Number.MAX_SAFE_INTEGER)
  expect(workers.outbox.due()).toEqual([])

  const second = workers.start({ ...args, workerSessionId, requestId: 'second', beforeSeq: 10 })
  const advanced = workers.syncRemote(second.dispatchId, { status: 'running', beforeSeq: 13 })
  expect(advanced).toMatchObject({ status: 'running', beforeSeq: 13 })
  // Never regress beforeSeq if a smaller value arrives later.
  const kept = workers.syncRemote(second.dispatchId, { status: 'running', beforeSeq: 9 })
  expect(kept).toMatchObject({ beforeSeq: 13 })
  const done = workers.syncRemote(second.dispatchId, { status: 'completed', endSeq: 15 })
  expect(done).toMatchObject({ status: 'completed', beforeSeq: 13, endSeq: 15 })
  expect(workers.outbox.due()).toMatchObject([{ dispatchId: second.dispatchId, seq: 15, outcome: 'completed' }])
})

it('recovers dead Workers across pending, tool.started, and approval.requested as daemon_restart failed and matches batch receipts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-restart-states-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.db')
  const db = new DatabaseSync(path)
  onTestFinished(() => db.close())
  db.exec('CREATE TABLE agent_events(session_id TEXT,seq INTEGER,timestamp_ms INTEGER,event_json TEXT)')
  const append = db.prepare('INSERT INTO agent_events VALUES(?,?,?,?)')

  const bus = createEventBus()
  const before = createWorkerService(path, bus)
  const dPending = before.start({ ...args, workerSessionId: 'w_pending', requestId: 'r_pending' })
  const dTool = before.start({ ...args, workerSessionId: 'w_tool', requestId: 'r_tool' })
  const dAppr = before.start({ ...args, workerSessionId: 'w_appr', requestId: 'r_appr' })
  before.close()

  append.run('w_tool', 1, 10, JSON.stringify({ type: 'turn.started', turnId: 't_tool' }))
  append.run(
    'w_tool',
    2,
    20,
    JSON.stringify({ type: 'tool.started', turnId: 't_tool', toolCallId: 'tc1', toolName: 'bash', input: {} })
  )
  append.run('w_appr', 1, 10, JSON.stringify({ type: 'turn.started', turnId: 't_appr' }))
  append.run(
    'w_appr',
    2,
    20,
    JSON.stringify({
      type: 'approval.requested',
      turnId: 't_appr',
      requestId: 'req1',
      action: 'write',
      title: 'Edit',
      detail: {}
    })
  )

  const after = createWorkerService(path, createEventBus())
  let afterClosed = false
  onTestFinished(() => {
    if (!afterClosed) after.close()
  })
  for (const id of [dPending.dispatchId, dTool.dispatchId, dAppr.dispatchId]) {
    expect(after.get(id)).toMatchObject({
      status: 'failed',
      failureReason: 'daemon_restart'
    })
    expect(after.get(id)?.finishedAtMs).toEqual(expect.any(Number))
  }
  const due = after.outbox.due()
  expect(due).toHaveLength(3)

  // Verify coalesced batch receipt recovery in outbox.recover()
  for (const item of due) {
    expect(after.outbox.transition(item.dispatchId, item.seq, 'pending', 'sending')).toBe(true)
  }
  append.run(
    'p',
    99,
    300,
    JSON.stringify({
      type: 'turn.started',
      turnId: 'batch_turn',
      workerNotice: {
        worker: 'w_pending',
        dispatchId: due[0]!.dispatchId,
        seq: due[0]!.seq,
        outcome: 'failed',
        title: 'Review',
        batch: due.map((it) => ({
          worker: 'w',
          dispatchId: it.dispatchId,
          seq: it.seq,
          outcome: it.outcome,
          title: 'Review'
        }))
      }
    })
  )
  afterClosed = true
  after.close()

  const third = createWorkerService(path, createEventBus())
  onTestFinished(() => third.close())
  expect(third.outbox.due()).toEqual([])
  const statuses = db
    .prepare('SELECT status FROM worker_dispatch_notifications ORDER BY rowid')
    .all()
    .map((r) => r.status)
  expect(statuses).toEqual(['sent', 'sent', 'sent'])
})

it('recovers a single offline stop without silencing its sibling or trusting a late completion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-stop-'))
  const path = join(dir, 'state.db')
  const bus = createEventBus()
  let workers = createWorkerService(path, bus)
  onTestFinished(() => {
    workers.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const host = '@' + 'b'.repeat(64) + '/'
  const first = workers.start({ ...args, workerSessionId: host + 'first' })
  const second = workers.start({ ...args, workerSessionId: host + 'second', requestId: 'two' })
  workers.requestRemoteStop(first.dispatchId)
  workers.close()
  workers = createWorkerService(path, bus)
  workers.syncRemote(first.dispatchId, { status: 'completed', endSeq: 9 })
  expect(workers.pendingStop(workers.get(first.dispatchId)!)).toBe(true)
  workers.syncRemote(second.dispatchId, { status: 'completed', endSeq: 2 })
  expect(workers.get(second.dispatchId)?.status).toBe('completed')
  workers.syncRemote(first.dispatchId, { status: 'interrupted' })
  expect(workers.outbox.due().map(n => n.outcome).sort()).toEqual(['completed', 'interrupted'])
})

it('retires only the interrupted child’s notifications within a shared parent session', () => {
  const workers = createWorkerService(':memory:', createEventBus())
  onTestFinished(() => workers.close())
  const first = workers.start({ ...args, taskId: 'first' })
  const other = workers.start({ ...args, workerSessionId: 'w2', requestId: 'two', taskId: 'other' })
  for (const dispatch of [first, other]) workers.outbox.notify(dispatch, 1, 'failed')
  expect(workers.outbox.due()).toHaveLength(2)
  workers.interruptTask('first')
  expect(workers.outbox.isSilenced(first.dispatchId)).toBe(true)
  expect(workers.outbox.isSilenced(other.dispatchId)).toBe(false)
  expect(workers.outbox.due()).toMatchObject([{ dispatchId: other.dispatchId }])
  expect(workers.open('w2')?.dispatchId).toBe(other.dispatchId)
})
