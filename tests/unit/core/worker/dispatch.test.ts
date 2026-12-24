import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { createEventBus } from '../../../../core/event-bus/index.js'
import { createWorkerService } from '../../../../core/worker/index.js'
import type { AgentEvent } from '@harbor/contracts'

it('reserves before synchronous events and chains only one active assignment per worker', () => {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:', bus)
  const input = {
    workerSessionId: 'w',
    parentSessionId: 'p',
    botId: 'b',
    title: 'test',
    requestId: '1',
    source: 'bot' as const,
    beforeSeq: 0
  }
  const emit = (seq: number, event: AgentEvent) =>
    bus.publish({
      kind: 'agent',
      payload: {
        sessionId: 'w',
        workspaceId: 'repo',
        timestampMs: seq,
        event,
        seq
      }
    })
  try {
    let previous: string | null = null
    for (let i = 0; i < 10; i++) {
      const args = { ...input, requestId: String(i), beforeSeq: i * 3 }
      const d = workers.start(args)
      expect(workers.prior('p', args.requestId)?.dispatchId).toBe(d.dispatchId)
      expect(d.previousDispatchId).toBe(previous)
      expect(() => workers.start({ ...input, requestId: 'other' })).toThrow('unfinished')
      emit(i * 3 + 1, { type: 'turn.started', turnId: String(i) })
      emit(i * 3 + 2, { type: 'turn.finished', turnId: 'other', outcome: 'completed' })
      expect(workers.open('w')?.status).toBe('running')
      emit(i * 3 + 3, { type: 'turn.finished', turnId: String(i), outcome: 'completed' })
      expect(workers.get(d.dispatchId)?.status).toBe('completed')
      previous = d.dispatchId
    }
    expect(workers.byParent('p')).toHaveLength(10)
  } finally {
    workers.close()
  }
})

it('keeps unconsumed reports across follow-ups and claims each event once', () => {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:', bus)
  try {
    for (let i = 0; i < 2; i++) {
      workers.start({
        workerSessionId: 'w',
        parentSessionId: 'p',
        botId: 'b',
        title: 'test',
        requestId: String(i),
        source: 'bot',
        beforeSeq: i * 2
      })
      const base = { sessionId: 'w', workspaceId: 'repo', timestampMs: 10 }
      bus.publish({
        kind: 'agent',
        payload: { ...base, seq: i * 2 + 1, event: { type: 'turn.started', turnId: String(i) } }
      })
      bus.publish({
        kind: 'agent',
        payload: {
          ...base,
          seq: i * 2 + 2,
          event: { type: 'turn.finished', turnId: String(i), outcome: 'completed' }
        }
      })
    }
    expect(workers.outbox.due().map((item) => item.seq)).toEqual([2, 4])
    workers.acknowledge('w', 'other', 2)
    expect(workers.outbox.due()).toHaveLength(2)
    workers.acknowledge('w', 'p', 2)
    const item = workers.outbox.due()[0]!
    expect(item.seq).toBe(4)
    expect(workers.outbox.transition(item.dispatchId, 4, 'pending', 'sending')).toBe(true)
    expect(workers.outbox.transition(item.dispatchId, 4, 'pending', 'sending')).toBe(false)
    expect(workers.outbox.due()).toHaveLength(0)
  } finally {
    workers.close()
  }
})

it('counts active slots per conversation, Bot and daemon, including uncertain work', () => {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:', bus)
  let n = 0
  const start = (botId: string, parentSessionId: string) =>
    workers.start({
      botId,
      parentSessionId,
      workerSessionId: 'w' + ++n,
      source: 'bot',
      requestId: String(n),
      title: 'work',
      beforeSeq: 0
    })
  try {
    const first = start('a', '1')
    workers.fail(first.dispatchId, 'lost', true)
    expect(workers.archiveBlocker('1')).toContain(first.dispatchId)
    start('a', '1')
    start('a', '1')
    expect(() => start('a', '1')).toThrow('concurrency')
    start('a', '2')
    start('a', '2')
    expect(() => start('a', '2')).toThrow('concurrency')
    for (let i = 0; i < 5; i++) start('b', String(10 + i))
    expect(() => start('c', '9')).toThrow('concurrency')
    expect(workers.resolve(first.dispatchId)).toBe(true)
    expect(start('c', '9').status).toBe('pending')
  } finally {
    workers.close()
  }
})

