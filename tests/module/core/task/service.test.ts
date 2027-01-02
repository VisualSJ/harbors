import { legacyStart } from '../../../e2e/legacy-chat-fixture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskReservedSessionId } from '@harbor/contracts'
import { expect, it } from 'vitest'
import { createTaskService, formatTaskPrompt } from '../../../../core/task/index.js'

it('manages the personal task lifecycle, blockers, comments, archive and guarded deletion', () => {
  const tasks = createTaskService(':memory:')
  try {
    const dep = tasks.command({
      action: 'create',
      fields: { title: 'Prepare spec', tags: ['docs'], priority: 1 }
    })
    const main = tasks.command({
      action: 'create',
      fields: { title: 'Ship feature', depends: [dep.id] }
    })
    const sub = tasks.command({
      action: 'create',
      fields: { title: 'Write checklist', parent: main.id }
    })

    expect(() => tasks.command({ action: 'start', id: main.id })).toThrow('请先完成前置依赖任务')
    expect(() => tasks.command({ action: 'complete', id: main.id })).toThrow('请先完成未结束的子任务或前置依赖')

    tasks.command({ action: 'start', id: dep.id })
    tasks.command({ action: 'complete', id: dep.id })
    tasks.command({ action: 'take', id: sub.id })
    tasks.command({ action: 'complete', id: sub.id })

    const started = tasks.command({ action: 'start', id: main.id, version: main.version })
    expect(started.status).toBe('in_progress')
    expect(() => tasks.command({ action: 'start', id: main.id, version: main.version })).toThrow('任务已更新')

    const commented = tasks.command({ action: 'comment', id: main.id, note: 'On track' })
    expect(commented.history.at(-1)).toMatchObject({ action: 'comment', note: 'On track' })
    expect(() => tasks.command({ action: 'comment', id: main.id, note: '  ' })).toThrow('备注内容不能为空')

    const backlogged = tasks.command({ action: 'backlog', id: main.id })
    expect(backlogged.status).toBe('todo')

    const done = tasks.command({ action: 'complete', id: main.id })
    expect(done.status).toBe('done')

    const reopened = tasks.command({ action: 'reopen', id: main.id })
    expect(reopened.status).toBe('todo')

    const cancelled = tasks.command({ action: 'cancel', id: main.id })
    expect(cancelled.status).toBe('cancelled')
    expect(() => tasks.command({ action: 'complete', id: main.id })).toThrow('已取消任务请先重新打开')

    expect(() => tasks.command({ action: 'delete', id: main.id })).toThrow('请先归档任务')
    tasks.command({ action: 'archive', id: main.id })
    expect(() => tasks.command({ action: 'edit', id: main.id, fields: { title: 'Blocked' } })).toThrow(
      '已归档任务不可直接修改'
    )
    // Archiving parent cascades to unarchived descendants
    expect(tasks.list().find((t) => t.id === sub.id)?.archived).toBe(true)

    // External depends reference outside the subtree blocks cascade permanent deletion
    const downstream = tasks.command({
      action: 'create',
      fields: { title: 'Downstream consumer', depends: [sub.id] }
    })
    expect(() => tasks.command({ action: 'delete', id: main.id })).toThrow('请先解除指向该任务的子任务或前置依赖引用')

    // Restoring only child blocks deleting archived parent until child is re-archived or detached
    tasks.command({ action: 'edit', id: downstream.id, fields: { depends: [] } })
    tasks.command({ action: 'restore', id: sub.id })
    expect(tasks.list().find((t) => t.id === sub.id)?.archived).toBe(false)
    expect(() => tasks.command({ action: 'delete', id: main.id })).toThrow('请先归档全部子任务')

    // Restoring archived parent cascades restore to archived descendants; archiving parent cascades archive
    tasks.command({ action: 'archive', id: sub.id })
    const restoredParent = tasks.command({ action: 'restore', id: main.id })
    expect(restoredParent.archived).toBe(false)
    expect(tasks.list().find((t) => t.id === sub.id)?.archived).toBe(false)

    // Archived open subtask no longer blocks parent from completing
    const openSub = tasks.command({
      action: 'create',
      fields: { title: 'Deferred subtask', parent: main.id }
    })
    tasks.command({ action: 'reopen', id: main.id })
    expect(() => tasks.command({ action: 'complete', id: main.id })).toThrow('请先完成未结束的子任务或前置依赖')
    tasks.command({ action: 'archive', id: openSub.id })
    expect(tasks.command({ action: 'complete', id: main.id }).status).toBe('done')

    // Archiving parent cascades to remaining unarchived descendants, and deleting parent deletes entire subtree bottom-up
    tasks.command({ action: 'archive', id: main.id })
    expect(tasks.list().find((t) => t.id === sub.id)?.archived).toBe(true)
    expect(() => tasks.command({ action: 'delete', id: main.id })).toThrow('用户确认')
    tasks.command({ action: 'delete', id: main.id, confirmDelete: true })
    expect(tasks.list().map((t) => t.id)).toEqual([dep.id, downstream.id])
  } finally {
    tasks.close()
  }
})

