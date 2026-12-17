import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ok, type SessionRecord } from '@harbor/contracts'
import {
  createEventBus, createSqliteStorage, createTaskService, createWorkerService,
  type IAgentSupervisor
} from '@harbor/core'
import { createWorkerNotifications } from '../../../../server/bootstrap/internal/worker-notifications.js'

it('holds a Worker report across decision and restart, then drains it once without redispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-task-worker-'))
  const path = join(dir, 'state.db')
  const start = vi.fn()
  const resume = vi.fn()
  const send = vi.fn<IAgentSupervisor['sendTurn']>(async (_id, _text, options) => {
    expect(options?.beforeSend?.()).toBe(true)
    return ok(undefined)
  })
  function open() {
    const eventBus = createEventBus()
    const storage = createSqliteStorage(path)
    const tasks = createTaskService(path, {
      start, send: resume, inspect: vi.fn(), release: vi.fn()
    })
    const workers = createWorkerService(path, eventBus)
    const session = (sessionId: string): SessionRecord => ({
      sessionId, workspaceId: 'repo', cwd: dir, title: sessionId, agentMode: 'structured',
      agentKind: 'codex', management: 'active', status: 'idle', cols: 80, rows: 24,
      createdAtMs: 1, updatedAtMs: 1,
      ...(sessionId === 'parent' ? { botId: 'bot' } : { createdBySessionId: 'parent', createdByBotId: 'bot' })
    })
    const queue = createWorkerNotifications({
      path, eventBus, workers, storage, session, send, task: id => tasks.notificationReady(id)
    })
    return {
      tasks, workers, eventBus,
      async tick() {
        queue.tick()
        await Promise.resolve()
      },
      close() {
        queue.close()
        workers.close()
        tasks.close()
        storage.close()
      }
    }
  }
  let f = open()
  onTestFinished(() => {
    f.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const session = 'parent'
  const { id } = f.tasks.command({ action: 'track', session, fields: { bot: 'bot', title: 'Review' } })
  const { dispatchId } = f.workers.start({
    workerSessionId: 'worker', parentSessionId: session, botId: 'bot', source: 'bot',
    requestId: 'original', beforeSeq: 0, title: 'Check', binding: f.tasks.notificationState(session).binding
  })
  const q = f.tasks.command({ action: 'update', session, id, event: 'question', note: 'Proceed?' })
  const base = { sessionId: 'worker', workspaceId: 'repo', timestampMs: 10 }
  f.eventBus.publish({ kind: 'agent', payload: {
    ...base, seq: 1, event: { type: 'turn.started', turnId: 't' }
  } })
  f.eventBus.publish({ kind: 'agent', payload: {
    ...base, seq: 2, event: { type: 'turn.finished', turnId: 't', outcome: 'completed' }
  } })
  await f.tick()
  f.close()
  f = open()
  await f.tick()
  expect(send).not.toHaveBeenCalled()
  expect(f.workers.outbox.due()).toMatchObject([{ dispatchId, seq: 2 }])
  expect(f.tasks.readOnly(session)).toBe(true)
  expect(f.tasks.command({ action: 'answer', id, version: q.version, note: 'Yes' }).phase).toBe('queued')
  // The original report may drain while a new assignment is still forbidden.
  expect(f.tasks.readOnly(session)).toBe(true)
  await f.tick()
  await f.tick()
  f.close()
  f = open()
  await f.tick()
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith(session, expect.any(String), expect.objectContaining({
    workerNotice: expect.objectContaining({ dispatchId, seq: 2, outcome: 'completed' })
  }))
  expect(f.workers.byParent(session).map(d => d.dispatchId)).toEqual([dispatchId])
  expect(f.workers.outbox.due()).toEqual([])
  expect(start).not.toHaveBeenCalled()
  expect(resume).not.toHaveBeenCalled()
})
