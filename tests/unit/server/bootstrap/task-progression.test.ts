import { join } from 'node:path'
import { legacyStart } from '../../../e2e/legacy-chat-fixture.js'
import { effectiveTaskOwner } from '@harbor/core'
import { expect, it, vi } from 'vitest'
import { ok, type WorkerDispatch } from '@harbor/contracts'
import { projectWork } from '../../../../server/rpc-dispatcher/internal/worker-task.js'
import { fixture } from './business-fixture.js'

type Tasks = ReturnType<typeof fixture>['tasks']
const actor = { kind: 'managed_session', sessionId: 'p', botId: 'b' } as const
function storeSession(f: ReturnType<typeof fixture>) {
  f.storage.upsertSession({
    sessionId: 'p', workspaceId: 'w', cwd: f.dir, title: 'test', status: 'idle', botId: 'b',
    management: 'active', agentMode: 'structured', agentKind: 'generic', cols: 80, rows: 24,
    createdAtMs: 1, updatedAtMs: 1
  })
}

function assign(tasks: Tasks, title = 'root', parent?: string) {
  const { id } = tasks.command({ action: 'create', fields: { title, parent: parent ?? null, assigneeBotId: 'b' } })
  const started = tasks.command({ action: 'start', id })
  return tasks.linkSession(id, started.version, 'p')!
}

it('merges requests while busy, checks versions at send, and does not poll or replay after restart', async () => {
  const f = fixture(['task', 'bot'])
  const { tasks, send } = f
  const { id } = assign(tasks)
  tasks.command({ action: 'comment', id, note: 'silent' })
  await Promise.resolve()
  expect(send).not.toHaveBeenCalled()
  const request = { action: 'comment', id, note: 'issue', attention: 'request' } as const
  send.mockResolvedValue(ok(undefined))
  storeSession(f)
  const start = { sessionId: 'p', workspaceId: 'w', timestampMs: 1, seq: 1,
    event: { type: 'turn.started', turnId: 'busy' } } as const
  f.storage.commitAgentEvent(start)
  tasks.command(request)
  tasks.command(request)
  await Promise.resolve()
  expect(send).not.toHaveBeenCalled()
  const finish = { ...start, seq: 2, event: { type: 'turn.finished', turnId: 'busy', outcome: 'completed' } } as const
  f.storage.commitAgentEvent(finish)
  f.eventBus.publish({ kind: 'agent', payload: finish })
  await Promise.resolve()
  expect(send).toHaveBeenCalledTimes(1)
  expect(tasks.progress.batches()[0]?.notices).toHaveLength(1)
  tasks.command({ action: 'pauseTask', id })
  expect(send.mock.calls[0]![2]!.beforeSend!()).toBe(false)
  f.shutdown()
  const g = fixture(['task', 'bot'], undefined, f.dir)
  await Promise.resolve()
  expect(g.send).not.toHaveBeenCalled()
  g.send.mockImplementation(async (_, __, opts) => {
    expect(opts?.beforeSend?.()).toBe(true)
    return ok(undefined)
  })
  g.tasks.command({ action: 'resumeTask', id })
  await Promise.resolve()
  await Promise.resolve()
  expect(g.send).toHaveBeenCalledTimes(1)
  expect(g.tasks.progress.batches()).toEqual([])
  g.shutdown()
  const h = fixture(['task', 'bot'], undefined, f.dir)
  await Promise.resolve()
  expect(h.send).not.toHaveBeenCalled()
})

it('sends one compact next-step notice after acceptance and never advances from chat alone', async () => {
  const f = fixture(['task', 'bot'])
  const { tasks, send } = f
  storeSession(f)
  const root = assign(tasks)
  const first = tasks.command({ action: 'create', fields: { title: 'first', parent: root.id } }, actor)
  const next = tasks.command({ action: 'create', fields: {
    title: 'second', parent: root.id, depends: [first.id], assigneeBotId: 'b'
  } }, actor)
  tasks.command({ action: 'start', id: first.id, inlineParent: true }, actor)
  tasks.command({ action: 'comment', id: first.id, note: 'done' }, actor)
  await Promise.resolve()
  expect(send).not.toHaveBeenCalled()
  expect(tasks.list().find(t => t.id === first.id)?.status).toBe('in_progress')
  send.mockImplementation(async (_, __, opts) => {
    expect(opts?.beforeSend?.()).toBe(true)
    return ok(undefined)
  })
  tasks.command({ action: 'submitReview', id: first.id, note: 'private evidence' }, actor)
  tasks.command({ action: 'complete', id: first.id }, actor)
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  const prompt = send.mock.calls[0]![1]
  expect(prompt).toContain('Check next candidates individually: ' + next.id)
  expect(prompt).not.toContain('private evidence')
  expect(tasks.progress.batches()).toEqual([])
  expect(tasks.readyForBot()).toEqual([])
  tasks.command({ action: 'start', id: next.id }, actor)
  expect(tasks.readyForBot().map(t => t.id)).toEqual([next.id])
})

