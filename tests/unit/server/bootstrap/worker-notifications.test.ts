import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createEventBus } from '@harbor/core'
import { ok, type AgentEvent, type AgentEventEnvelope, type SessionRecord } from '@harbor/contracts'
import { createWorkerNotifications } from '../../../../server/bootstrap/internal/worker-notifications.js'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-notify-'))
  const eventBus = createEventBus()
  const sessions = new Map<string, SessionRecord>()
  const events: AgentEventEnvelope[] = []
  let isPaused = false
  const send = vi.fn(async (_parent: string, _message: string) => ok(undefined))
  function session(id: string, status: SessionRecord['status']) {
    sessions.set(id, {
      sessionId: id,
      status,
      management: 'active',
      agentMode: 'structured',
      ...(id === 'rd' ? { botId: 'owner', resumable: true } : { createdBySessionId: 'rd', createdByBotId: 'owner' })
    } as SessionRecord)
  }
  session('rd', 'idle')
  function open() {
    return createWorkerNotifications({
      path: join(dir, 'queue.db'),
      eventBus,
      paused: () => isPaused,
      session: (id) => sessions.get(id),
      send,
      storage: {
        latestAgentEvent: (id, type, through = Infinity) =>
          events.findLast((e) => e.sessionId === id && (!type || e.event.type === type) && e.seq <= through)
      }
    })
  }
  let queue = open()
  onTestFinished(() => {
    queue.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function emit(id: string, event: AgentEvent) {
    const payload = { sessionId: id, workspaceId: 'repo', event, seq: events.length + 1, timestampMs: Date.now() }
    events.push(payload)
    eventBus.publish({ kind: 'agent', payload })
    return payload.seq
  }
  function start(id = 'w') {
    session(id, 'running')
    const seq = emit(id, { type: 'turn.started', turnId: id })
    queue.watch(id, 'rd', seq - 1)
  }
  function finish(id = 'w', outcome: 'completed' | 'interrupted' | 'failed' = 'completed') {
    session(id, 'idle')
    return emit(id, { type: 'turn.finished', turnId: id, outcome })
  }
  return {
    send,
    session,
    emit,
    start,
    finish,
    get queue() {
      return queue
    },
    async tick() {
      queue.tick()
      await Promise.resolve()
      await Promise.resolve()
    },
    restart() {
      queue.close()
      queue = open()
    },
    pause(value: boolean) {
      isPaused = value
    }
  }
}

it('defers while busy, waiting for approval or paused by an open interaction, and resumes once', async () => {
  const f = setup()
  f.session('rd', 'running')
  f.start()
  f.finish()
  await f.tick()
  f.restart()
  f.session('rd', 'waiting_approval')
  await f.tick()
  expect(f.send).not.toHaveBeenCalled()
  f.session('rd', 'dormant')
  f.pause(true)
  await f.tick()
  expect(f.send).not.toHaveBeenCalled()
  f.pause(false)
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.send).toHaveBeenCalledTimes(1)
  expect(f.send).toHaveBeenCalledWith('rd', expect.stringContaining('completed'), expect.anything())
})

it('serializes concurrent results, ignores interrupted work and only accepts owner acknowledgements', async () => {
  const f = setup()
  for (const id of ['one', 'two', 'read', 'stop']) f.start(id)
  f.queue.acknowledge('one', 'other', f.finish('one', 'failed'))
  f.finish('two')
  f.queue.acknowledge('read', 'rd', f.finish('read'))
  f.finish('stop', 'interrupted')
  await f.tick()
  expect(f.send).toHaveBeenCalledTimes(1)
  await f.tick()
  await f.tick()
  expect(f.send).toHaveBeenCalledTimes(2)
  expect(f.send.mock.calls[0]?.[1]).toContain('failed')
  expect(f.send.mock.calls[1]?.[1]).toContain('two')
})

it('reports input requests once, leaves approvals to users, then reports the final outcome', async () => {
  const f = setup()
  f.start()
  f.emit('w', { type: 'session.status', status: 'waiting_approval' })
  await f.tick()
  expect(f.send).not.toHaveBeenCalled()
  f.session('w', 'waiting_input')
  f.emit('w', { type: 'session.status', status: 'waiting_input' })
  await f.tick()
  f.restart()
  await f.tick()
  expect(f.send).toHaveBeenCalledTimes(1)
  f.finish()
  await f.tick()
  expect(f.send).toHaveBeenCalledTimes(2)
})

it('drops notifications on explicit interruption of the parent', async () => {
  const f = setup()
  f.start()
  f.finish()
  f.finish('rd', 'interrupted')
  await f.tick()
  expect(f.send).not.toHaveBeenCalled()
})

it('ignores a late completion from an earlier turn in a legacy watch', async () => {
  const f = setup()
  f.start()
  f.emit('w', { type: 'turn.finished', turnId: 'earlier', outcome: 'completed' })
  await f.tick()
  expect(f.send).not.toHaveBeenCalled()
  f.finish()
  await f.tick()
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('does not acknowledge a stale finish or let it hide the assigned turn result', async () => {
  const f = setup()
  f.start()
  const stale = { type: 'turn.finished', turnId: 'old', outcome: 'failed' } as const
  f.queue.acknowledge('w', 'rd', f.emit('w', stale))
  await f.tick()
  expect(f.send).not.toHaveBeenCalled()
  f.finish()
  f.emit('w', stale)
  f.restart()
  await f.tick()
  expect(f.send).toHaveBeenCalledTimes(1)
})