it('runs personal recurring tasks and one-time scheduled reminders in-place without Bot execution', () => {
  let clock = 500
  const tasks = createTaskService(':memory:', { now: () => clock })
  try {
    const rule = tasks.command({
      action: 'create',
      fields: { title: 'Weekly review', tags: ['habit'], priority: 1, due: 9_999 },
      at: 1_000,
      minutes: 60
    })
    // Recurring tasks auto-clear fixed due date
    expect(rule.due).toBeNull()
    // Bidirectional ban on parent/depends involving recurring tasks
    expect(() =>
      tasks.command({
        action: 'create',
        fields: { title: 'Invalid rule', depends: [rule.id] },
        at: 1_000,
        minutes: 30
      })
    ).toThrow('循环任务不能包含父任务或前置依赖')
    expect(() =>
      tasks.command({
        action: 'create',
        fields: { title: 'Child of recurring', parent: rule.id }
      })
    ).toThrow('不能将循环任务设为父任务或前置依赖')

    const reminder = tasks.command({
      action: 'create',
      fields: { title: 'Afternoon call' }
    })
    tasks.command({ action: 'schedule', id: reminder.id, at: 2_000 })

    tasks.command({ action: 'pause', id: rule.id })
    clock = 5_000
    tasks.tick(clock)
    expect(tasks.list()).toHaveLength(2)
    expect(tasks.list().find((t) => t.id === reminder.id)?.status).toBe('in_progress')

    // Resume advances expired recurring schedule.at to next future cycle instead of misfiring immediately
    const resumed = tasks.command({ action: 'resume', id: rule.id })
    expect(resumed.schedule?.at).toBe(1_000 + 60 * 60_000)

    clock = 1_000 + 60 * 60_000
    tasks.tick(clock)
    const all = tasks.list()
    expect(all).toHaveLength(2)
    const triggered = all.find((t) => t.id === rule.id)!
    expect(triggered).toMatchObject({
      title: 'Weekly review',
      status: 'todo',
      tags: ['habit']
    })
    expect(triggered.activeCycleRunId).toBeDefined()
    expect(triggered.runs).toHaveLength(1)
    expect(triggered.runs?.[0]?.status).toBe('todo')
    expect(triggered.schedule?.at).toBe(1_000 + 120 * 60_000)

    const unscheduled = tasks.command({ action: 'unschedule', id: rule.id })
    expect(unscheduled.schedule).toBeUndefined()
  } finally {
    tasks.close()
  }
})