it('routes child review and dependency changes without starting ready work or permitting self authorization', () => {
  const { tasks } = fixture(['task'])
  const { id } = assign(tasks)
  const child = tasks.command({ action: 'create', fields: { title: 'child', parent: id } }, actor)
  const sibling = tasks.command({ action: 'create', fields: {
    title: 'next', parent: id, depends: [child.id], assigneeBotId: 'b'
  } }, actor)
  const submit = { action: 'submitReview', id, note: 'tests' } as const
  expect(() => tasks.command(submit, actor)).toThrow('子任务')
  tasks.command({ action: 'start', id: child.id }, actor)
  tasks.command({ ...submit, id: child.id }, actor)
  expect(tasks.progress.batches()[0]?.notices.map(n => n.kind)).toContain('review')
  expect(() => tasks.command({ action: 'start', id: sibling.id }, actor)).toThrow('依赖')
  tasks.command({ action: 'complete', id: child.id }, actor)
  expect(tasks.progress.batches()[0]?.notices.map(n => n.kind)).toContain('dependency')
  expect(tasks.readyForBot()).toEqual([])
  tasks.command({ action: 'cancel', id: sibling.id }, actor)
  const review = tasks.command(submit, actor)
  const grant = { action: 'comment', id, note: 'delegate', version: review.version, finalReview: 'delegate' } as const
  expect(() => tasks.command(grant, actor)).toThrow()
  expect(() => tasks.command({ action: 'complete', id }, actor)).toThrow()
  const delegated = tasks.command(grant)
  expect(delegated.finalReviewDelegated).toBe(true)
  expect(tasks.progress.batches()[0]?.notices.map(n => n.kind)).toEqual(['final'])
  tasks.command({ ...grant, version: delegated.version, finalReview: 'revoke' })
  expect(() => tasks.command({ action: 'complete', id }, actor)).toThrow()
  const returned = tasks.command({ action: 'returnReview', id, note: 'fix' })
  expect(returned.launchSessionId).toBe('p')
  expect(tasks.progress.batches()[0]?.notices.map(n => n.kind)).toContain('return')
  const again = tasks.command(submit, actor)
  tasks.command({ ...grant, version: again.version })
  expect(tasks.command({ action: 'complete', id }, actor).status).toBe('done')
})

it.each(['pauseTask', 'submitReview'] as const)('keeps project work reserved through %s', action => {
  const { tasks } = fixture(['task'])
  const { id } = assign(tasks)
  tasks.command({ action, id, note: 'hold' })
  const deps = { tasks } as Parameters<typeof projectWork>[0]
  expect(projectWork(deps, 'p').conflict()).toContain('暂停')
  expect(projectWork(deps, 'other').conflict({ taskId: id, finishedAtMs: 1 } as WorkerDispatch)).toContain('占用')
})

it('fences queued child launches and cascades cancellation while preserving independent holds', () => {
  const { tasks } = fixture(['task'])
  const { id } = assign(tasks)
  const child = tasks.command({ action: 'create', fields: { title: 'child', parent: id, assigneeBotId: 'b' } }, actor)
  const launch = tasks.command({ action: 'start', id: child.id }, actor)
  expect(tasks.readyForBot()).toHaveLength(1)
  const stop = vi.fn()
  tasks.progress.subscribe(stop)
  tasks.command({ action: 'pauseTask', id })
  expect(stop).toHaveBeenCalledWith(['p'])
  expect(tasks.readyForBot()).toEqual([])
  expect(tasks.linkSession(child.id, launch.version, 'late')).toBeUndefined()
  tasks.command({ action: 'pauseTask', id: child.id })
  tasks.command({ action: 'resumeTask', id })
  expect(tasks.readyForBot()).toEqual([])
  tasks.command({ action: 'cancel', id })
  expect(tasks.list().every(t => t.status === 'cancelled')).toBe(true)
  expect(tasks.progress.batches()).toEqual([])
})

