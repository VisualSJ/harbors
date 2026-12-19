import { expect, it } from 'vitest'
import { createTaskService, formatTaskPrompt } from '../../../../core/task/index.js'
import { buildLayeredInstructionFiles } from '../../../../core/bot/internal/instruction-builder.js'

it('manages the personal task lifecycle, blockers, comments, archive and guarded deletion', () => {
  const tasks = createTaskService(':memory:')
  try {
    expect(() => tasks.command({ action: 'create', fields: { title: '   ' } })).toThrow('请填写任务标题')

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

    expect(() => tasks.command({ action: 'start', id: main.id })).toThrow('请先完成子任务或前置依赖任务')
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
    expect(() => tasks.command({ action: 'delete', id: main.id })).toThrow('请先解除指向该任务的子任务或前置依赖引用')

    tasks.command({ action: 'edit', id: sub.id, fields: { parent: null } })
    tasks.command({ action: 'delete', id: main.id })
    expect(tasks.list().map((t) => t.id)).toEqual([dep.id, sub.id])

    tasks.command({ action: 'archive', id: sub.id })
    const restored = tasks.command({ action: 'restore', id: sub.id })
    expect(restored.archived).toBe(false)
  } finally {
    tasks.close()
  }
})

it('runs personal recurring rules and one-time scheduled reminders without Bot execution', () => {
  const tasks = createTaskService(':memory:')
  try {
    const rule = tasks.command({
      action: 'create',
      fields: { title: 'Weekly review', tags: ['habit'], priority: 1 },
      at: 1_000,
      minutes: 60
    })
    expect(() => tasks.command({ action: 'start', id: rule.id })).toThrow('循环规则本身仅支持')
    expect(() =>
      tasks.command({
        action: 'create',
        fields: { title: 'Invalid rule', depends: [rule.id] },
        at: 1_000,
        minutes: 30
      })
    ).toThrow('循环规则不能包含父任务或前置依赖')

    const reminder = tasks.command({
      action: 'create',
      fields: { title: 'Afternoon call' }
    })
    tasks.command({ action: 'schedule', id: reminder.id, at: 2_000 })

    tasks.command({ action: 'pause', id: rule.id })
    tasks.tick(5_000)
    expect(tasks.list()).toHaveLength(2)
    expect(tasks.list().find((t) => t.id === reminder.id)?.status).toBe('in_progress')

    tasks.command({ action: 'resume', id: rule.id })
    tasks.tick(1_000 + 60 * 60_000)
    const all = tasks.list()
    expect(all).toHaveLength(3)
    const spawned = all.find((t) => t.id !== rule.id && t.id !== reminder.id)!
    expect(spawned).toMatchObject({
      title: 'Weekly review',
      status: 'todo',
      author: `schedule #${rule.id}`,
      tags: ['habit']
    })
    expect(all.find((t) => t.id === rule.id)?.schedule?.at).toBe(1_000 + 120 * 60_000)

    const unscheduled = tasks.command({ action: 'unschedule', id: rule.id })
    expect(unscheduled.schedule).toBeUndefined()
  } finally {
    tasks.close()
  }
})

it('computes ready Bot-assigned tasks, links external conversations cleanly, and keeps Bot instructions task-free', () => {
  const built = buildLayeredInstructionFiles({
    botId: 'bot_1',
    name: 'Steward',
    soulMarkdown: '# Soul',
    memoryMarkdown: '# Memory'
  })
  expect(built['AGENTS.md']).toContain('uncommitted changes or conflicts not expected by this conversation')
  expect(built['AGENTS.md']).not.toContain('harbor task')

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
    expect(formatTaskPrompt(first)).toBe('Audit auth boundary\n\nInspect token refresh\n\nWrite summary')
    expect(formatTaskPrompt(first)).not.toContain('harbor task')

    // Both independent tasks for the same Bot are ready immediately, ordered by priority.
    expect(tasks.readyForBot().map(t => t.id)).toEqual([second.id, first.id])

    const linkedFirst = tasks.linkSession(first.id, first.version, 'sess-1')
    expect(linkedFirst).toMatchObject({ id: first.id, status: 'in_progress', sessionId: 'sess-1' })
    expect(tasks.linkSession(first.id, first.version, 'sess-duplicate')).toBeUndefined()

    for (const assigneeBotId of ['bot_2', null]) {
      expect(() => tasks.command({ action: 'edit', id: first.id, fields: { assigneeBotId } })).toThrow('无法直接改派')
    }
    expect(tasks.command({ action: 'edit', id: first.id, fields: { title: 'edited' } }))
      .toMatchObject({ sessionId: 'sess-1', assigneeBotId: 'bot_1' })

    // Downstream task stays blocked until the human marks `first` done.
    expect(tasks.readyForBot().map(t => t.id)).toEqual([second.id])
    tasks.command({ action: 'complete', id: first.id })
    expect(tasks.readyForBot().map(t => t.id)).toEqual([second.id, blocked.id])

    // Reopening a completed Bot-linked task (undo complete) preserves `sessionId` and returns to `in_progress`;
    // explicit `backlog` resets it back to `todo` and clears `sessionId`.
    const undone = tasks.command({ action: 'reopen', id: first.id })
    expect(undone).toMatchObject({ status: 'in_progress', sessionId: 'sess-1' })
    const reset = tasks.command({ action: 'backlog', id: first.id })
    expect(reset.status).toBe('todo')
    expect(reset.sessionId).toBeUndefined()

    const linkedSecond = tasks.linkSession(second.id, second.version, 'sess-2')
    expect(linkedSecond?.sessionId).toBe('sess-2')
    tasks.launchFailed(second.id, 'sess-2', '首条消息发送失败')
    expect(tasks.list().find(t => t.id === second.id)).toMatchObject({
      status: 'todo',
      sessionId: 'sess-2',
      launchError: '首条消息发送失败'
    })
    expect(tasks.readyForBot().map(t => t.id)).not.toContain(second.id)
    expect(tasks.command({ action: 'reopen', id: second.id }).launchError).toBeUndefined()
  } finally {
    tasks.close()
  }
})