it('computes ready Bot-assigned tasks, links external conversations cleanly', () => {
  const tasks = createTaskService(':memory:')
  try {
    const first = tasks.command({
      action: 'create',
      fields: {
        title: 'Audit auth boundary',
        description: 'Inspect token refresh',
        acceptance: 'Write summary',
        assigneeBotId: 'bot_1',
        priority: 2
      }
    })
    const second = tasks.command({
      action: 'create',
      fields: {
        title: 'Parallel lint cleanup',
        assigneeBotId: 'bot_1',
        priority: 0
      }
    })
    const blocked = tasks.command({
      action: 'create',
      fields: {
        title: 'Follow-up release note',
        assigneeBotId: 'bot_1',
        depends: [first.id]
      }
    })
    expect(first.launchSafetyMode).toBeUndefined()
    expect(formatTaskPrompt(first)).toBe(
      '# Audit auth boundary\n\n## 任务描述\n\nInspect token refresh\n\n## 验收标准\n\nWrite summary'
    )
    expect(formatTaskPrompt(first)).not.toContain('harbor task')
    expect(formatTaskPrompt(first)).not.toContain(first.id)

    // Creating tasks with assigneeBotId keeps them as todo drafts (never auto-dispatched before explicit start).
    expect(tasks.readyForBot()).toEqual([])

    // Explicit start transitions both human & Bot tasks to in_progress; readyForBot orders by priority.
    const startedFirst = tasks.command({ action: 'start', id: first.id })
    const startedSecond = tasks.command({ action: 'start', id: second.id })
    expect(tasks.readyForBot().map(t => t.id)).toEqual([second.id, first.id])

    // Unrelated edits (e.g., adding tags) do not invalidate linkSession as long as task still matches canDispatch + assigneeBotId.
    tasks.command({ action: 'edit', id: first.id, fields: { tags: ['auth'] } })
    const linkedFirst = tasks.linkSession(first.id, startedFirst.version, 'sess-1', undefined, 'bot_1')
    expect(linkedFirst).toMatchObject({ id: first.id, status: 'in_progress', sessionId: 'sess-1', launchSessionId: 'sess-1' })
    expect(tasks.linkSession(first.id, startedFirst.version, 'sess-duplicate', undefined, 'bot_1')).toBeUndefined()

    for (const assigneeBotId of ['bot_2', null]) {
      expect(() => tasks.command({ action: 'edit', id: first.id, fields: { assigneeBotId } })).toThrow('无法直接改派')
    }
    expect(tasks.command({ action: 'edit', id: first.id, fields: { title: 'edited' } }))
      .toMatchObject({ sessionId: 'sess-1', assigneeBotId: 'bot_1' })

    // Downstream task cannot start until human marks `first` done.
    expect(() => tasks.command({ action: 'start', id: blocked.id })).toThrow('请先完成前置依赖任务')
    expect(tasks.readyForBot().map(t => t.id)).toEqual([second.id])
    tasks.command({ action: 'complete', id: first.id })
    // Still todo until explicitly started, then ready for Bot dispatch.
    expect(tasks.readyForBot().map(t => t.id)).toEqual([second.id])
    tasks.command({ action: 'start', id: blocked.id })
    expect(tasks.readyForBot().map(t => t.id)).toEqual([second.id, blocked.id])

    // Reopening a completed Bot-linked task (undo complete) preserves `sessionId` and returns to `in_progress` without re-dispatch;
    // explicit `backlog` resets it back to `todo` and keeps `sessionId` WITHOUT re-dispatching.
    const undone = tasks.command({ action: 'reopen', id: first.id })
    expect(undone).toMatchObject({ status: 'in_progress', sessionId: 'sess-1' })
    expect(tasks.readyForBot().map(t => t.id)).not.toContain(first.id)
    const reset = tasks.command({ action: 'backlog', id: first.id })
    expect(reset.status).toBe('todo')
    expect(reset.sessionId).toBe('sess-1')
    expect(reset.launchSessionId).toBe('sess-1')
    expect(tasks.readyForBot().map(t => t.id)).not.toContain(first.id)

    expect(() => tasks.command({ action: 'edit', id: first.id, fields: { launchSafetyMode: 'plan' } })).toThrow(/Bot 权限/)

    const linkedSecond = tasks.linkSession(second.id, startedSecond.version, 'sess-2')
    expect(linkedSecond?.sessionId).toBe('sess-2')
    tasks.launchFailed(second.id, 'sess-2', '首条消息发送失败')
    expect(tasks.list().find(t => t.id === second.id)).toMatchObject({
      status: 'todo',
      sessionId: 'sess-2',
      launchSessionId: 'sess-2',
      launchError: '首条消息发送失败'
    })
    expect(tasks.readyForBot().map(t => t.id)).not.toContain(second.id)
    const retriedSecond = tasks.command({ action: 'reopen', id: second.id })
    expect(retriedSecond.launchError).toBeUndefined()
    expect(retriedSecond.status).toBe('in_progress')
    expect(tasks.readyForBot().map(t => t.id)).toContain(second.id)
  } finally {
    tasks.close()
  }
})

it('starts one-time scheduled Bot tasks uniformly on tick or manual early start', () => {
  const tasks = createTaskService(':memory:')
  try {
    const scheduled = tasks.command({
      action: 'create',
      fields: { title: 'Timed Bot check', assigneeBotId: 'bot_1' },
      at: 5_000
    })
    expect(tasks.readyForBot()).toEqual([])
    tasks.tick(5_000)
    const triggered = tasks.list().find((t) => t.id === scheduled.id)!
    expect(triggered.status).toBe('in_progress')
    expect(triggered.schedule).toBeUndefined()
    expect(tasks.readyForBot().map((t) => t.id)).toContain(scheduled.id)

    // Early manual start on a one-time scheduled task clears schedule and immediately readies it
    const early = tasks.command({
      action: 'create',
      fields: { title: 'Early Bot run', assigneeBotId: 'bot_1', planned: '2099-01-01' },
      at: 99_000_000
    })
    const startedEarly = tasks.command({ action: 'start', id: early.id })
    expect(startedEarly.status).toBe('in_progress')
    expect(startedEarly.schedule).toBeUndefined()
    expect(tasks.readyForBot().map((t) => t.id)).toContain(early.id)
  } finally {
    tasks.close()
  }
})

it('allows children and rechecks reopened prerequisites before linking', () => {
  const tasks = createTaskService(':memory:')
  try {
    const dep = tasks.command({ action: 'create', fields: { title: 'pre' } })
    tasks.command({ action: 'complete', id: dep.id })
    const parent = tasks.command({ action: 'create', fields: {
      title: 'parent', depends: [dep.id], assigneeBotId: 'bot'
    } })
    const startedParent = tasks.command({ action: 'start', id: parent.id })
    expect(tasks.readyForBot()).toEqual([startedParent])
    const child = tasks.command({ action: 'create', fields: { title: 'child', parent: parent.id } })
    expect(tasks.readyForBot()).toEqual([startedParent])
    tasks.command({ action: 'complete', id: child.id })
    tasks.command({ action: 'reopen', id: dep.id })
    expect(tasks.linkSession(parent.id, startedParent.version, 'blocked')).toBeUndefined()
    tasks.command({ action: 'complete', id: dep.id })
    expect(tasks.linkSession(parent.id, startedParent.version, 'ready')?.sessionId).toBe('ready')
  } finally {
    tasks.close()
  }
})