it.each(['interrupted', 'running', 'completed'] as const)('checks %s turns before upgrading old starts', async outcome => {
  const f = fixture(['task', 'bot'])
  storeSession(f)
  const { id } = f.tasks.command({ action: 'create', fields: { title: 'old', assigneeBotId: 'b', sessionIds: ['p'] } })
  f.tasks.command({ action: 'take', id })
  const base = { sessionId: 'p', workspaceId: 'w', timestampMs: 1 }
  f.storage.commitAgentEvent({ ...base, seq: 1, event: { type: 'turn.started', turnId: 'active' } })
  if (outcome !== 'running') f.storage.commitAgentEvent({ ...base, seq: 2,
    event: { type: 'turn.finished', turnId: 'active', outcome } })
  f.shutdown()
  legacyStart(join(f.dir, 'state.db'), id)
  const g = fixture(['task', 'bot'], undefined, f.dir)
  await Promise.resolve()
  expect(g.tasks.list()[0]?.launchSessionId).toBe(outcome === 'completed' ? 'p' : undefined)
  expect(g.send).not.toHaveBeenCalled()
})

it('checks the latest actual turn across restart and ignores a late finish after user interruption', async () => {
  const f = fixture(['task', 'bot'])
  const { id } = assign(f.tasks)
  storeSession(f)
  const base = { sessionId: 'p', workspaceId: 'w', timestampMs: 1 }
  f.storage.commitAgentEvent({ ...base, seq: 1, event: { type: 'turn.started', turnId: 'active' } })
  f.storage.commitAgentEvent({ ...base, seq: 2, event: { type: 'turn.finished', turnId: 'active', outcome: 'interrupted' } })
  f.storage.commitAgentEvent({ ...base, seq: 3, event: { type: 'turn.finished', turnId: 'old', outcome: 'completed' } })
  f.tasks.command({ action: 'comment', id, note: 'please check', attention: 'blocked' })
  f.shutdown()
  const g = fixture(['task', 'bot'], undefined, f.dir)
  await Promise.resolve()
  expect(g.send).not.toHaveBeenCalled()
  expect(g.tasks.progress.batches()[0]?.notices[0]?.kind).toBe('blocked')
})

it('invalidates an in-flight notification and stale authority when the user transfers the task', () => {
  const { tasks } = fixture(['task'])
  const { id } = assign(tasks)
  tasks.command({ action: 'comment', id, note: 'check', attention: 'request' })
  const batch = tasks.progress.batches()[0]!
  const linked = tasks.command({ action: 'link', id, sessionId: 'new' })
  const cmd = { action: 'start', id, sessionId: 'new' } as const
  const reserved = tasks.command({ ...cmd, version: linked.version,
    delivery: { phase: 'reserve', id: 'move', handoffFrom: 'p' } })
  expect(tasks.progress.claim(batch)).toBe(false)
  tasks.command({ ...cmd, version: reserved.version, delivery: { phase: 'confirm', id: 'move' } })
  expect(tasks.progress.claim(batch)).toBe(false)
  expect(() => tasks.command({ action: 'cancel', id }, actor)).toThrow()
})

it('never replays an uncertain send after a crash between claim and receipt', async () => {
  const f = fixture(['task'])
  const { id } = assign(f.tasks)
  f.tasks.command({ action: 'comment', id, note: 'check', attention: 'request' })
  const batch = f.tasks.progress.batches()[0]!
  expect(f.tasks.progress.claim(batch)).toBe(true)
  expect(f.tasks.progress.claim(batch)).toBe(false)
  f.shutdown()
  const g = fixture(['task', 'bot'], undefined, f.dir)
  await Promise.resolve()
  expect(g.send).not.toHaveBeenCalled()
  expect(g.tasks.progress.batches()).toEqual([])
})

