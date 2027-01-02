import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createMessageQueues } from '@harbor/core'
import { createQueueHandler } from '../../../../server/rpc-dispatcher/internal/message-queue.js'
import type { DispatcherContext, RpcCallContext } from '../../../../server/rpc-dispatcher/internal/rpc-helpers.js'

function setup() {
  vi.useFakeTimers()
  const db = new DatabaseSync(':memory:')
  const queues = createMessageQueues(db)
  const session = { status: 'running', agentMode: 'structured', pending: false }
  const turn = { seq: 1, outcome: '' }
  const ctx = { deps: { queues, queueTurn: () => ({ ...turn }), sessionService: { getSession: () => session },
    agentSupervisor: { pendingApprovalCount: () => (session.pending ? 1 : 0) } },
    denied: () => undefined } as unknown as DispatcherContext
  const sent: unknown[] = []
  const handler = createQueueHandler(ctx, async (id, params, before) => {
    if (params.interrupt) sent.push('stop')
    else {
      expect(before?.()).toBe(true)
      sent.push(params.content)
      turn.seq++
      turn.outcome = 'completed'
    }
    return { id, result: {} }
  })
  onTestFinished(() => { handler.dispose(); db.close(); vi.useRealTimers() })
  const read = () => queues.get('s')
  const call = (action: string, extra = {}) => handler.handle({ id: 'r',
    params: { sessionId: 's', version: read().version, turn: turn.seq, action, ...extra },
    conn: { transport: 'ws', clientKind: 'frontend' } } as unknown as RpcCallContext)
  return { handler, ctx, call, session, turn, sent, queues, read, db }
}

it('waits for interruption and pending approvals before delivering the priority item and FIFO', async () => {
  const { call, session, turn, sent, read } = setup()
  await call('add', { content: 'a' })
  await call('add', { content: 'b' })
  const id = read().items[1]!.id
  expect((await call('delete', { id, version: 0 })).error).toBeTruthy()
  await call('edit', { id, content: 'B' })
  await call('move', { id, to: 0 })
  await call('insert', { content: 'first' })
  await vi.advanceTimersByTimeAsync(700)
  expect(sent).toEqual(['stop'])
  session.pending = true
  session.status = 'idle'
  turn.outcome = 'interrupted'
  await vi.advanceTimersByTimeAsync(700)
  expect(sent).toEqual(['stop'])
  session.pending = false
  await vi.advanceTimersByTimeAsync(1900)
  expect(sent).toEqual(['stop', 'first', 'B', 'a'])
  expect(read().items).toHaveLength(0)
})

it('does not replay uncertain delivery on restart or suppress a future failure after resume', async () => {
  const { call, session, turn, sent, queues, read, db } = setup()
  await call('add', { content: 'a' })
  const q = read()
  queues.put('s', { ...q, sending: q.items[0]!.id })
  expect(createMessageQueues(db).get('s').paused).toBe('unknown')
  await call('resume')
  session.status = 'idle'
  turn.outcome = 'failed'
  await vi.advanceTimersByTimeAsync(700)
  expect(read().paused).toBe('failed')
  expect(sent).toEqual([])
  await call('delete', { id: q.items[0]!.id })
  expect(read().items).toHaveLength(0)
})

it('pauses once on an unacknowledged error status and allows resuming delivery while send capability remains enabled', async () => {
  const { call, session, turn, sent, read } = setup()
  Object.assign(session, { capabilities: ['rename', 'send', 'configure', 'archive'] })
  await call('add', { content: 'after-error' })
  session.status = 'error'
  turn.outcome = 'failed'
  await vi.advanceTimersByTimeAsync(700)
  expect(read().paused).toBe('failed')
  expect(sent).toEqual([])

  // User acknowledges and resumes the queue on the sendable error session
  expect((await call('resume')).error).toBeUndefined()
  await vi.advanceTimersByTimeAsync(700)
  expect(sent).toEqual(['after-error'])
  expect(read().items).toHaveLength(0)
})

it('waits across repeated stale finishes and sends exactly once when the current turn completes', async () => {
  const { call, session, turn, sent, read } = setup()
  await call('add', { content: 'next' })
  session.status = 'idle'
  Object.assign(turn, { stale: true })
  await vi.advanceTimersByTimeAsync(1900)
  expect(read().paused).toBeUndefined()
  expect(sent).toEqual([])
  Object.assign(turn, { stale: false, outcome: 'completed' })
  await vi.advanceTimersByTimeAsync(1900)
  expect(sent).toEqual(['next'])
  expect(read().items).toHaveLength(0)
})

it.each(['user', 'managed', 'cli', 'worker', 'interrupted', 'revoked', 'busy', 'changed', 'automatic'])(
  'checks live user intent before the adapter runs (%s)', async kind => {
    const { handler, ctx, session, turn, sent } = setup()
    Object.assign(session, { status: 'idle', botId: 'bot', management: 'active',
      ...(kind === 'worker' ? { createdBySessionId: 'parent' } : {}) })
    turn.outcome = kind === 'interrupted' ? 'interrupted' : 'completed'
    const prepareChatResume = vi.fn(() => () => { sent.push('bound'); return true })
    Object.assign(ctx.deps, { tasks: { prepareChatResume }, onTasksChanged: () => sent.push('changed') })
    const conn = { transport: 'ws', clientKind: kind === 'cli' ? 'cli' : 'frontend',
      localAdminSource: true, managedAgent: kind === 'managed',
      recheckAuthorization: () => kind === 'revoked' ? { code: 'UNAUTHORIZED' } : undefined }
    expect(handler.enqueueMessage({ id: 'r', sessionId: 's', content: 'hello', attachments: [],
      clientMessageId: 'm', conn: kind === 'automatic' ? undefined : conn as unknown as RpcCallContext['conn'] }).ok).toBe(true)
    expect(sent).toEqual([])
    if (kind === 'busy') Object.assign(session, { execution: { activeWorkerCount: 1 } })
    if (kind === 'changed') Object.assign(session, { botId: 'another' })
    await vi.advanceTimersByTimeAsync(700)
    expect(sent).toEqual(kind === 'user' ? ['bound', 'changed', 'hello'] : ['hello'])
  }
)