it('manages one-way multi-session bookmarks, preserves them on reopen undo, and coexists cleanly with Bot auto-launch', () => {
  const tasks = createTaskService(':memory:')
  try {
    // 1. Create with pre-linked existing sessions stays todo and skips Bot auto-launch.
    const prelinked = tasks.command({
      action: 'create',
      fields: {
        title: 'Track existing project work',
        assigneeBotId: 'bot_1',
        sessionIds: ['proj-1', 'term-1', 'proj-1']
      }
    })
    expect(prelinked).toMatchObject({
      status: 'todo',
      sessionId: 'proj-1',
      sessionIds: ['proj-1', 'term-1']
    })
    expect(tasks.readyForBot().map((t) => t.id)).not.toContain(prelinked.id)

    // 2. Manual link/unlink on a plain todo task (idempotent, preserves order, never creates duplicates).
    const plain = tasks.command({ action: 'create', fields: { title: 'Cross-repo migration' } })
    expect(plain.sessionIds).toEqual([])
    expect(() => tasks.command({ action: 'link', id: plain.id })).toThrow('请指定要关联的会话')
    expect(() => tasks.command({ action: 'unlink', id: plain.id })).toThrow('请指定要解绑的会话')

    const linked1 = tasks.command({ action: 'link', id: plain.id, sessionId: 'proj-fe' })
    expect(linked1).toMatchObject({ status: 'todo', sessionId: 'proj-fe', sessionIds: ['proj-fe'] })
    const linkedDup = tasks.command({ action: 'link', id: plain.id, sessionId: 'proj-fe' })
    expect(linkedDup.version).toBe(linked1.version)

    const linked2 = tasks.command({ action: 'link', id: plain.id, sessionId: 'proj-be' })
    expect(linked2).toMatchObject({ sessionId: 'proj-fe', sessionIds: ['proj-fe', 'proj-be'] })

    // 3. Complete + reopen (Toast Undo) preserves bookmarks without assuming they executed the task.
    tasks.command({ action: 'complete', id: plain.id })
    const undone = tasks.command({ action: 'reopen', id: plain.id })
    expect(undone).toMatchObject({
      status: 'todo',
      sessionId: 'proj-fe',
      sessionIds: ['proj-fe', 'proj-be']
    })

    // 4. Unlink removes only the target bookmark and shifts primary sessionId cleanly.
    const unlinked1 = tasks.command({ action: 'unlink', id: plain.id, sessionId: 'proj-fe' })
    expect(unlinked1).toMatchObject({ sessionId: 'proj-be', sessionIds: ['proj-be'] })
    const unlinkedMissing = tasks.command({ action: 'unlink', id: plain.id, sessionId: 'nope' })
    expect(unlinkedMissing.version).toBe(unlinked1.version)
    const unlinkedAll = tasks.command({ action: 'unlink', id: plain.id, sessionId: 'proj-be' })
    expect(unlinkedAll.sessionIds).toEqual([])
    expect(unlinkedAll.sessionId).toBeUndefined()

    // 5. Blocked todo task assigned to Bot that gets a manually linked session will NOT auto-launch once unblocked.
    const dep = tasks.command({ action: 'create', fields: { title: 'Gate' } })
    const guarded = tasks.command({
      action: 'create',
      fields: { title: 'Guarded Bot task', assigneeBotId: 'bot_1', depends: [dep.id] }
    })
    const linkedGuarded = tasks.command({ action: 'link', id: guarded.id, sessionId: 'existing-chat' })
    expect(linkedGuarded).toMatchObject({ status: 'todo', sessionIds: ['existing-chat'] })
    tasks.command({ action: 'complete', id: dep.id })
    expect(tasks.readyForBot().map((t) => t.id)).not.toContain(guarded.id)

    expect(() => tasks.command({ action: 'start', id: guarded.id })).toThrow('选择空闲会话')
    const manual = tasks.command({ action: 'take', id: guarded.id })
    expect(manual.status).toBe('in_progress')
    expect(manual.launchSessionId).toBeUndefined()
    tasks.command({ action: 'unlink', id: guarded.id, sessionId: 'existing-chat' })
    expect(tasks.readyForBot().map((t) => t.id)).not.toContain(guarded.id)

    // 6. Auto-launched task with launchError: adding a manual bookmark and retrying clears ONLY the failed session
    //    and re-dispatches a fresh Bot conversation while preserving the manually linked reference session.
    const autoTask = tasks.command({
      action: 'create',
      fields: { title: 'Auto launch task', assigneeBotId: 'bot_1' }
    })
    const startedAuto = tasks.command({ action: 'start', id: autoTask.id })
    const autoLinked = tasks.linkSession(autoTask.id, startedAuto.version, 'bot-sess-failed')!
    expect(autoLinked.sessionIds).toEqual(['bot-sess-failed'])
    tasks.launchFailed(autoTask.id, 'bot-sess-failed', '首条消息发送失败')
    const withManual = tasks.command({ action: 'link', id: autoTask.id, sessionId: 'manual-proj' })
    expect(withManual).toMatchObject({
      status: 'todo',
      launchError: '首条消息发送失败',
      launchSessionId: 'bot-sess-failed',
      sessionIds: ['bot-sess-failed', 'manual-proj']
    })
    const retried = tasks.command({ action: 'reopen', id: autoTask.id })
    expect(retried).toMatchObject({
      status: 'in_progress',
      sessionId: 'manual-proj',
      sessionIds: ['manual-proj']
    })
    expect(retried.launchError).toBeUndefined()
    expect(retried.dispatchRequestedAtMs).toBeTypeOf('number')
    // Even with manual-proj preserved, explicit retry sets dispatchRequestedAtMs so Bot re-dispatches cleanly.
    expect(tasks.readyForBot().map((t) => t.id)).toContain(autoTask.id)
    const relaunched = tasks.linkSession(autoTask.id, retried.version, 'bot-sess-new')!
    expect(relaunched).toMatchObject({
      status: 'in_progress',
      sessionId: 'bot-sess-new',
      launchSessionId: 'bot-sess-new',
      sessionIds: ['bot-sess-new', 'manual-proj']
    })
    expect(relaunched.dispatchRequestedAtMs).toBeUndefined()
    expect(tasks.readyForBot().map((t) => t.id)).not.toContain(autoTask.id)
  } finally {
    tasks.close()
  }
})