it('ignores late interruption and approval facts from E1 while E2 owns the conversation', () => {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:', bus)
  const emit = (sessionId: string, seq: number, event: AgentEvent) =>
    bus.publish({ kind: 'agent', payload: { sessionId, workspaceId: 'test', seq, timestampMs: seq, event } })
  try {
    emit('p', 1, { type: 'turn.started', turnId: 'E1' })
    emit('p', 2, { type: 'turn.started', turnId: 'E2' })
    const { dispatchId } = workers.start({ workerSessionId: 'w', parentSessionId: 'p', botId: 'b',
      title: 'new', requestId: 'new', source: 'bot', beforeSeq: 3 })
    emit('w', 4, { type: 'turn.started', turnId: 'new' })
    emit('p', 3, { type: 'turn.finished', turnId: 'E1', outcome: 'interrupted' })
    emit('w', 5, { type: 'approval.requested', turnId: 'old', requestId: 'previous',
      title: 'prior', action: 'test', detail: {} })
    expect(workers.get(dispatchId)?.status).toBe('running')
    emit('w', 6, { type: 'turn.finished', turnId: 'new', outcome: 'completed' })
    emit('w', 6, { type: 'turn.finished', turnId: 'new', outcome: 'completed' })
    expect(workers.outbox.due()).toMatchObject([{ dispatchId, seq: 6 }])
  } finally { workers.close() }
})

it.each(['failed', 'completed'] as const)('delivers remote %s after a waiting notice without a new cursor', (status) => {
  const workers = createWorkerService(':memory:', createEventBus())
  try {
    const d = workers.start({
      workerSessionId: '@remote/w', parentSessionId: 'p', botId: 'b',
      title: 'remote', requestId: '1', source: 'bot', beforeSeq: 12
    })
    workers.syncRemote(d.dispatchId, { status: 'waiting_input' })
    const wait = workers.outbox.due()[0]!
    expect(wait.outcome).toBe('waiting_input')
    workers.outbox.consume(d.dispatchId, wait.seq)
    workers.syncRemote(d.dispatchId, { status: 'uncertain' })
    workers.syncRemote(d.dispatchId, { status })
    workers.syncRemote(d.dispatchId, { status })
    expect(workers.outbox.due()).toMatchObject([{ outcome: status, seq: wait.seq + 1 }])
  } finally {
    workers.close()
  }
})