it('checks newly added children and reopened dependencies again before linking', () => {
  const tasks = createTaskService(':memory:')
  try {
    const dep = tasks.command({ action: 'create', fields: { title: 'pre' } })
    tasks.command({ action: 'complete', id: dep.id })
    const parent = tasks.command({ action: 'create', fields: {
      title: 'parent', depends: [dep.id], assigneeBotId: 'bot'
    } })
    expect(tasks.readyForBot()).toEqual([parent])
    const child = tasks.command({ action: 'create', fields: { title: 'child', parent: parent.id } })
    expect(tasks.linkSession(parent.id, parent.version, 'too-early')).toBeUndefined()
    tasks.command({ action: 'complete', id: child.id })
    tasks.command({ action: 'reopen', id: dep.id })
    expect(tasks.linkSession(parent.id, parent.version, 'blocked')).toBeUndefined()
    tasks.command({ action: 'complete', id: dep.id })
    expect(tasks.linkSession(parent.id, parent.version, 'ready')?.sessionId).toBe('ready')
  } finally {
    tasks.close()
  }
})

it('manages one-way multi-session bookmarks, preserves them on reopen undo, and coexists cleanly with Bot auto-launch', () => {
  const tasks = createTaskService(':memory:')
  try {
    // 1. Create with pre-linked existing sessions transitions straight to in_progress and skips Bot auto-launch.
    const prelinked = tasks.command({
      action: 'create',
      fields: {
        title: 'Track existing project work',
        assigneeBotId: 'bot_1',
        sessionIds: ['proj-1', 'term-1', 'proj-1']
      }
    })
    expect(prelinked).toMatchObject({
      status: 'in_progress',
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
    expect(linked1).toMatchObject({ status: 'in_progress', sessionId: 'proj-fe', sessionIds: ['proj-fe'] })
    const linkedDup = tasks.command({ action: 'link', id: plain.id, sessionId: 'proj-fe' })
    expect(linkedDup.version).toBe(linked1.version)

    const linked2 = tasks.command({ action: 'link', id: plain.id, sessionId: 'proj-be' })
    expect(linked2).toMatchObject({ sessionId: 'proj-fe', sessionIds: ['proj-fe', 'proj-be'] })

    // 3. Complete + reopen (Toast Undo) preserves ALL sessionIds and restores in_progress.
    tasks.command({ action: 'complete', id: plain.id })
    const undone = tasks.command({ action: 'reopen', id: plain.id })
    expect(undone).toMatchObject({
      status: 'in_progress',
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

    // 6. Auto-launched task with launchError: adding a manual bookmark and retrying clears ONLY the failed session.
    const autoTask = tasks.command({
      action: 'create',
      fields: { title: 'Auto launch task', assigneeBotId: 'bot_1' }
    })
    const autoLinked = tasks.linkSession(autoTask.id, autoTask.version, 'bot-sess-failed')!
    expect(autoLinked.sessionIds).toEqual(['bot-sess-failed'])
    tasks.launchFailed(autoTask.id, 'bot-sess-failed', '首条消息发送失败')
    const withManual = tasks.command({ action: 'link', id: autoTask.id, sessionId: 'manual-proj' })
    expect(withManual).toMatchObject({
      status: 'todo',
      launchError: '首条消息发送失败',
      sessionIds: ['bot-sess-failed', 'manual-proj']
    })
    const retried = tasks.command({ action: 'reopen', id: autoTask.id })
    expect(retried).toMatchObject({
      status: 'todo',
      sessionId: 'manual-proj',
      sessionIds: ['manual-proj']
    })
    expect(retried.launchError).toBeUndefined()
    // Because manual-proj is still linked, auto-dispatch does not spawn a duplicate Bot conversation.
    expect(tasks.readyForBot().map((t) => t.id)).not.toContain(autoTask.id)
    // Unlinking manual-proj frees it for auto-dispatch again.
    tasks.command({ action: 'unlink', id: autoTask.id, sessionId: 'manual-proj' })
    expect(tasks.readyForBot().map((t) => t.id)).toContain(autoTask.id)
  } finally {
    tasks.close()
  }
})