it('preserves session:<id> history authors, logs old -> new rename trails', () => {
  const tasks = createTaskService(':memory:')
  try {
    const created = tasks.command({
      action: 'create',
      fields: { title: 'Initial Title', assigneeBotId: 'bot_1' },
    })
    expect(created.executionGrant).toBeUndefined()

    const actor = { kind: 'managed_session' as const, sessionId: 'sess_abc' }
    expect(() => tasks.command({ action: 'comment', id: created.id, note: 'hidden' }, actor)).toThrow('任务不存在')
    expect(() => tasks.command({ action: 'edit', id: created.id, fields: { title: 'hidden' } }, actor)).toThrow('任务不存在')
    expect(tasks.list()[0]).toEqual(created)
    const linked = tasks.command({ action: 'link', id: created.id, sessionId: actor.sessionId })

    expect(() => tasks.command({ action: 'comment', id: created.id, note: 'bookmark' }, actor)).toThrow('任务不存在')
    const started = tasks.command({ action: 'start', id: created.id, version: linked.version, newSession: true })
    tasks.linkSession(created.id, started.version, actor.sessionId)
    // Managed session can append comment
    const commented = tasks.command(
      { action: 'comment', id: created.id, note: 'Session note summary' },
      { kind: 'managed_session', sessionId: 'sess_abc' }
    )
    expect(commented.history.at(-1)).toMatchObject({
      action: 'comment',
      author: 'session:sess_abc',
      note: 'Session note summary'
    })

    // Managed session rename records old -> new trail and preserves session author
    const renamed = tasks.command(
      { action: 'edit', id: created.id, fields: { title: 'Refined Title' }, note: '按用户要求重命名' },
      { kind: 'managed_session', sessionId: 'sess_abc' }
    )
    expect(renamed.title).toBe('Refined Title')
    expect(renamed.history.at(-1)).toMatchObject({
      action: 'edit',
      author: 'session:sess_abc',
      note: '标题：Initial Title → Refined Title\n按用户要求重命名'
    })

    // Managed session can create plain todo drafts stamped with session:<id> author
    const draft = tasks.command(
      { action: 'create', fields: { title: 'Managed draft' } },
      { kind: 'managed_session', sessionId: 'sess_abc' }
    )
    expect(draft.author).toBe('session:sess_abc')
    expect(draft.status).toBe('todo')

    // Checklist changes, scheduling and final acceptance require the user.
    expect(() =>
      tasks.command(
        { action: 'edit', id: created.id, fields: { acceptance: 'hijack' } },
        { kind: 'managed_session', sessionId: 'sess_abc' }
      )
    ).toThrow('该字段需要用户确认')
    expect(() =>
      tasks.command(
        { action: 'create', fields: { title: 'Timed' }, at: Date.now() + 60_000 },
        { kind: 'managed_session', sessionId: 'sess_abc' }
      )
    ).toThrow('受管会话仅允许创建无定时、无权限覆盖的待办草稿任务')
    expect(() =>
      tasks.command({ action: 'complete', id: created.id }, { kind: 'managed_session', sessionId: 'sess_abc' })
    ).toThrow('只能验收负责范围内')
  } finally {
    tasks.close()
  }
})

