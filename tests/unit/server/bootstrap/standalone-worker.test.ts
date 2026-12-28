import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ok, type SessionRecord } from '@harbor/contracts'
import { createEventBus, createSqliteStorage, createWorkerService, type IAgentSupervisor } from '@harbor/core'
import { createBusinessPlugins } from '../../../../server/bootstrap/internal/business-plugins.js'

it('recovers standalone Workers once without any task service installed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-standalone-'))
  const path = join(dir, 'state.db')
  const storage = createSqliteStorage(path)
  const eventBus = createEventBus()
  let workers = createWorkerService(path, eventBus)
  const send = vi.fn<IAgentSupervisor['sendTurn']>(async (_id, _message, options) => {
    expect(options?.beforeSend?.()).toBe(true)
    return ok(undefined)
  })
  const openTasks = vi.fn(() => { throw Error('Task service unavailable') })
  function open() {
    return createBusinessPlugins(
      {
        workers,
        openTasks,
        eventBus,
        hasLiveExecution: () => false,
        queue: {
          path,
          storage,
          send,
          session: (sessionId) =>
            ({
              sessionId,
              status: 'idle',
              management: 'active',
              agentMode: 'structured',
              ...(sessionId === 'p' ? { botId: 'b' } : { createdBySessionId: 'p', createdByBotId: 'b' })
            }) as SessionRecord
        }
      },
      ['bot']
    )
  }
  let host = open()
  onTestFinished(() => {
    host.close()
    workers.close()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  expect(openTasks).not.toHaveBeenCalled()
  expect(() => host.setEnabled('task', true)).toThrow('unavailable')
  expect(openTasks).toHaveBeenCalledOnce()
  expect(host.available('task')).toBe(false)
  expect(host.available('bot')).toBe(true)
  workers.start({
    workerSessionId: 'free',
    parentSessionId: 'p',
    botId: 'b',
    requestId: 'free',
    source: 'bot',
    title: 'free',
    beforeSeq: 0
  })
  const payload = {
    sessionId: 'free',
    workspaceId: 'w',
    timestampMs: 1,
    seq: 1,
    event: { type: 'turn.started' as const, turnId: 'free' }
  }
  storage.appendAgentEvent(payload)
  eventBus.publish({ kind: 'agent', payload })
  const independent = workers.latest('free')!
  host.close()
  workers.close()
  workers = createWorkerService(path, eventBus, true)
  workers.recover(() => 'stopped')
  workers.recover(() => 'stopped')
  host = open()
  host.tick()
  await Promise.resolve()
  host.tick()
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0]?.[2]?.workerNotice).toMatchObject({
    dispatchId: independent.dispatchId,
    outcome: 'failed'
  })
  expect(workers.byParent('p')).toHaveLength(1)
})

it('claims the outbox only after publication and a committed enable, without resending across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-owner-'))
  const path = join(dir, 'test.db')
  const storage = createSqliteStorage(path)
  const eventBus = createEventBus()
  const active = createWorkerService(path, eventBus)
  const dispatch = active.start({
    workerSessionId: 'w',
    parentSessionId: 'p',
    botId: 'b',
    requestId: 'one',
    source: 'bot',
    title: 'fixture',
    beforeSeq: 0
  })
  active.fail(dispatch.dispatchId, 'fixture')
  active.outbox.notify(dispatch, 8, 'failed')
  const owner = createBusinessPlugins({
    workers: active, eventBus, hasLiveExecution: () => false,
    queue: { path, storage, send: vi.fn(), session: () => undefined }
  }, ['bot'])
  try {
    expect(() => owner.setEnabled('bot', false)).toThrow('needs reconciliation')
    expect(active.outbox.transition(dispatch.dispatchId, 8, 'pending', 'sending')).toBe(true)
    expect(() => owner.setEnabled('bot', false)).toThrow('needs reconciliation')
    expect(owner.available('bot')).toBe(true)
  } finally {
    owner.close()
  }
  const db = new DatabaseSync(path)
  const status = () => db.prepare('SELECT status FROM worker_dispatch_notifications').get()?.status
  const workers = createWorkerService(path, eventBus, true)
  const send = vi.fn()
  const recoverWorkers = vi.fn(() => workers.recover())
  const boot = (enabled: boolean) =>
    createBusinessPlugins(
      {
        workers,
        eventBus,
        recoverWorkers,
        hasLiveExecution: () => false,
        queue: { path, storage, send, session: () => undefined }
      },
      enabled ? ['bot'] : []
    )
  let host = boot(true)
  onTestFinished(() => {
    host.close()
    db.close()
    workers.close()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  host.tick()
  expect(() => host.admit('worker.start', {})).toThrow('ownership pending')
  expect(status()).toBe('sending')
  host.close()
  active.close()
  host = boot(false)
  host.claim()
  host.tick()
  expect(() =>
    host.setEnabled('bot', true, () => {
      throw Error('disk full')
    })
  ).toThrow('disk full')
  host.tick()
  expect(status()).toBe('sending')
  expect(recoverWorkers).not.toHaveBeenCalled()
  host.setEnabled('bot', true)
  host.tick()
  host.tick()
  expect(recoverWorkers).toHaveBeenCalledTimes(1)
  expect(status()).toBe('unknown')
  expect(() => host.setEnabled('bot', false)).toThrow('needs reconciliation')
  expect(host.available('bot')).toBe(true)
  expect(send).not.toHaveBeenCalled()
  expect(workers.prior('p', 'one')?.dispatchId).toBe(dispatch.dispatchId)
  expect(workers.byParent('p')).toHaveLength(1)
})