it('blocks new wakes until the exact uncertain receipt is verified, even after a restart', async () => {
  const f = fixture(['task'])
  const { id } = assign(f.tasks)
  const request = { action: 'comment', id, note: 'check', attention: 'request' } as const
  f.tasks.command(request)
  expect(f.tasks.progress.claim(f.tasks.progress.batches()[0]!, 'wake-1')).toBe(true)
  f.tasks.command(request)
  f.tasks.progress.sent('p', 'older-wake')
  expect(f.tasks.progress.batches()).toEqual([])
  expect(f.tasks.list()[0]?.wakeUncertain).toBe(true)
  storeSession(f)
  f.storage.commitAgentEvent({ sessionId: 'p', workspaceId: 'w', seq: 1, timestampMs: 1,
    event: { type: 'turn.started', turnId: 'turn', clientMessageId: 'wake-1' } })
  f.shutdown()
  const g = fixture(['task', 'bot'], undefined, f.dir)
  await Promise.resolve()
  expect(g.tasks.list()[0]?.wakeUncertain).toBeUndefined()
  expect(g.tasks.progress.batches()).toHaveLength(1)
  expect(g.send).not.toHaveBeenCalled()
})

it('keeps a manual interruption through ancestor pause and resume without stopping a sibling', () => {
  const { tasks } = fixture(['task'])
  const root = assign(tasks)
  const children = ['first', 'second'].map(title => {
    const { id } = tasks.command({ action: 'create', fields: { title, parent: root.id, assigneeBotId: 'b' } })
    const started = tasks.command({ action: 'start', id })
    return tasks.linkSession(id, started.version, title)!
  })
  const id = children[0]!.id
  tasks.interruptSession('first')
  for (const child of children) tasks.command({ action: 'comment', id: child.id, note: 'event', attention: 'request' })
  expect(tasks.progress.batches().map(b => b.owner).sort()).toEqual(['p', 'second'])
  tasks.command({ action: 'pauseTask', id: root.id })
  tasks.command({ action: 'resumeTask', id: root.id })
  const held = tasks.list().find(t => t.id === id)!
  expect(held.manualHold).toBe(true)
  expect(() => tasks.command({ action: 'start', newSession: true, id, version: held.version })).toThrow('核实')
  expect(() => tasks.command({ action: 'comment', verifyExecution: true, id, version: held.version }, actor)).toThrow()
  tasks.command({ action: 'comment', verifyExecution: true, note: 'verified', id, version: held.version })
  expect(tasks.list().find(t => t.id === id)?.manualHold).toBeUndefined()
})

it('stops an uncertain remote launch by its reservation before probing or retrying', async () => {
  const peer = 'a'.repeat(64)
  let online = false
  const stopRemote = vi.fn(async () => {})
  const probeRemoteConversation = vi.fn()
  const { tasks, host } = fixture(['task', 'bot'], {
    hasBot: () => false, isSessionRunning: () => false, startConversation: vi.fn(),
    isPeerOnline: () => online, stopRemote, probeRemoteConversation
  })
  const bot = '@' + peer + '/bot'
  const { id } = tasks.command({ action: 'create', fields: { title: 'remote', assigneeBotId: bot } })
  const started = tasks.command({ action: 'start', id })
  tasks.reserveRemoteLaunch(id, started.activeLaunchId!, bot, '@' + peer + '/session')
  const stopped = tasks.command({ action: 'cancel', id }, { kind: 'user', pairedWorkbench: true })
  expect(stopped.stopPending).toBe(true)
  tasks.acknowledgeStop(id, 'wrong')
  host.tick()
  expect(stopRemote).not.toHaveBeenCalled()
  online = true
  host.tick()
  await vi.waitFor(() => expect(tasks.list()[0]?.stopPending).toBeUndefined())
  expect(stopRemote).toHaveBeenCalledWith(peer, 'session')
  expect(probeRemoteConversation).not.toHaveBeenCalled()
  expect(tasks.linkSession(id, started.version, 'late')).toBeUndefined()
})