it('checks stored, edited, scheduled and indirectly released targets before any workbench commit', () => {
  const tasks = createTaskService(':memory:', { now: () => 1000, nodeId: 'a'.repeat(64) })
  const local = { kind: 'user', localOnly: true } as const
  const remote = '@' + 'b'.repeat(64) + '/bot'
  const create = (title: string, fields = {}) => tasks.command({ action: 'create', fields: { title, ...fields } })
  try {
    const dep = create('dependency')
    const other = create('other')
    const target = create('remote', { assigneeBotId: remote, depends: [other.id, dep.id] })
    const parent = create('parent')
    create('child', { parent: parent.id, assigneeBotId: remote })
    const child = create('local child', { parent: target.id })
    const ready = create('ready', { assigneeBotId: remote })
    const before = tasks.list()
    for (const cmd of [
      { action: 'start', id: ready.id, version: ready.version },
      { action: 'schedule', id: ready.id, at: 2000 },
      { action: 'edit', id: ready.id, fields: { title: 'changed' } },
      { action: 'edit', id: child.id, fields: { parent: null } },
      { action: 'complete', id: dep.id },
      { action: 'archive', id: parent.id },
      { action: 'create', fields: { title: 'new', assigneeBotId: remote } }
    ] as const) {
      expect(() => tasks.command(cmd, local)).toThrow('Remote task')
      expect(tasks.list()).toEqual(before)
      expect(tasks.readyForBot()).toEqual([])
    }
    tasks.tick(3000)
    expect(tasks.readyForBot()).toEqual([])
    const own = create('own', { assigneeBotId: '@' + 'a'.repeat(64) + '/bot' })
    tasks.command({ action: 'start', id: own.id }, local)
    expect(tasks.readyForBot().map(t => t.id)).toEqual([own.id])
    tasks.command({ action: 'start', id: ready.id })
    expect(tasks.readyForBot().map(t => t.id)).toContain(ready.id)
  } finally { tasks.close() }
})

it('lets a parent Bot coordinate unfinished children but waits for them before completion', () => {
  const tasks = createTaskService(':memory:')
  try {
    const parent = tasks.command({ action: 'create', fields: { title: 'Coordinate', assigneeBotId: 'bot_1' } })
    const child = tasks.command({ action: 'create', fields: { title: 'Implement', parent: parent.id } })
    tasks.command({ action: 'start', id: parent.id })
    expect(tasks.readyForBot().map((t) => t.id)).toContain(parent.id)
    expect(() => tasks.command({ action: 'complete', id: parent.id })).toThrow('子任务')
    tasks.command({ action: 'complete', id: child.id })
    expect(tasks.command({ action: 'complete', id: parent.id }).status).toBe('done')
  } finally {
    tasks.close()
  }
})

function withTaskRestarts(check: (restart: (time: number) => ReturnType<typeof createTaskService>) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'task-clock-'))
  let tasks: ReturnType<typeof createTaskService> | undefined
  try {
    check(time => {
      tasks?.close()
      tasks = createTaskService(join(dir, 'tasks.db'), { now: () => time })
      return tasks
    })
  } finally {
    tasks?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

it('preserves all tasks after a same-millisecond restart and a clock rollback', () => {
  withTaskRestarts(restart => {
    const t = 1750000000000
    const create = (at: number, title: string) =>
      restart(at).command({ action: 'create', fields: { title } }).id
    const ids = [create(t, 'first'), create(t, 'same'), create(t + 1000, 'future'), create(t, 'back')]
    expect(new Set(ids).size).toBe(4)
    const rows = restart(t).list()
    expect(ids.map(id => rows.find(row => row.id === id)?.title)).toEqual(['first', 'same', 'future', 'back'])
  })
})

it.each([false, true])('keeps new reservations distinct from stale failures after restart (recurring %s)', recurring => {
  withTaskRestarts(restart => {
    const t = 1750000000000
    const { id } = restart(t).command({
      action: 'create', fields: { title: 'dispatch', assigneeBotId: 'bot' },
      ...(recurring ? { at: t + 60000, minutes: 60 } : {})
    })
    const first = restart(t)
    const started = first.command({ action: recurring ? 'runNow' : 'start', id })
    expect(started.activeLaunchId).toMatch(recurring ? /^manual-/ : /^launch-/)
    first.launchFailed(id, 'initial', 'failed', started.activeLaunchId)
    const second = restart(t)
    const retry = second.command({ action: 'reopen', id })
    expect(retry.activeLaunchId).toMatch(recurring ? /^manual-/ : /^retry-/)
    const reserved = taskReservedSessionId(id, retry.activeLaunchId)
    expect(reserved).toBe(`sess_task_${id}_${retry.activeLaunchId}`)
    second.launchFailed(id, reserved, 'failed again', retry.activeLaunchId)
    restart(t + 1000).command({ action: 'comment', id, note: 'reviewed' })
    const third = restart(t)
    const next = third.command({ action: 'reopen', id })
    expect(next.activeLaunchId).toMatch(recurring ? /^manual-/ : /^retry-/)
    expect(taskReservedSessionId(id, next.activeLaunchId)).not.toBe(reserved)
    third.launchFailed(id, reserved, 'late receipt', retry.activeLaunchId)
    const saved = restart(t).list()[0]!
    expect(saved).toMatchObject({ status: 'in_progress', activeLaunchId: next.activeLaunchId })
    if (recurring) {
      expect(saved.activeCycleRunId).toBe(next.activeLaunchId)
      expect(saved.runs).toHaveLength(3)
      expect(saved.runs).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: started.activeLaunchId, status: 'failed' }),
        expect.objectContaining({ runId: retry.activeLaunchId, status: 'failed' }),
        expect.objectContaining({ runId: next.activeLaunchId, status: 'running' })
      ]))
    }
  })
})