it('handles manual intervention three-state closure: follow-up continues, pure interrupt notifies parent, idle chat stays silent', () => {
  const bus = createEventBus()
  let queued = false
  let queuedInterrupt = false
  const workers = createWorkerService(
    ':memory:',
    bus,
    false,
    undefined,
    (_sid, _seq, outcome) => (outcome === 'completed' ? queued : queuedInterrupt)
  )
  const emit = (seq: number, event: AgentEvent) =>
    bus.publish({
      kind: 'agent',
      payload: { sessionId: 'w', workspaceId: 'repo', timestampMs: seq, seq, event }
    })
  try {
    // 1a. Queued follow-up on completed keeps dispatch open until final turn completes
    const d1 = workers.start({
      workerSessionId: 'w',
      parentSessionId: 'p',
      botId: 'b',
      title: 'follow-up test',
      requestId: 'r1',
      source: 'bot',
      beforeSeq: 0
    })
    emit(1, { type: 'turn.started', turnId: 't1' })
    queued = true
    emit(2, { type: 'turn.finished', turnId: 't1', outcome: 'completed' })
    expect(workers.open('w')?.dispatchId).toBe(d1.dispatchId)
    expect(workers.outbox.due()).toHaveLength(0)

    // 1b. Interrupt & Send keeps dispatch open for the replacement turn
    queued = false
    emit(3, { type: 'turn.started', turnId: 't2' })
    const clearFlag = workers.expectInterruptFollowUp('w')
    emit(4, { type: 'turn.finished', turnId: 't2', outcome: 'interrupted' })
    clearFlag()
    expect(workers.open('w')?.dispatchId).toBe(d1.dispatchId)
    expect(workers.outbox.due()).toHaveLength(0)

    // Final turn completes -> dispatch finishes and notifies parent once
    emit(5, { type: 'turn.started', turnId: 't3' })
    emit(6, { type: 'turn.finished', turnId: 't3', outcome: 'completed' })
    expect(workers.get(d1.dispatchId)?.status).toBe('completed')
    expect(workers.outbox.due()).toMatchObject([{ dispatchId: d1.dispatchId, seq: 6, outcome: 'completed' }])
    workers.outbox.consume(d1.dispatchId, 6)

    // 3. Post-completion manual chat does NOT wake parent Bot
    emit(7, { type: 'turn.started', turnId: 'manual' })
    emit(8, { type: 'turn.finished', turnId: 'manual', outcome: 'completed' })
    expect(workers.outbox.due()).toHaveLength(0)

    // 1c. Queue insert interrupt keeps dispatch open
    const d2 = workers.start({
      workerSessionId: 'w',
      parentSessionId: 'p',
      botId: 'b',
      title: 'interrupt insert',
      requestId: 'r2',
      source: 'bot',
      beforeSeq: 8
    })
    emit(9, { type: 'turn.started', turnId: 't4' })
    queuedInterrupt = true
    emit(10, { type: 'turn.finished', turnId: 't4', outcome: 'interrupted' })
    expect(workers.open('w')?.dispatchId).toBe(d2.dispatchId)
    expect(workers.outbox.due()).toHaveLength(0)

    // 2. Pure manual interrupt closes dispatch as interrupted and notifies parent Bot
    queuedInterrupt = false
    emit(11, { type: 'turn.started', turnId: 't5' })
    emit(12, { type: 'turn.finished', turnId: 't5', outcome: 'interrupted' })
    expect(workers.get(d2.dispatchId)?.status).toBe('interrupted')
    expect(workers.outbox.due()).toMatchObject([{ dispatchId: d2.dispatchId, seq: 12, outcome: 'interrupted' }])
  } finally {
    workers.close()
  }
})