it('inherits only explicit active chains, re-routes on handoff and retains separate delivery history', () => {
  const f = fixture(['task'])
  const { tasks } = f
  const root = assign(tasks)
  function inline(parent: string) {
    const { id } = tasks.command({ action: 'create', fields: { title: 'small', parent, assigneeBotId: 'b' } }, actor)
    return tasks.command({ action: 'start', id, inlineParent: true }, actor)
  }
  const first = inline(root.id)
  const child = inline(first.id)
  expect(child.launchSessionId).toBeUndefined()
  expect(child.sessionIds).toEqual([])
  expect(tasks.readyForBot()).toEqual([])
  expect(effectiveTaskOwner(tasks.list(), child)).toBe('p')
  expect(effectiveTaskOwner([{ ...first, parent: child.id }, child], child)).toBeUndefined()
  expect(effectiveTaskOwner([child, first], child)).toBeUndefined()
  expect(effectiveTaskOwner([{ ...root, status: 'paused' }, first, child], child)).toBeUndefined()
  expect(tasks.progress.batches()).toEqual([])
  tasks.command({ action: 'comment', id: child.id, attention: 'request', note: 'check' })
  const old = tasks.progress.batches()[0]!
  expect(old.notices).toHaveLength(1)
  const link = tasks.command({ action: 'link', id: root.id, sessionId: 'next' })
  const start = { action: 'start', id: root.id, sessionId: 'next' } as const
  const reservation = tasks.command({ ...start, version: link.version,
    delivery: { phase: 'reserve', id: 'move', handoffFrom: 'p' } })
  expect(effectiveTaskOwner(tasks.list(), child)).toBeUndefined()
  tasks.command({ ...start, version: reservation.version, delivery: { phase: 'confirm', id: 'move' } })
  expect(tasks.progress.claim(old)).toBe(false)
  expect(effectiveTaskOwner(tasks.list(), child)).toBe('next')
  expect(tasks.progress.batches().map(b => b.owner)).toEqual(['next'])
  const next = { ...actor, sessionId: 'next' }
  const submit = { action: 'submitReview', id: child.id, note: 'proof' } as const
  expect(() => tasks.command(submit, actor)).toThrow()
  tasks.command(submit, next)
  tasks.command({ action: 'returnReview', id: child.id, note: 'revise' }, next)
  expect(tasks.progress.batches()[0]?.notices).toContainEqual(expect.objectContaining({ kind: 'return', source: child.id }))
  tasks.command(submit, next)
  tasks.command({ action: 'complete', id: child.id }, next)
  expect(tasks.list().find(t => t.id === first.id)?.status).toBe('in_progress')
  f.shutdown()
  const restarted = fixture(['task'], undefined, f.dir).tasks
  const done = restarted.list().find(t => t.id === child.id)!
  expect(done.inlineParent).toBe(true)
  expect(done.history.filter(h => h.action === 'submitReview')).toHaveLength(2)
  expect(restarted.readyForBot()).toEqual([])
})

it.each(['pauseTask', 'cancel'] as const)('isolates %s to the inline task worker', action => {
  const stopExecution = vi.fn(async () => {})
  const { tasks, workers, host, send } = fixture(['task', 'bot'], {
    stopExecution, hasBot: () => true, isSessionRunning: () => false, startConversation: async () => null
  })
  send.mockResolvedValue(ok(undefined))
  const root = assign(tasks)
  const ids = ['one', 'two'].map(title => {
    const { id } = tasks.command({ action: 'create', fields: { title, parent: root.id } })
    tasks.command({ action: 'start', id, inlineParent: true })
    workers.start({ parentSessionId: 'p', botId: 'b', workerSessionId: title, title, source: 'bot',
      beforeSeq: 0, requestId: title, taskId: id })
    return id
  })
  tasks.command({ action, id: ids[0] })
  host.tick()
  expect(stopExecution).not.toHaveBeenCalled()
  expect(workers.latest('one')?.status).toBe('interrupted')
  expect(workers.latest('two')?.finishedAtMs).toBeNull()
  expect(tasks.list().find(t => t.id === ids[1])?.status).toBe('in_progress')
  expect(tasks.list().find(t => t.id === root.id)?.status).toBe('in_progress')
})

it('requires valid owner, matching Bot and completed dependencies without changing independent starts', () => {
  const { tasks } = fixture(['task'])
  const root = assign(tasks)
  const create = (bot: string, depends: string[] = []) => tasks.command({ action: 'create',
    fields: { title: 'child', parent: root.id, assigneeBotId: bot, depends } })
  const dep = create('b')
  const other = create('other')
  const gated = create('b', [dep.id])
  const direct = (id: string) => tasks.command({ action: 'start', id, inlineParent: true }, actor)
  expect(() => direct(root.id)).toThrow()
  expect(() => direct(other.id)).toThrow()
  expect(() => direct(gated.id)).toThrow('依赖')
  tasks.command({ action: 'complete', id: dep.id })
  direct(gated.id)
  tasks.command({ action: 'start', id: other.id })
  expect(tasks.readyForBot().map(t => t.id)).toEqual([other.id])
})