it('rejects a stale launch failure when a task starts again at the same timestamp', () => {
  withTaskRestarts(restart => {
    const t = 1750000000000
    const { id } = restart(t).command({ action: 'create', fields: { title: 'start', assigneeBotId: 'bot' } })
    const first = restart(t)
    const original = first.command({ action: 'start', id })
    expect(original.activeLaunchId).toMatch(/^launch-/)
    first.launchFailed(id, 'old', 'failed', original.activeLaunchId)
    const second = restart(t)
    const current = second.command({ action: 'start', id })
    expect(current.activeLaunchId).toMatch(/^launch-/)
    second.launchFailed(id, 'old', 'late', original.activeLaunchId)
    expect(second.list()[0]).toMatchObject({ status: 'in_progress', activeLaunchId: current.activeLaunchId })
    expect(current.activeLaunchId).not.toBe(original.activeLaunchId)
  })
})

it('checks the live workbench permission again for stored and indirect task targets', () => {
  const host = 'b'.repeat(64)
  let online = true
  const tasks = createTaskService(':memory:', {
    nodeId: 'a'.repeat(64), isPeerOnline: id => online && id === host
  })
  const actor = { kind: 'user', pairedWorkbench: true } as const
  try {
    const dep = tasks.command({ action: 'create', fields: { title: 'dependency' } })
    const assigned = tasks.command({ action: 'create', fields: {
      title: 'assigned', depends: [dep.id], assigneeBotId: '@' + host + '/bot'
    } }, actor)
    const edit = { action: 'edit', id: assigned.id, version: assigned.version, fields: { title: 'updated' } } as const
    expect(() => tasks.command(edit, { kind: 'user', localOnly: true })).toThrow('Remote task')
    online = false
    expect(() => tasks.command(edit, actor)).toThrow('Remote task')
    expect(() => tasks.command({ action: 'complete', id: dep.id, version: dep.version }, actor)).toThrow('Remote task')
    online = true
    expect(tasks.command(edit, actor).title).toBe('updated')
  } finally {
    tasks.close()
  }
})

it('reserves one execution chat across restarts and transfers only on a matching receipt', () => {
  withTaskRestarts(restart => {
    const first = restart(1000)
    const create = (title: string) => first.command({
      action: 'create', fields: { title, sessionIds: ['reference', 'old', 'next'] }
    })
    const task = create('primary')
    const other = create('other')
    const claim = { action: 'start' as const, id: task.id, version: task.version, sessionId: 'old',
      delivery: { phase: 'reserve' as const, id: 'd1' } }
    const pending = first.command(claim)
    expect(pending.status).toBe('todo')
    expect(pending.launchSessionId).toBeUndefined()
    const db = restart(2000)
    expect(() => db.command({ ...claim, version: pending.version, sessionId: 'next' })).toThrow('核对')
    expect(() => db.command({ ...claim, id: other.id })).toThrow('其他任务')
    const running = db.command({ ...claim, version: pending.version, delivery: { phase: 'confirm', id: 'd1' } })
    expect(running.launchSessionId).toBe('old')
    expect(() => db.command({ ...claim, id: other.id })).toThrow('其他任务')
    expect(() => db.command({ action: 'unlink', id: task.id, sessionId: 'old' })).toThrow('移交')
    const transfer = { ...claim, version: running.version, sessionId: 'next' }
    expect(() => db.command(transfer)).toThrow('移交')
    const reserved = db.command({ ...transfer, delivery: { phase: 'reserve', id: 'd2', handoffFrom: 'old' } })
    expect(reserved.launchSessionId).toBe('old')
    expect(() => db.command({ ...claim, version: reserved.version, delivery: { phase: 'confirm', id: 'd1' } })).toThrow('投递已变更')
    const moved = db.command({ ...transfer, version: reserved.version, delivery: { phase: 'confirm', id: 'd2' } })
    expect(moved.launchSessionId).toBe('next')
    db.launchFailed(task.id, 'old', 'late failure')
    const reset = db.command({ action: 'backlog', id: task.id })
    expect(reset).toMatchObject({ status: 'todo', launchSessionId: 'next', sessionIds: task.sessionIds })
    const fresh = db.command({ action: 'start', id: task.id, version: reset.version, newSession: true,
      fields: { assigneeBotId: 'bot' } })
    expect(fresh.activeLaunchId).toMatch(/^retry-/)
    expect(fresh.launchSessionId).toBeUndefined()
    db.launchFailed(task.id, 'next', 'prior kickoff')
    expect(db.linkSession(task.id, fresh.version, 'new', undefined, 'bot', fresh.activeLaunchId))
      .toMatchObject({ launchSessionId: 'new', sessionIds: ['new', ...task.sessionIds!] })
  })
})