it('projects effectiveStatus across post-failure manual recovery (running -> completed -> second failed) without mutating audit rows or waking parent Bot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harbor-worker-recovery-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'state.db')
  const seedDb = new DatabaseSync(dbPath)
  seedDb.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      agent_kind TEXT,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      resumable INTEGER NOT NULL DEFAULT 1,
      created_by_session_id TEXT,
      management TEXT NOT NULL DEFAULT 'active',
      agent_mode TEXT NOT NULL DEFAULT 'structured',
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE agent_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      timestamp_ms INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
  `)
  seedDb
    .prepare(
      `INSERT INTO sessions (session_id, workspace_id, agent_kind, title, status, resumable, created_by_session_id, updated_at_ms)
       VALUES ('w', 'ws_1', 'codex', 'Worker Fix', 'running', 1, 'p', 100)`
    )
    .run()
  const insertEvent = (seq: number, event: AgentEvent) => {
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare(
        'INSERT INTO agent_events (session_id, seq, timestamp_ms, event_json) VALUES (?, ?, ?, ?)'
      ).run('w', seq, seq * 10, JSON.stringify(event))
    } finally {
      db.close()
    }
  }
  const updateRuntime = (status: string, updatedAtMs: number) => {
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare('UPDATE sessions SET status=?, updated_at_ms=? WHERE session_id=?').run(
        status,
        updatedAtMs,
        'w'
      )
    } finally {
      db.close()
    }
  }
  seedDb.close()

  const bus = createEventBus()
  const workers = createWorkerService(dbPath, bus)
  const publish = (seq: number, event: AgentEvent) => {
    insertEvent(seq, event)
    bus.publish({
      kind: 'agent',
      payload: { sessionId: 'w', workspaceId: 'ws_1', seq, timestampMs: seq * 10, event }
    })
  }
  try {
    const d = workers.start({
      workerSessionId: 'w',
      parentSessionId: 'p',
      botId: 'bot_1',
      title: 'Fix release gate',
      requestId: 'req_fail_1',
      source: 'bot',
      beforeSeq: 0
    })
    publish(1, { type: 'turn.started', turnId: 't_dispatch' })
    updateRuntime('error', 200)
    publish(2, {
      type: 'turn.finished',
      turnId: 't_dispatch',
      outcome: 'failed',
      errorMessage: 'quota exceeded'
    })

    expect(workers.get(d.dispatchId)?.status).toBe('failed')
    expect(workers.outbox.due()).toHaveLength(1)
    workers.outbox.consume(d.dispatchId, 2)
    expect(workers.effectiveStatus('w', 'error')).toBe('failed')
    expect(workers.context('p')).toContain('"status":"failed"')

    // 1) User manually resumes Worker: live status becomes running -> effectiveStatus projects running
    updateRuntime('running', 300)
    publish(3, { type: 'turn.started', turnId: 't_manual_1' })
    expect(workers.effectiveStatus('w', 'running')).toBe('running')
    expect(workers.latest('w')?.status).toBe('failed')
    expect(workers.outbox.due()).toEqual([])

    // 2) Manual turn finishes in SQLite BEFORE agent event fires on eventBus (event-bridge commit order)
    insertEvent(4, { type: 'turn.finished', turnId: 't_manual_1', outcome: 'completed' })
    updateRuntime('idle', 400)
    expect(workers.effectiveStatus('w', 'idle')).toBe('completed')
    bus.publish({
      kind: 'agent',
      payload: {
        sessionId: 'w',
        workspaceId: 'ws_1',
        seq: 4,
        timestampMs: 40,
        event: { type: 'turn.finished', turnId: 't_manual_1', outcome: 'completed' }
      }
    })
    expect(workers.effectiveStatus('w', 'idle')).toBe('completed')
    expect(workers.context('p')).toContain('"status":"completed"')
    expect(workers.context('p')).not.toContain('"status":"failed"')
    // Audit row & outbox remain strictly untouched
    expect(workers.latest('w')).toMatchObject({
      dispatchId: d.dispatchId,
      status: 'failed',
      endSeq: 2
    })
    expect(workers.outbox.due()).toEqual([])

    // 3) Persisted recovery survives daemon restart
    const restarted = createWorkerService(dbPath, createEventBus())
    try {
      expect(restarted.effectiveStatus('w', 'dormant')).toBe('completed')
      expect(restarted.context('p')).toContain('"status":"completed"')
    } finally {
      restarted.close()
    }

    // 4) A subsequent manual turn that fails reverts effectiveStatus back to failed
    updateRuntime('running', 500)
    publish(5, { type: 'turn.started', turnId: 't_manual_2' })
    expect(workers.effectiveStatus('w', 'running')).toBe('running')
    updateRuntime('error', 600)
    publish(6, {
      type: 'turn.finished',
      turnId: 't_manual_2',
      outcome: 'failed',
      errorMessage: 'broken again'
    })
    expect(workers.effectiveStatus('w', 'error')).toBe('failed')
    expect(workers.context('p')).toContain('"status":"failed"')
    expect(workers.outbox.due()).toEqual([])
  } finally {
    workers.close()
  }
})