it.each([
  ['pauseTask', 'resumeTask'],
  ['submitReview', 'returnReview']
] as const)('retains exclusive ownership through %s and rejects late receipts', (hold, resume) => {
  withTaskRestarts(restart => {
    const db = restart(1000)
    const create = (title: string) => db.command({ action: 'create', fields: { title, sessionIds: ['chat'] } })
    const task = create('primary')
    const other = create('other')
    const claim = { action: 'start' as const, id: task.id, version: task.version, sessionId: 'chat',
      delivery: { phase: 'reserve' as const, id: 'send' } }
    const pending = db.command(claim)
    const receipt = { ...claim, version: pending.version, delivery: { phase: 'confirm' as const, id: 'send' } }
    db.command(receipt)
    const held = db.command({ action: hold, id: task.id, note: 'evidence' })
    const next = restart(2000)
    expect(() => next.command({ ...claim, id: other.id })).toThrow('其他任务')
    next.launchFailed(task.id, 'chat', 'late')
    expect(next.list().find(t => t.id === task.id)).toEqual(held)
    const resumed = next.command({ action: resume, id: task.id, note: 'reason' })
    expect(resumed).toMatchObject({ status: 'in_progress', launchSessionId: 'chat' })
    expect(() => next.command({ ...claim, id: other.id })).toThrow('其他任务')
    next.launchFailed(task.id, 'chat', 'late after resume')
    expect(() => next.command(receipt)).toThrow()
    expect(next.linkSession(task.id, pending.version, 'late')).toBeUndefined()
    expect(next.list().filter(t => t.launchSessionId === 'chat')).toEqual([resumed])
  })
})

it('only resumes an unambiguous original user start and rechecks ownership before delivery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'task-resume-'))
  const path = join(dir, 'tasks.db')
  let tasks = createTaskService(path)
  try {
    const parent = tasks.command({ action: 'create', fields: { title: 'parent' } }).id
    const seed = (session: string, author = 'user') => {
      const { id } = tasks.command({ action: 'create', fields: { parent, title: session } })
      tasks.command({ action: 'link', id, sessionId: session })
      tasks.command({ action: 'edit', id, fields: { assigneeBotId: 'bot' } })
      tasks.command({ action: 'take', id })
      expect(tasks.prepareChatResume(session, 'bot')).toBeUndefined()
      tasks.close()
      legacyStart(path, id, author)
      tasks = createTaskService(path)
      return id
    }
    seed('managed', 'session:other')
    expect(tasks.prepareChatResume('managed', 'bot')).toBeUndefined()
    const moved = seed('old')
    tasks.command({ action: 'unlink', id: moved, sessionId: 'old' })
    tasks.command({ action: 'link', id: moved, sessionId: 'new' })
    expect(tasks.prepareChatResume('new', 'bot')).toBeUndefined()
    const edited = seed('edited')
    tasks.command({ action: 'edit', id: edited, fields: { assigneeBotId: 'other' } })
    expect(tasks.prepareChatResume('edited', 'other')).toBeUndefined()
    seed('duplicate')
    const stale = tasks.prepareChatResume('duplicate', 'bot')!
    const other = tasks.command({ action: 'create', fields: { title: 'another', sessionIds: ['duplicate'] } })
    tasks.command({ action: 'take', id: other.id })
    expect(stale()).toBe(false)
    expect(tasks.prepareChatResume('duplicate', 'bot')).toBeUndefined()
    seed('reserved')
    const reservation = tasks.command({ action: 'create', fields: { title: 'busy', sessionIds: ['reserved'] } })
    tasks.command({ action: 'start', id: reservation.id, version: reservation.version, sessionId: 'reserved',
      delivery: { phase: 'reserve', id: 'delivery' } })
    expect(tasks.prepareChatResume('reserved', 'bot')).toBeUndefined()
    const id = seed('original')
    expect(tasks.prepareChatResume('original', 'wrong')).toBeUndefined()
    const resume = tasks.prepareChatResume('original', 'bot')!
    expect(tasks.progress.batches()).toEqual([])
    expect(tasks.readyForBot()).toEqual([])
    expect(resume()).toBe(true)
    expect(resume()).toBe(false)
    tasks.close()
    tasks = createTaskService(path)
    const restored = tasks.list().find(t => t.id === id)!
    expect(restored.launchSessionId).toBe('original')
    expect(restored.history.filter(h => h.action === 'start')).toHaveLength(1)
    tasks.command({ action: 'comment', id, note: 'progress' },
      { kind: 'managed_session', sessionId: 'original', botId: 'bot' })
    tasks.command({ action: 'comment', id, attention: 'request', note: 'check' })
    expect(tasks.progress.batches().map(b => b.owner)).toEqual(['original'])
  } finally {
    tasks.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
