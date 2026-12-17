import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it, expect, afterEach } from 'vitest'
import { TaskCommandSchema, TaskPackageSchema, type TaskRecord } from '@harbor/contracts'
import { createTaskService, type TaskExecutor } from '../../../../core/linked-work/index.js'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
function report(summary: string) {
  return JSON.stringify({
    summary,
    reviewGuide: ['checked'],
    limitations: ['none'],
  })
}
function assertInvariants(t: TaskRecord) {
  if (t.status === 'in_progress') {
    expect(['queued', 'running', 'tracking', 'processing', 'discussing']).toContain(t.phase)
    expect(t.attention).toBeUndefined()
  } else if (t.status === 'needs_me') {
    expect(['approval', 'decision', 'review', 'failed']).toContain(t.attention)
    expect(t.phase).toBeUndefined()
  } else {
    expect(['todo', 'done', 'cancelled']).toContain(t.status)
    expect(t.phase).toBeUndefined()
    expect(t.attention).toBeUndefined()
  }
}
function setup(extra: Partial<TaskExecutor> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-task-'))
  const path = join(dir, 'tasks.db')
  const messages: string[] = []
  const outcomes = new Map<string, ReturnType<TaskExecutor['inspect']>>()
  let count = 0
  const executor: TaskExecutor = {
    async start(bot) {
      return bot + ++count
    },
    async send(_, text) {
      messages.push(text)
    },
    inspect: (id) => outcomes.get(id) ?? { status: 'running' },
    async release() {},
    ...extra
  }
  let db = createTaskService(path, executor)
  cleanups.push(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    path,
    get db() {
      return db
    },
    messages,
    outcomes,
    replace() {
      const previous = db
      db = createTaskService(path, executor, previous.handoff())
      previous.close()
    },
    restart() {
      db.close()
      db = createTaskService(path, executor)
    },
    async tick(at?: number) {
      db.tick(at)
      await Promise.resolve()
      await Promise.resolve()
    },
    make(title: string, bot = 'a', depends: number[] = []) {
      return db.command({ action: 'create', fields: { title, bot, depends } }).id
    }
  }
}
describe('Task ownership and workflows', () => {
  it('keeps user criteria and only revises the owner supplement across restarts', () => {
    const f = setup()
    const { id } = f.db.command({ action: 'track', session: 'orig',
      fields: { title: 'Example', bot: 'a', acceptance: 'User' } })
    const update = { action: 'update', id, author: 'a', session: 'orig', event: 'criteria', note: 'First' } as const
    const first = f.db.command(update)
    expect(first.acceptance).toBe('User\nFirst')
    expect(f.db.command(update).version).toBe(first.version)
    f.restart()
    expect(f.db.command({ ...update, note: 'Second' }).acceptance).toBe('User\nSecond')
    expect(() => f.db.command({ ...update, version: first.version })).toThrow()
    f.db.command({ action: 'edit', id, fields: { acceptance: 'Edited\nSecond' } })
    f.restart()
    expect(f.db.command(update).acceptance).toBe('Edited\nSecond\nFirst')
    expect(() => f.db.command({ ...update, note: 'x'.repeat(16000) })).toThrow()
    const review = f.db.command({ action: 'submit', id, session: 'orig', author: 'a', note: report('ok') })
    expect(review.delivery?.criteria).toBe('Edited\nSecond\nFirst')
    expect(() => f.db.command(update)).toThrow()
    f.restart()
    expect(f.db.list()[0]?.delivery?.criteria).toBe(review.delivery?.criteria)
  })

  it('restricts criteria to an authorized owner outside pending decisions', () => {
    const f = setup()
    const { id } = f.db.command({ action: 'track', session: 'orig', fields: { title: 'Example', bot: 'a' } })
    const update = { action: 'update', id, author: 'a', session: 'orig', event: 'criteria', note: 'Check' } as const
    for (const change of [{author: 'b'}, {author: undefined}, {session: 'other'}, {worker: 'w'}])
      expect(() => f.db.command({ ...update, ...change })).toThrow()
    f.db.command({ ...update, event: 'question' })
    expect(() => f.db.command(update)).toThrow()
    expect(f.db.list()[0]?.acceptance).toBe('')
  })

  it('keeps the same conversation in tracking after a user stop without replaying work', async () => {
    const f = setup()
    const id = f.make('work')
    f.db.command({action:'start', id})
    await f.tick()
    f.outcomes.set('a1', {status:'stopped'})
    await f.tick()
    f.restart()
    await f.tick()
    expect(f.db.list()[0]).toMatchObject({id, status:'in_progress', phase:'tracking', linked:['a1']})
    expect(f.db.list()[0]?.runs[0]?.error).toBeUndefined()
    expect(f.messages).toHaveLength(1)
  })

  it('hands off manual work in one versioned command and forwards instructions', async () => {
    const f = setup()
    const id = f.make('Manual', '')
    const { version } = f.db.command({ action: 'take', id })
    const fields = { bot: 'a' }
    expect(() => f.db.command({ action: 'delegate', id, version: version - 1, fields })).toThrow()
    expect(f.db.list()[0]).toMatchObject({ bot: '', phase: 'tracking', version })
    const task = f.db.command({ action: 'delegate', id, version, fields, note: 'Keep the fixtures' })
    expect(task).toMatchObject({ ...fields, phase: 'queued', version: version + 1 })
    await f.tick()
    expect(f.messages.join('')).toContain('Keep the fixtures')
  })

  it('ignores cancelled children only for implicit dependencies and protects reviews', () => {
    const f = setup()
    const id = f.make('Parent', '')
    const child = f.db.command({ action: 'create', fields: { title: 'Child', parent: id } }).id
    const other = f.make('Explicit', '', [child])
    f.db.command({ action: 'cancel', id: child })
    expect(() => f.db.command({ action: 'take', id: other })).toThrow()
    f.db.command({ action: 'take', id })
    expect(f.db.command({ action: 'reopen', id: child }).status).toBe('todo')
    f.db.command({ action: 'cancel', id: child })
    f.db.command({ action: 'submit', id, note: 'Ready' })
    expect(() => f.db.command({ action: 'archive', id })).toThrow()
  })

  it('never treats a status reply, partial evidence or an executor error as delivery', async () => {
    for (const text of [
      '现在进展如何？正在等待 Worker',
      '',
      report('partial'),
      '⚠ agent executor error: disconnected'
    ]) {
      const f = setup()
      const id = f.make('progress')
      f.db.command({ action: 'edit', id, fields: { acceptance: 'first\nsecond' } })
      f.db.command({ action: 'start', id })
      await f.tick()
      f.outcomes.set('a1', { status: 'finished', text })
      await f.tick()
      if (text.includes('executor error')) {
        expect(f.db.list()[0]).toMatchObject({ status: 'needs_me', attention: 'failed' })
      } else {
        expect(f.db.list()[0]).toMatchObject({ status: 'in_progress', phase: 'tracking' })
      }
      assertInvariants(f.db.list()[0]!)
      expect(() => f.db.command({ action: 'accept', id })).toThrow()
      await f.tick()
      expect(f.messages).toHaveLength(1)
    }
  })
  it('requires a linked Bot to submit actual evidence after an incomplete turn', async () => {
    const f = setup()
    const id = f.make('proof')
    f.db.command({ action: 'start', id })
    await f.tick()
    f.outcomes.set('a1', { status: 'finished', text: 'waiting for Worker' })
    await f.tick()
    const submit = { action: 'submit', id, author: 'a', session: 'a1' } as const
    expect(() => f.db.command({ ...submit, note: 'all done' })).toThrow()
    expect(f.db.command({ ...submit, note: report('ready') })).toMatchObject({
      status: 'needs_me',
      attention: 'review'
    })
    f.restart()
    expect(f.db.material(id)).toMatchObject({ summary: 'ready', reviewGuide: ['checked'] })
    f.db.command({ action: 'reject', id, note: 'more detail' })
    expect(f.db.material(id)).toBeUndefined()
    expect(f.messages).toHaveLength(1)
  })
  it('rejects unsafe links and forged file references and accepts a summary alone', async () => {
    const f = setup()
    const id = f.make('simple')
    f.db.command({ action: 'start', id })
    await f.tick()
    const submit = (payload: unknown) =>
      f.db.command({
        action: 'submit',
        id,
        session: 'a1',
        author: 'a',
        note: JSON.stringify(payload)
      })
    for (const artifact of [
      { type: 'browser', title: 'bad', url: 'javascript:alert(1)' },
      { type: 'link', title: 'bad', url: 'file:///private' },
      { type: 'image', title: 'bad', ref: '../../private' },
      { type: 'markdown', title: 'bad', ref: 'artifact://' + '1'.repeat(64) }
    ])
      expect(() => submit({ summary: 'test', artifacts: [artifact] })).toThrow()
    expect(f.db.list()[0]).toMatchObject({ status: 'in_progress', phase: 'running' })
    expect(submit({ summary: 'Completed' })).toMatchObject({
      status: 'needs_me',
      attention: 'review'
    })
    expect(() => submit({ summary: 'duplicate' })).toThrow()
    expect(f.db.material(id)?.summary).toBe('Completed')
  })
  it('plans without executing, then passes accepted results across bots and waits for review', async () => {
    const f = setup()
    const id = f.make('parent')
    f.db.command({ action: 'plan', id })
    await f.tick()
    f.outcomes.set('a1', {
      status: 'finished',
      text: '[{"title":"one"},{"title":"two","after":[1]}]'
    })
    await f.tick()
    expect(f.db.list().map((t) => t.status)).toEqual(['todo', 'todo', 'todo'])
    f.db.command({ action: 'edit', id: 3, fields: { bot: 'b' } })
    f.db.command({ action: 'workflow', id })
    await f.tick()
    expect(f.messages).toHaveLength(2)
    f.outcomes.set('a2', { status: 'waiting' })
    await f.tick()
    expect(f.db.list()[1]).toMatchObject({ status: 'needs_me', attention: 'approval' })
    f.db.command({
      action: 'submit',
      id: 2,
      author: 'a',
      session: 'a2',
      note: report('artifact-1')
    })
    await f.tick()
    expect(f.messages).toHaveLength(2)
    f.db.command({ action: 'accept', id: 2 })
    await f.tick()
    expect(f.messages[2]).toContain('artifact-1')
    f.db.command({
      action: 'submit',
      id: 3,
      author: 'b',
      session: 'b3',
      note: report('artifact-2')
    })
    await f.tick()
    f.db.command({ action: 'reject', id: 3, note: 'add tests' })
    await f.tick()
    expect(f.messages[3]).toContain('add tests')
    f.db.command({ action: 'submit', id: 3, author: 'b', session: 'b3', note: report('tested') })
    await f.tick()
    f.db.command({ action: 'accept', id: 3 })
    await f.tick()
    expect(f.messages[4]).toContain('tested')
  })
  it('rejects cycles, stale changes and invalid plans atomically', async () => {
    const f = setup()
    const id = f.make('first')
    const other = f.make('other', 'b', [id])
    expect(() => f.db.command({ action: 'edit', id, fields: { depends: [other] } })).toThrow()
    expect(f.db.list()[0]?.depends).toEqual([])
    f.db.command({ action: 'plan', id })
    expect(() => f.db.command({ action: 'comment', id, version: 1, note: 'old' })).toThrow()
    await f.tick()
    f.outcomes.set('a1', { status: 'finished', text: '[{"title":"broken","after":[1]}]' })
    await f.tick()
    expect(f.db.list()).toHaveLength(2)
    expect(f.db.list()[0]).toMatchObject({ status: 'needs_me', attention: 'failed' })
  })
  it('coalesces missed intervals, limits concurrency and never replays interrupted runs', async () => {
    const f = setup()
    const id = f.make('weekly')
    f.db.command({ action: 'schedule', id, at: 100, minutes: 1 })
    f.restart()
    await f.tick(180101)
    await f.tick(180102)
    expect(f.db.list()).toHaveLength(2)
    expect(f.db.list()[0]?.schedule?.at).toBe(240100)
    f.db.command({ action: 'unschedule', id })
    for (const bot of ['a', 'b', 'c', 'd']) f.db.command({ action: 'start', id: f.make(bot, bot) })
    await f.tick()
    expect(f.messages).toHaveLength(3)
    f.restart()
    expect(
      f.db.list().filter((t) => t.status === 'needs_me' && t.attention === 'failed')
    ).toHaveLength(3)
    await f.tick()
    expect(f.messages).toHaveLength(5)
  })
  it('persists one-time schedules and does not reuse deleted identities', async () => {
    const f = setup()
    const id = f.make('first')
    f.db.command({ action: 'archive', id })
    f.db.command({ action: 'delete', id })
    f.restart()
    const other = f.make('next')
    expect(other).toBeGreaterThan(id)
    f.db.command({ action: 'schedule', id: other, at: 300 })
    await f.tick(299)
    expect(f.messages).toHaveLength(0)
    await f.tick(300)
    expect(f.messages).toHaveLength(1)
  })
})

describe('conversation goals', () => {
  it('rejects outdated proposals, preserves the original goal and creates only a pending task', async () => {
    const f = setup()
    const session = 'chat'
    const author = 'a'
    const { id } = f.db.command({ action: 'track', session, fields: { title: 'Current', bot: author } })
    const suggest = { action: 'suggest', session, author, title: 'Check logs' } as const
    const previous = f.db.context(suggest).suggestion!
    const next = f.db.context({ ...suggest, note: 'Latest details' }).suggestion!
    const confirm = { action: 'confirm', session, proposalId: previous.id } as const
    expect(() => f.db.context(confirm, author)).toThrow()
    expect(f.db.list()).toHaveLength(1)
    const created = f.db.context({ ...confirm, proposalId: next.id }, author)
    expect(created.createdId).not.toBe(id)
    expect(f.db.context({ action: 'read', session }).task?.id).toBe(id)
    await f.tick()
    expect(f.db.list().find(t => t.id === created.createdId)).toMatchObject({
      description: 'Latest details', status: 'todo', bot: author, runs: []
    })
    expect(f.messages).toHaveLength(0)
  })

  it('keeps one goal through research, multiple workers, restart, recovery and review without dispatch', async () => {
    const f = setup()
    const author = 'bot'
    const session = 'research'
    const suggest = { action: 'suggest', session, author, title: 'RAG' } as const
    expect(f.db.context(suggest).suggestion?.title).toBe('RAG')
    f.db.context({ action: 'dismiss', session })
    expect(f.db.context(suggest).suggestion).toBeUndefined()
    expect(f.db.list()).toHaveLength(0)
    const fields = { title: '知识库', description: 'RAG 调研：混合检索', bot: author }
    expect(() => f.db.command({ action: 'create', author, fields })).toThrow()
    const { id } = f.db.command({ action: 'track', session, fields })
    expect(() => f.db.command({ action: 'track', session, fields })).toThrow()
    const update = {
      action: 'update',
      event: 'decision',
      id,
      author,
      session,
      note: '混合索引'
    } as const
    expect(() => f.db.command({ ...update, author: 'other' })).toThrow()
    f.db.command(update)
    f.db.command({ ...update, event: 'stage', note: '设计' })
    f.db.command({ ...update, event: 'question', note: '部署位置？' })
    expect(f.db.waitingForReply(session)?.id).toBe(id)
    expect(f.db.needsDecision(session)).toBe(true)
    expect(f.db.notificationState(session).paused).toBe(true)
    expect(f.db.waitingForReply('unrelated')).toBeUndefined()
    expect(() => f.db.command({ ...update, event: 'resolved', note: '本地' })).toThrow()
    f.db.command({ ...update, author: undefined, event: 'resolved', note: '本地',
      decision: 'D1', revision: 1, version: f.db.list()[0]!.version })
    f.db.command({ ...update, event: 'execution', worker: 'index', note: '构建索引' })
    f.db.command({ ...update, event: 'execution', worker: 'web', note: '实现搜索' })
    f.restart()
    await f.tick()
    const resume = { action: 'link', id, session: 'next' } as const
    const goal = f.db.command(resume)
    expect(goal).toMatchObject({
      description: fields.description,
      stage: '设计',
      status: 'in_progress',
      phase: 'tracking'
    })
    expect(goal.pending).toBeUndefined()
    expect(goal.history.flatMap((h) => h.worker ?? [])).toEqual(['index', 'web'])
    expect(f.db.command(resume).version).toBe(goal.version)
    f.db.command({
      ...update,
      session: 'next',
      event: 'deliverable',
      note: '测试通过，见 docs/search'
    })
    f.db.command({ action: 'submit', id, author, session: 'next', note: report('已交付') })
    expect(() => f.db.command({ action: 'accept', id, author, session: 'next' })).toThrow()
    f.db.command({ action: 'accept', id })
    await f.tick()
    expect(f.db.context({ action: 'read', session }).task).toBeUndefined()
    expect(f.db.list()).toHaveLength(1)
    expect(f.messages).toHaveLength(0)
    expect(f.outcomes.size).toBe(0)
  })
  it('switches atomically and revokes updates from detached sessions', async () => {
    const f = setup()
    const session = 'chat'
    const id = f.make('first')
    const other = f.make('second')
    f.db.command({ action: 'link', session, id })
    expect(() => f.db.command({ action: 'link', session, id: other, version: 0 })).toThrow()
    expect(f.db.context({ action: 'read', session }).task?.id).toBe(id)
    f.db.command({ action: 'link', session, id: other })
    const update = {
      action: 'update',
      event: 'progress',
      session,
      author: 'a',
      note: 'test'
    } as const
    expect(() => f.db.command({ ...update, id })).toThrow()
    f.db.command({ action: 'unlink', session, id: other })
    expect(() => f.db.command({ ...update, id: other })).toThrow()
    f.restart()
    await f.tick()
    expect(f.db.context({ action: 'read', session }).task).toBeUndefined()
    expect(f.messages).toEqual([])
  })
})

describe('Decision continuation', () => {
  it('resumes the asking session exactly once, not the newest binding or previous turn', async () => {
    let seq = 10
    const turns: [string, string][] = []
    const f = setup({
      turnSequence: () => seq,
      async send(session, text) { turns.push([session, text]) }
    })
    const { id } = f.db.command({ action: 'track', fields: { title: 'Design', bot: 'a' }, session: 'first' })
    f.db.command({ action: 'link', id, session: 'second' })
    const q = f.db.command({ action: 'update', event: 'question', session: 'first', author: 'a',
      id, note: 'Choose', choices: [{ question: 'Layout', options: ['Tabs', 'List'] }] })
    f.restart()
    expect(f.db.list()[0]?.pending).toBe('Choose')
    const decide = { action: 'answer' as const, id, selections: [1], version: q.version }
    expect(() => f.db.command({ ...decide, author: 'a' })).toThrow()
    expect(() => f.db.command({ ...decide, selections: [] })).toThrow()
    expect(() => f.db.command({ ...decide, session: 'second' })).toThrow()
    expect(() => f.db.command({ action: 'submit', id, note: 'ok' })).toThrow()
    const v = f.db.command({ action: 'comment', id, note: 'progress?' }).version
    expect(turns).toHaveLength(0)
    expect(() => f.db.command(decide)).toThrow()
    f.outcomes.set('first', { status: 'finished', text: 'previous' })
    f.db.command({ ...decide, version: v })
    expect(() => f.db.command({ ...decide, version: v })).toThrow()
    await f.tick()
    await f.tick()
    expect(f.db.list()[0]).toMatchObject({ status: 'in_progress', phase: 'running' })
    expect(turns).toHaveLength(1)
    expect(turns[0]?.[0]).toBe('first')
    expect(turns[0]?.[1]).toContain('Layout → List')
    seq++
    f.outcomes.set('first', { status: 'finished', text: 'continued' })
    await f.tick()
    f.restart()
    await f.tick()
    expect(turns).toHaveLength(1)
    expect(f.db.list()[0]).toMatchObject({
      status: 'in_progress',
      phase: 'tracking',
      runs: [{ session: 'first', result: 'continued' }]
    })
    expect(f.db.list()[0]?.pending).toBeUndefined()
  })

  it('keeps the answer on failed send and retries without asking again', async () => {
    let fail = true
    const f = setup({ async send() { if (fail) throw Error('offline') } })
    const { id } = f.db.command({ action: 'track', fields: { title: 'Design', bot: 'a' }, session: 'ask' })
    const q = f.db.command({ action: 'update', event: 'question', session: 'ask', id, note: 'Where?' })
    const answer = { action: 'answer', id, note: 'Here', version: q.version } as const
    f.db.command(answer)
    await f.tick()
    await f.tick()
    expect(f.db.list()[0]).toMatchObject({
      status: 'needs_me',
      attention: 'failed'
    })
    expect(f.db.list()[0]?.pending).toBeUndefined()
    fail = false
    f.db.command({ action:'start', id, version: f.db.list()[0]!.version })
    await f.tick()
    expect(f.db.list()[0]?.pending).toBeUndefined()
    expect(f.db.list()[0]?.runs.at(-1)?.session).toBe('ask')
  })

  it('rejects unlinked sessions without consuming the decision', () => {
    const f = setup({ checkResume() { throw Error('busy') } })
    const { id } = f.db.command({ action: 'track', fields: { title: 'Design', bot: 'a' }, session: 'ask' })
    const q = f.db.command({ action: 'update', event: 'question', session: 'ask', id, note: 'Where?' })
    const answer = { action: 'answer', id, note: 'Here', version: q.version } as const
    const unlinked = f.db.command({ action: 'unlink', id, session: 'ask' })
    expect(() => f.db.command({ ...answer, version: unlinked.version })).toThrow('关联')
    expect(f.db.list()[0]?.pending).toBe('Where?')
    expect(f.messages).toHaveLength(0)
  })
})

it('binds each decision to one current user turn, revision and session without dispatch', async () => {
  const turn = { seq: 12, prompt: '', message: '', finished: false }
  const f = setup({ latestTurn: () => turn })
  const session = 'chat'
  const { id } = f.db.command({ action:'track', session, fields:{ bot:'a', title:'LAN' } })
  const base = { action:'update', session, id, author:'a' } as const
  const choices = [
    { question:'部署', options:['本地','云端'] },
    { question:'布局', options:['标签','分组'] }
  ]
  const ask = { ...base, event:'question', note:'两个问题', choices } as const
  const first = f.db.command(ask)
  expect(() => f.db.command(ask)).toThrow()
  expect(f.db.prepareTurn('elsewhere', 'a', 'hi')).toBeUndefined()
  turn.prompt = 'D1 确认 本地'
  Object.assign(turn, f.db.prepareTurn(session,'a',turn.prompt))
  const resolve = { ...base, event:'resolved', decision:'D1', revision:1, note:'本地',
    message:turn.message, quote:'D1 确认 本地' } as const
  expect(() => f.db.command({ ...resolve, author:'b' })).toThrow()
  expect(() => f.db.command({ ...resolve, session:'other' })).toThrow()
  expect(() => f.db.command({ ...resolve, quote:'Task #' })).toThrow()
  expect(() => f.db.command({ ...resolve, revision:2 })).toThrow()
  const partial = f.db.command(resolve)
  expect(partial.pending).toBe('布局')
  expect(partial.history.at(-1)).toMatchObject({sourceSeq:12, decisions:['D1']})
  expect(() => f.db.command(resolve)).toThrow()
  expect(() => f.db.command({action:'answer', id, version:first.version, selections:[0,0]})).toThrow()
  const revise = { ...base, event:'revised' as const, decision:'D2', revision:1, note:'布局修改',
    choices:[{question:'主机布局', options:['列表','分栏']}] }
  const revised = f.db.command(revise)
  expect(() => f.db.command(revise)).toThrow()
  expect(() => f.db.command({...resolve, decision:'D2', revision:2})).toThrow()
  turn.finished = true
  expect(f.db.context({session,action:'read'}).needsSync).toBe(true)
  f.restart()
  await f.tick()
  expect(f.db.list()[0]?.pending).toBe('主机布局')
  expect(f.messages).toHaveLength(0)
  f.db.command({action:'answer', id, version:revised.version, selections:[1]})
  await f.tick()
  expect(f.messages).toHaveLength(1)
  expect(f.messages[0]).toContain('主机布局 → 分栏')
})

it('keeps interrupted decisions until a new explicit reply, never replays chat turns', async () => {
  const turn = { seq: 1, prompt: '', message: '', finished: false }
  const f = setup({ latestTurn: () => turn })
  const session = 'rd'
  const { id } = f.db.command({ action:'track', session, fields:{ bot:'a', title:'LAN' } })
  const base = { action:'update', session, id, author:'a' } as const
  f.db.command({...base,event:'question',note:'部署位置？'})
  turn.prompt = '先讨论'
  Object.assign(turn, f.db.prepareTurn(session,'a',turn.prompt))
  const old = turn.message
  turn.finished = true
  const answer = { ...base, event:'resolved', decision:'D1', revision:1, note:'本地', message:old, quote:'先讨论' } as const
  expect(() => f.db.command(answer)).toThrow()
  f.restart()
  turn.finished = false
  turn.prompt = 'D1 确认 本地'
  Object.assign(turn, f.db.prepareTurn(session,'a',turn.prompt))
  expect(turn.message).not.toBe(old)
  expect(() => f.db.command({...answer, quote:'本地'})).toThrow()
  const task = f.db.command({...answer, quote:turn.prompt,message:turn.message})
  await f.tick()
  expect(task.pending).toBeUndefined()
  expect(task.runs).toEqual([])
  expect(f.messages).toEqual([])
  expect(f.db.prepareTurn(session,'a','hi')).toBeUndefined()
})

it('dismisses a wait without deciding, then requires fresh confirmation after restart', async () => {
  const turns: {seq:number; prompt:string; message:string; scope:string[]; finished:boolean}[] = []
  const f = setup({latestTurn: (_, through = Infinity) => turns.findLast(t => t.seq <= through)})
  const session = 'rd'
  const {id} = f.db.command({action:'track', session, fields:{bot:'a',title:'Hub'}})
  const base = {action:'update',id,session,author:'a'} as const
  const q = f.db.command({...base,event:'question',note:'采用 Hub？'})
  function chat(prompt:string) {
    const context = f.db.prepareTurn(session,'a',prompt)!
    turns.push({seq:turns.length+1, prompt, ...context, finished:false})
    return context
  }
  const first = chat('D1 确认 选择 Hub')
  turns[0]!.finished = true
  expect(f.db.prepareTurn(session,'a','')).toBeUndefined()
  const dismiss = {action:'discuss',session,id,version:q.version} as const
  expect(() => f.db.command({...dismiss,author:'a'})).toThrow()
  const discussion = f.db.command(dismiss)
  expect(discussion.pending).toBeUndefined()
  expect(discussion.discussion).toBe('采用 Hub？')
  expect(() => f.db.command({...base,event:'stage',note:'开工'})).toThrow()
  expect(() => f.db.command({...base,action:'submit',note:report('done')})).toThrow()
  expect(() => f.db.command({action:'answer',id,version:q.version,note:'yes'})).toThrow()
  f.restart()
  expect(f.db.list()[0]?.discussion).toBe('采用 Hub？')
  expect(chat('怎么还在等待？').suffix).not.toContain(first.message)
  const resolve = {...base,event:'resolved',decision:'D1',revision:1,message:first.message,
    quote:'D1 确认 选择 Hub',note:'选择 Hub'} as const
  expect(() => f.db.command({...resolve,quote:'怎么还在等待？'})).toThrow()
  expect(() => f.db.command(resolve)).toThrow()
  const result = f.db.command({...resolve, message:chat('D1 确认 选择 Hub').message})
  expect(result.history.at(-1)?.sourceSeq).toBe(3)
  expect(result.discussion).toBeUndefined()
  expect(result.pending).toBeUndefined()
  expect(() => f.db.command(resolve)).toThrow()
  expect(() => f.db.command({...base,event:'stage',note:'开工'})).toThrow()
  await f.tick()
  expect(f.messages).toEqual([])
  expect(result.runs).toEqual([])
  turns.at(-1)!.finished = true
  await f.tick()
  await f.tick()
  expect(f.messages).toHaveLength(1)
  expect(f.db.list()[0]?.runs.at(-1)?.session).toBe(session)
})

it('invalidates prior sources on unlink and on proposal revision', () => {
  const session = 'rd'
  const turn = {seq: 1, prompt:'同意', finished:false, message:''}
  const f = setup({latestTurn:()=>turn})
  const {id} = f.db.command({action:'track',session,fields:{bot:'a',title:'Hub'}})
  const base = {action:'update',id,session,author:'a'} as const
  f.db.command({...base,event:'question',note:'布局？'})
  Object.assign(turn,f.db.prepareTurn(session,'a',turn.prompt))
  const resolve = {...base,event:'resolved',message:turn.message,decision:'D1',revision:1,quote:'同意',note:'确认'} as const
  f.db.command({action:'unlink',id,session})
  f.db.command({action:'link',id,session})
  expect(() => f.db.command(resolve)).toThrow()
  Object.assign(turn,f.db.prepareTurn(session,'a',turn.prompt))
  f.db.command({...base,event:'revised',decision:'D1',revision:1,note:'改为分组？'})
  expect(() => f.db.command({...resolve,revision:2,message:turn.message})).toThrow()
})

it('rejects unscoped pre-upgrade messages even after the original question', () => {
  const session = 'rd'
  const legacy = {seq: 443, prompt:'继续吧', message:'00000000-0000-4000-8000-000000000001', time:0, finished:true}
  const now = {seq:457,prompt:'怎么还在等待？',message:'current',time:Date.now()+100,finished:false}
  const f = setup({latestTurn:(_, through = Infinity)=>through>=457 ? now : through>=443 ? legacy : undefined})
  const {id} = f.db.command({action:'track',session,fields:{bot:'a',title:'LAN'}})
  const base = {action:'update',id,session,author:'a'} as const
  const q = f.db.command({...base,event:'question',note:'按原方案执行？'})
  const answer = {...base,event:'resolved',message:legacy.message,decision:'D1',revision:1,quote:'继续吧',note:'原方案'} as const
  expect(() => f.db.command(answer)).toThrow()
  legacy.time = q.history.at(-1)!.time+1
  expect(() => f.db.command(answer)).toThrow()
})

it('does not run crash recovery or replay an assignment during a live task handoff', async () => {
  const f = setup()
  const id = f.make('continuity')
  f.db.command({ action: 'start', id })
  f.db.tick()
  expect(() => f.replace()).toThrow('dispatch in progress')
  await new Promise(resolve => setImmediate(resolve))
  f.replace()
  await f.tick()
  expect(f.messages).toHaveLength(1)
  expect(f.db.list()[0]).toMatchObject({
    id,
    status: 'in_progress',
    phase: 'running',
    runs: [{ session: 'a1' }]
  })
  f.outcomes.set('a1', { status: 'finished', text: 'done' })
  await f.tick()
  expect(f.db.list()[0]).toMatchObject({ status: 'in_progress', phase: 'tracking' })
  expect(f.messages).toHaveLength(1)
})

describe('v2 5-status state machine invariants and SQLite migration', () => {
  it('enforces strict 5-status + phase/attention invariants across all lifecycle transitions', async () => {
    const turn = { seq: 1, prompt: 'D1 确认 方案 A', message: '', finished: false }
    const f = setup({ latestTurn: () => turn })
    const { id } = f.db.command({ action: 'create', fields: { title: 'State machine', bot: 'a' } })
    const get = () => f.db.list().find((t) => t.id === id)!

    // todo
    expect(get()).toMatchObject({ status: 'todo' })
    assertInvariants(get())

    // queued -> running -> approval -> running
    f.db.command({ action: 'start', id })
    expect(get()).toMatchObject({ status: 'in_progress', phase: 'queued' })
    assertInvariants(get())
    await f.tick()
    expect(get()).toMatchObject({ status: 'in_progress', phase: 'running' })
    assertInvariants(get())
    f.outcomes.set('a1', { status: 'waiting' })
    await f.tick()
    expect(get()).toMatchObject({ status: 'needs_me', attention: 'approval' })
    assertInvariants(get())
    f.outcomes.set('a1', { status: 'running' })
    await f.tick()
    expect(get()).toMatchObject({ status: 'in_progress', phase: 'running' })
    assertInvariants(get())

    // finish work turn without submit -> tracking
    f.outcomes.set('a1', { status: 'finished', text: 'working' })
    await f.tick()
    expect(get()).toMatchObject({ status: 'in_progress', phase: 'tracking' })
    assertInvariants(get())

    // question -> needs_me(decision) -> discuss -> in_progress(discussing) -> revised -> needs_me(decision)
    const q = f.db.command({
      action: 'update',
      event: 'question',
      id,
      author: 'a',
      session: 'a1',
      note: '选择哪套方案？'
    })
    expect(q).toMatchObject({ status: 'needs_me', attention: 'decision', pending: '选择哪套方案？' })
    assertInvariants(q)

    const disc = f.db.command({ action: 'discuss', id, version: q.version, session: 'a1' })
    expect(disc).toMatchObject({
      status: 'in_progress',
      phase: 'discussing',
      discussion: '选择哪套方案？'
    })
    assertInvariants(disc)

    const rev = f.db.command({
      action: 'update',
      event: 'revised',
      id,
      author: 'a',
      session: 'a1',
      decision: 'D1',
      revision: 1,
      note: '方案 A 还是方案 B？'
    })
    expect(rev).toMatchObject({ status: 'needs_me', attention: 'decision' })
    assertInvariants(rev)

    // The last chat decision queues exactly one continuation.
    Object.assign(turn, f.db.prepareTurn('a1', 'a', turn.prompt))
    const resolved = f.db.command({
      action: 'update',
      event: 'resolved',
      id,
      author: 'a',
      session: 'a1',
      decision: 'D1',
      revision: 2,
      message: turn.message,
      quote: 'D1 确认 方案 A',
      note: '方案 A'
    })
    expect(resolved).toMatchObject({ status: 'in_progress', phase: 'queued' })
    assertInvariants(resolved)

    // manual plain-text submit -> unified TaskDelivery { summary } & needs_me(review)
    const manualId = f.make('Manual task', '')
    const submitted = f.db.command({ action: 'submit', id: manualId, note: '已完成手动核查' })
    expect(submitted).toMatchObject({ status: 'needs_me', attention: 'review' })
    assertInvariants(submitted)
    const delivery = f.db.material(manualId) as unknown as Record<string, unknown>
    expect(delivery.summary).toBe('已完成手动核查')
    expect(delivery.artifact).toBeUndefined()
    expect(delivery.evidence).toBeUndefined()
    expect(delivery.verification).toBeUndefined()
    expect(delivery.risks).toBeUndefined()

    // reject -> todo (unlinked) / accept -> done / cancel -> cancelled
    const rejected = f.db.command({ action: 'reject', id: manualId, note: '补充截图' })
    expect(rejected).toMatchObject({ status: 'todo' })
    assertInvariants(rejected)
    f.db.command({ action: 'submit', id: manualId, note: '已补截图' })
    const done = f.db.command({ action: 'accept', id: manualId })
    expect(done).toMatchObject({ status: 'done' })
    assertInvariants(done)

    const cancelId = f.make('Cancelable')
    const cancelled = f.db.command({ action: 'cancel', id: cancelId })
    expect(cancelled).toMatchObject({ status: 'cancelled' })
    assertInvariants(cancelled)
  })

  it('idempotently migrates legacy SQLite statuses and legacy TaskReport deliveries on startup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-migrate-'))
    const dbPath = join(dir, 'tasks.db')
    const baseFields = {
      description: '',
      acceptance: '',

      bot: 'a',
      priority: 2,
      tags: [],
      parent: null,
      depends: [],
      due: null,
      source: '',
      archived: false,
      created: 1,
      author: 'user',
      version: 1,
      runs: [] as unknown[],
      history: [{ time: 1, action: 'create', note: '', author: 'user' }] as unknown[]
    }
    const rawDb = new DatabaseSync(dbPath)
    rawDb.exec('CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
    rawDb.exec(
      'CREATE TABLE task_deliveries(task INTEGER, version INTEGER, data TEXT NOT NULL, PRIMARY KEY(task,version))'
    )
    const insertTask = rawDb.prepare('INSERT INTO tasks(id, data) VALUES(?, ?)')
    const insertDelivery = rawDb.prepare('INSERT INTO task_deliveries(task, version, data) VALUES(?, ?, ?)')

    insertTask.run(1, JSON.stringify({ ...baseFields, id: 1, title: 'queued', status: 'queued' }))
    insertTask.run(2, JSON.stringify({ ...baseFields, id: 2, title: 'running', status: 'running' }))
    insertTask.run(3, JSON.stringify({ ...baseFields, id: 3, title: 'tracking', status: 'tracking' }))
    insertTask.run(
      4,
      JSON.stringify({
        ...baseFields,
        id: 4,
        title: 'tracking+pending',
        status: 'tracking',
        pending: 'Use SQLite?'
      })
    )
    insertTask.run(
      5,
      JSON.stringify({
        ...baseFields,
        id: 5,
        title: 'tracking+discussion',
        status: 'tracking',
        discussion: 'Discussing layout'
      })
    )
    insertTask.run(
      6,
      JSON.stringify({
        ...baseFields,
        id: 6,
        title: 'pendingEvent+discussing',
        status: 'tracking',
        pendingEvent: 1,
        discussing: true,
        history: [
          { time: 1, action: 'create', note: '', author: 'user' },
          { time: 2, action: 'question', note: 'From event', author: 'a' }
        ]
      })
    )
    insertTask.run(7, JSON.stringify({ ...baseFields, id: 7, title: 'waiting', status: 'waiting' }))
    insertTask.run(
      8,
      JSON.stringify({
        ...baseFields,
        id: 8,
        title: 'review',
        status: 'review',
        deliveryVersion: 2
      })
    )
    insertDelivery.run(
      8,
      2,
      JSON.stringify({
        summary: 'Legacy summary',
        changes: [{ projectName: 'api', commit: '1'.repeat(40) }, { projectName: 'web', commit: '2'.repeat(40) }],
        artifact: 'Legacy artifact report',
        evidence: ['check 1'],
        verification: 'pnpm test passed',
        risks: 'Desktop only'
      })
    )
    insertTask.run(9, JSON.stringify({ ...baseFields, id: 9, title: 'failed', status: 'failed' }))
    insertTask.run(
      10,
      JSON.stringify({
        ...baseFields,
        id: 10,
        title: 'embedded-legacy',
        status: 'review',
        delivery: {
          summary: '手动提交',
          artifact: 'Manual body',
          commit: '3'.repeat(40),
          evidence: [],
          verification: '请人工核实',
          risks: '未提供'
        }
      })
    )
    rawDb.close()

    const executor: TaskExecutor = {
      async start() {
        return 's1'
      },
      async send() {},
      inspect: () => ({ status: 'running' }),
      async release() {}
    }

    // Pass handoff so running/waiting rows are NOT crash-recovered during migration assertion
    let current = createTaskService(dbPath, executor, {
      sequence: 10,
      suggestions: new Map(),
      dismissed: new Map()
    })
    cleanups.push(() => {
      current.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const byId = (id: number) => current.list().find((t) => t.id === id)!
    for (const row of current.list()) assertInvariants(row)

    expect(byId(1)).toMatchObject({ status: 'in_progress', phase: 'queued' })
    expect(byId(2)).toMatchObject({ status: 'in_progress', phase: 'running' })
    expect(byId(3)).toMatchObject({ status: 'in_progress', phase: 'tracking' })
    expect(byId(4)).toMatchObject({ status: 'needs_me', attention: 'decision', pending: 'Use SQLite?' })
    expect(byId(5)).toMatchObject({
      status: 'in_progress',
      phase: 'discussing',
      discussion: 'Discussing layout'
    })
    expect(byId(6)).toMatchObject({
      status: 'in_progress',
      phase: 'discussing',
      discussion: 'From event'
    })
    expect(byId(7)).toMatchObject({ status: 'needs_me', attention: 'approval' })
    expect(byId(8)).toMatchObject({ status: 'needs_me', attention: 'review' })
    expect(byId(9)).toMatchObject({ status: 'needs_me', attention: 'failed' })

    const migratedDelivery = current.material(8) as unknown as Record<string, unknown>
    expect(migratedDelivery.summary).toContain('Legacy summary')
    expect(migratedDelivery.summary).toContain('api · ' + '1'.repeat(40))
    expect(migratedDelivery.summary).toContain('web · ' + '2'.repeat(40))
    expect(migratedDelivery.changes).toBeUndefined()
    expect(migratedDelivery.summary).toContain('Legacy artifact report')
    expect(migratedDelivery.summary).toContain('check 1')
    expect(migratedDelivery.summary).toContain('pnpm test passed')
    expect(migratedDelivery.limitations).toEqual(['Desktop only'])
    expect(migratedDelivery.artifact).toBeUndefined()
    expect(migratedDelivery.verification).toBeUndefined()
    expect(migratedDelivery.risks).toBeUndefined()
    expect(migratedDelivery.evidence).toBeUndefined()

    const embeddedDelivery = current.material(10) as unknown as Record<string, unknown>
    expect(embeddedDelivery.summary).toBe('Manual body\n\n' + '3'.repeat(40))
    expect(embeddedDelivery.commit).toBeUndefined()
    expect(embeddedDelivery.limitations).toBeUndefined()
    expect(embeddedDelivery.artifact).toBeUndefined()

    // Persist on save & verify idempotency across restart
    current.command({ action: 'comment', id: 3, note: 'persist migrated shape' })
    const snapshot = structuredClone(current.list())
    current.close()

    current = createTaskService(dbPath, executor, {
      sequence: 10,
      suggestions: new Map(),
      dismissed: new Map()
    })
    expect(current.list()).toEqual(snapshot)
  })

  it('keeps an open run in decision/discussing counted as busy and surfaces mid-run tool approvals', async () => {
    const f = setup()
    const first = f.make('First on bot a', 'a')
    const second = f.make('Second on bot a', 'a')
    f.db.command({ action: 'start', id: first })
    f.db.command({ action: 'start', id: second })
    await f.tick()

    // First task is running on session a1; second stays queued
    expect(f.db.list().find((t) => t.id === first)).toMatchObject({
      status: 'in_progress',
      phase: 'running'
    })
    expect(f.db.list().find((t) => t.id === second)).toMatchObject({
      status: 'in_progress',
      phase: 'queued'
    })
    expect(f.messages).toHaveLength(1)

    // Mid-run, Bot asks a blocking question -> status transitions to needs_me/decision while run is still open
    const asked = f.db.command({
      action: 'update',
      event: 'question',
      id: first,
      author: 'a',
      session: 'a1',
      note: 'Confirm API shape?'
    })
    expect(asked).toMatchObject({ status: 'needs_me', attention: 'decision' })
    assertInvariants(asked)

    // Scheduler tick MUST NOT dispatch second task to the same Bot while first run is still open
    await f.tick()
    expect(f.messages).toHaveLength(1)
    expect(f.db.list().find((t) => t.id === second)).toMatchObject({
      status: 'in_progress',
      phase: 'queued'
    })

    // If the open run hits a tool approval while in needs_me/decision, surface needs_me/approval
    f.outcomes.set('a1', { status: 'waiting' })
    await f.tick()
    const waiting = f.db.list().find((t) => t.id === first)!
    expect(waiting).toMatchObject({ status: 'needs_me', attention: 'approval', pending: 'Confirm API shape?' })
    assertInvariants(waiting)

    // Invoking discuss during active approval moves pending -> discussion without clobbering approval
    const discussed = f.db.command({
      action: 'discuss',
      id: first,
      version: waiting.version,
      session: 'a1'
    })
    expect(discussed).toMatchObject({
      status: 'needs_me',
      attention: 'approval',
      discussion: 'Confirm API shape?'
    })
    assertInvariants(discussed)

    // Once approval clears and session resumes running, restore in_progress/discussing (still blocking bot a)
    f.outcomes.set('a1', { status: 'running' })
    await f.tick()
    const resumed = f.db.list().find((t) => t.id === first)!
    expect(resumed).toMatchObject({
      status: 'in_progress',
      phase: 'discussing',
      discussion: 'Confirm API shape?'
    })
    assertInvariants(resumed)
    expect(f.messages).toHaveLength(1)

    // Once the first run finishes, bot a becomes free and second queued task dispatches
    f.outcomes.set('a1', { status: 'finished', text: 'paused for discussion' })
    await f.tick()
    expect(f.db.list().find((t) => t.id === first)).toMatchObject({
      status: 'in_progress',
      phase: 'discussing'
    })
    expect(f.db.list().find((t) => t.id === second)).toMatchObject({
      status: 'in_progress',
      phase: 'running'
    })
    expect(f.messages).toHaveLength(2)
  })
})

describe('Adaptive task stages', () => {
  it('supports personal tasks without a Bot, conversation or delivery', () => {
    const f = setup()
    const id = f.make('Follow up', '')
    expect(f.db.command({ action: 'take', id })).toMatchObject({ status: 'in_progress', phase: 'tracking' })
    expect(f.db.command({ action: 'complete', id })).toMatchObject({ status: 'done', runs: [] })
    expect(() => f.db.command({ action: 'complete', id: f.make('Bot work') })).toThrow()
    expect(f.messages).toEqual([])
  })

  it('honors explicitly requested approval stages, supports changes, and keeps final acceptance separate', async () => {
    const f = setup()
    const id = f.make('Product')
    f.db.command({ action: 'start', id })
    await f.tick()
    expect(f.messages[0]).toContain('--event checkpoint')
    const update = { action: 'update', session: 'a1', author: 'a', id } as const
    const stage = { ...update, event: 'stage' } as const
    const steps = [{ title: 'Product', review: true }, { title: 'UI', review: true }, { title: 'Build' }]
    f.db.command({ ...stage, steps, note: 'Product' })
    const submit = { action: 'submit', session: 'a1', author: 'a', id, note: report('Ready') } as const
    expect(() => f.db.command(submit)).toThrow()
    expect(() => f.db.command({ ...stage, note: 'UI' })).toThrow()
    expect(() => f.db.command({ ...stage, note: 'Product', steps: steps.slice(0, 1) })).toThrow()
    const checkpoint = async (note: string) => {
      f.db.command({ ...update, event: 'checkpoint', note })
      f.outcomes.set('a1', { status: 'finished' })
      await f.tick()
      await f.tick()
      const current = f.db.list()[0]!
      expect(current).toMatchObject({ status: 'needs_me', attention: 'decision', checkpoint: true, pending: note })
      return { action: 'answer', version: current.version, id } as const
    }
    const first = await checkpoint('Proposal')
    f.restart()
    expect(() => f.db.command(first)).toThrow()
    expect(() => f.db.command({ ...first, verdict: 'revise' })).toThrow()
    expect(() => f.db.command({ ...first, verdict: 'approve', author: 'a' })).toThrow()
    f.db.command({ ...first, verdict: 'revise', note: 'Simplify' })
    await f.tick()
    expect(f.messages.at(-1)).toContain('Simplify')
    expect(() => f.db.command({ ...stage, note: 'UI' })).toThrow()
    const revised = await checkpoint('New proposal')
    f.db.command({ ...revised, verdict: 'approve' })
    await f.tick()
    expect(() => f.db.command({ ...revised, verdict: 'approve' })).toThrow()
    expect(() => f.db.command({ ...stage, note: 'Build' })).toThrow()
    f.db.command({ ...stage, note: 'UI', steps: [...steps, { title: 'Test' }] })
    expect(() => f.db.command(submit)).toThrow()
    const ui = await checkpoint('Preview')
    f.db.command({ ...ui, verdict: 'approve' })
    await f.tick()
    f.db.command({ ...stage, note: 'Build' })
    expect(() => f.db.command(submit)).toThrow()
    f.db.command({ ...stage, note: 'Test' })
    expect(f.db.command(submit)).toMatchObject({ status: 'needs_me', attention: 'review' })
    expect(f.db.command({ action: 'accept', id }).status).toBe('done')
  })
})

it('saves recurring rules atomically and resumes without replaying paused intervals', async () => {
  const f = setup()
  const create = { action: 'create', at: 100, minutes: 20, fields: { title: 'Scan', bot: 'a' } } as const
  expect(() => f.db.command({ ...create, fields: { title: 'Missing Bot' } })).toThrow()
  expect(f.db.list()).toHaveLength(0)
  const rule = f.db.command(create)
  const paused = f.db.command({ action: 'pause', id: rule.id, version: rule.version })
  f.restart()
  await f.tick(200)
  expect(f.messages).toHaveLength(0)
  expect(() => f.db.command({ action: 'resume', id: rule.id, version: rule.version })).toThrow()
  const edit = f.db.command({ ...create, action: 'edit', id: rule.id, version: paused.version, minutes: 10 })
  expect(edit.schedule?.paused).toBe(true)
  const resumed = f.db.command({ action: 'resume', id: rule.id, version: edit.version })
  expect(resumed.schedule!.at).toBeGreaterThan(Date.now())
  await f.tick(resumed.schedule!.at)
  expect(f.db.list()[1]?.author).toBe('schedule #' + rule.id)
  expect(f.messages).toHaveLength(1)
})

it('keeps shared decisions blocked through inquiry, restart, partial skip and explicit re-request', async () => {
  const turn = {seq: 1, prompt: '先弄清楚为什么带了 collectionKey 表现不一样', finished: false, message: ''}
  const f = setup({latestTurn: () => turn})
  const session = 'origin'
  const {id} = f.db.command({action:'track', session, fields:{bot:'a', title:'底栏'}})
  const base = {action:'update', session, id, author:'a'} as const
  const q = f.db.command({...base, event:'question', note:'方向和顺序', choices:[
    {question:'方向', options:['A','B']}, {question:'顺序', options:['左','右']}
  ]})
  Object.assign(turn, f.db.prepareTurn(session,'a',turn.prompt))
  f.db.replySent(session, q.version)
  expect(f.db.list()[0]).toMatchObject({phase:'processing', discussion:'方向和顺序'})
  const first = {...base, decision:'D1', revision:1, message:turn.message, quote:turn.prompt, note:'A'} as const
  expect(() => f.db.command({...first,event:'resolved'})).toThrow()
  expect(() => f.db.command({...first,event:'skipped'})).toThrow()
  for (const event of ['execution','stage','deliverable','checkpoint'] as const)
    expect(() => f.db.command({...base,event,note:'push'})).toThrow(/D1@1.*D2@1.*decision.list/)
  expect(() => f.db.command({...base,action:'submit',note:'done'})).toThrow(/D2@1/)
  turn.finished = true
  await f.tick()
  f.restart()
  expect(f.db.list()[0]?.phase).toBe('discussing')
  expect(f.db.needsDecision(session)).toBe(true)
  turn.prompt = 'D1 授权跳过 沿用默认值'
  turn.finished = false
  Object.assign(turn, f.db.prepareTurn(session,'a',turn.prompt))
  const skip = {...first,event:'skipped',message:turn.message,quote:turn.prompt,note:'沿用默认值'} as const
  expect(() => f.db.command({...skip,decision:'D2'})).toThrow()
  expect(() => f.db.command({...skip,note:'其他原因'})).toThrow()
  const partial = f.db.command(skip)
  expect(partial.history.at(-1)).toMatchObject({quote:turn.prompt, decisions:['D1'],sourceSeq:1})
  expect(() => f.db.command(skip)).toThrow()
  expect(f.db.decisionBlock(session)).toContain('D2@1')
  const second = {...base,decision:'D2',revision:1,note:'请确认顺序'}
  expect(f.db.command({...second,event:'requested'}).attention).toBe('decision')
  const discussion = f.db.command({...second,event:'discussed'})
  expect(discussion.phase).toBe('discussing')
  expect(f.db.command({action:'answer',id,version:discussion.version,selections:[1]}).discussion).toBeUndefined()
  expect(f.db.needsDecision(session)).toBe(false)
})

describe('durable task continuation', () => {
  it('waits for the submitting owner, survives restart and sends feedback once', async () => {
    let busy = true
    const f = setup({ sessionBusy: () => busy })
    const task = f.db.command({action:'track', session:'owner', fields:{bot:'a',title:'Fix'}})
    const id = task.id
    f.db.command({action:'link', session:'other', id})
    const review = f.db.command({action:'submit', id, author:'a', session:'owner', note:report('v1')})
    expect(f.db.readOnly('owner')).toBe(true)
    const reject = {action:'reject',id,version:review.version,note:'file a ticket'} as const
    expect(f.db.command(reject).continuation?.session).toBe('owner')
    expect(() => f.db.command(reject)).toThrow()
    f.restart()
    await f.tick()
    expect(f.messages).toHaveLength(0)
    expect(f.db.list()[0]?.waitReason).toBeTruthy()
    busy = false
    await f.tick()
    await f.tick()
    expect(f.messages).toHaveLength(1)
    expect(f.messages[0]).toContain('file a ticket')
    expect(f.db.list()[0]?.runs.at(-1)?.session).toBe('owner')
    expect(f.db.material(id, review.version)?.summary).toBe('v1')
  })

  it('does not send after an interrupted final confirmation', async () => {
    const turn = {seq:1, prompt:'D1 确认 A', finished:false, message:''}
    const f = setup({latestTurn:()=>turn, interrupted:()=>true})
    const session = 'owner'
    const {id} = f.db.command({action:'track',session,fields:{bot:'a',title:'Choose'}})
    const base = {action:'update', id, session, author:'a'} as const
    f.db.command({...base,event:'question',note:'A or B?'})
    Object.assign(turn, f.db.prepareTurn(session,'a',turn.prompt))
    f.db.command({...base,event:'resolved',decision:'D1',revision:1,message:turn.message,quote:turn.prompt,note:'A'})
    turn.finished = true
    f.restart()
    await f.tick()
    expect(f.db.list()[0]?.phase).toBe('tracking')
    expect(f.messages).toHaveLength(0)
  })

  it('requires verification after a hung send and never resends on its own', async () => {
    const f = setup({send:()=>new Promise<void>(()=>{})})
    const id = f.make('hung')
    f.db.command({action:'start',id})
    await f.tick()
    expect(f.db.list()[0]?.runs[0]?.sending).toBe(true)
    await f.tick(Date.now()+61000)
    f.restart()
    const failed = f.db.list()[0]!
    expect(failed.runs[0]?.uncertain).toBe(true)
    expect(() => f.db.command({action:'start',id})).toThrow(/核对/)
    expect(f.db.command({action:'reconcile',id,checked:true,version:failed.version}).phase).toBe('tracking')
    expect(f.db.list()[0]?.runs).toHaveLength(1)
  })

  it('does not use an unrelated turn as a receipt', async () => {
    let seq = 0
    const f = setup({turnSequence:()=>seq, latestTurn:()=>({seq,prompt:'unrelated',finished:true})})
    const id = f.make('receipt')
    f.db.command({action:'start',id})
    await f.tick()
    seq++
    await f.tick()
    expect(f.db.list()[0]?.runs[0]?.uncertain).toBe(true)
  })

  it('tracks approval and failure on worker returns and retries in the same idle chat', async () => {
    let busy = true
    const f = setup({sessionBusy:()=>busy})
    const {id} = f.db.command({action:'track',session:'parent',fields:{bot:'a',title:'worker'}})
    f.db.workerTurn('parent',5)
    f.outcomes.set('parent',{status:'waiting'})
    await f.tick()
    expect(f.db.list()[0]?.attention).toBe('approval')
    f.outcomes.set('parent',{status:'failed',text:'interrupted'})
    await f.tick()
    expect(f.db.list()[0]?.attention).toBe('failed')
    f.db.command({action:'start',id})
    await f.tick()
    expect(f.messages).toHaveLength(0)
    busy = false
    await f.tick()
    expect(f.db.list()[0]?.runs[1]?.session).toBe('parent')
    expect(f.messages).toHaveLength(1)
  })

  it('refuses to silently skip a tracking child when starting a workflow', () => {
    const f = setup()
    const id = f.make('parent')
    const child = f.db.command({action:'create',fields:{parent:id,title:'child',bot:'b'}})
    f.db.command({action:'link',id:child.id,session:'child'})
    expect(() => f.db.command({action:'workflow',id})).toThrow(/仅在跟进/)
    expect(f.db.list()[0]?.status).toBe('todo')
  })

  it('keeps the decision settled when linking after failed delivery', async () => {
    const f = setup({async send(){throw Error('offline')}})
    const session = 'owner'
    const {id} = f.db.command({action:'track',session,fields:{bot:'a',title:'Discussion'}})
    const q = f.db.command({action:'update',id,session,event:'question',note:'Where?'})
    const d = f.db.command({action:'discuss',id,session,version:q.version})
    f.db.command({action:'answer',id,version:d.version,note:'Here'})
    await f.tick()
    await f.tick()
    expect(f.db.list()[0]?.attention).toBe('failed')
    expect(f.db.command({action:'link',session:'other',id}).phase).toBe('tracking')
  })
})

describe('restart recovery', () => {
  async function started(extra: Partial<TaskExecutor> = {}) {
    const sent: string[] = []
    const f = setup({
      turnSequence: () => sent.length,
      latestTurn: () => ({ seq: sent.length, prompt: sent.at(-1)!, finished: false }),
      async send(session, prompt) {
        expect(session).toBe('a1')
        sent.push(prompt)
      },
      canRecover: (session, seq, bot) => session === 'a1' && seq === sent.length && bot === 'a',
      ...extra
    })
    const id = f.make('Original assignment')
    f.db.command({ action: 'start', id })
    await f.tick()
    await f.tick()
    expect(sent).toHaveLength(1)
    return { f, sent }
  }

  it('continues a confirmed interrupted turn once, even across repeated restarts', async () => {
    const { f, sent } = await started()
    f.restart()
    expect(f.db.list()[0]?.continuation).toMatchObject({ reason: 'recovery', session: 'a1' })
    f.restart()
    await f.tick()
    await f.tick()
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain('Do not repeat')
    f.restart()
    await f.tick()
    expect(sent).toHaveLength(2)
    expect(f.db.list()[0]?.attention).toBe('failed')
  })

  it('keeps an attached process and consumes its final result without another send', async () => {
    let finished = false
    const { f, sent } = await started({ isSessionLive: () => true, turnFinished: () => finished })
    f.restart()
    await f.tick()
    expect(f.db.list()[0]?.phase).toBe('running')
    finished = true
    f.outcomes.set('a1', { status: 'finished', text: 'progress recorded' })
    f.restart()
    expect(f.db.list()[0]?.phase).toBe('tracking')
    expect(sent).toHaveLength(1)
  })

  it('never replays a turn with missing evidence, unknown Workers or a pending approval', async () => {
    for (const reason of ['missing', 'worker', 'approval']) {
      let unknown = false
      const { f, sent } = await started({
        ...(reason === 'missing' ? { canRecover: () => false } : {}),
        execution: () => unknown ? [{status:'error', sessionId:'worker', pendingApprovalCount:0, pendingWork:true, failedWork:false, needsVerification:true}] : []
      })
      unknown = reason === 'worker'
      if (reason === 'approval') {
        f.outcomes.set('a1', { status: 'waiting' })
        await f.tick()
        expect(f.db.list()[0]?.attention).toBe('approval')
      }
      f.restart()
      await f.tick()
      expect(f.db.list()[0]?.runs.at(-1)?.uncertain).toBe(true)
      expect(sent).toHaveLength(1)
    }
  })
})

it('keeps task-card discussion read-only and accepts a mix of custom and suggested replies', async () => {
  const turn = { seq: 1, prompt: 'D1 确认 A', finished: false, message: '' }
  const f = setup({ latestTurn: () => turn })
  const session = 'origin'
  const { id } = f.db.command({ action: 'track', session, fields: { bot: 'a', title: '选择方案' } })
  const base = { action: 'update', session, id, author: 'a' } as const
  const q = f.db.command({ ...base, event: 'question', note: '方案', choices: [
    { question: '方向', options: ['A', 'B'] }, { question: '方式', options: ['左', '右'] }
  ] })
  const ask = { action: 'ask', id, version: q.version, note: turn.prompt } as const
  expect(f.db.discussionSession(ask)).toBe(session)
  expect(() => f.db.discussionSession({ ...ask, selections: [0] })).toThrow()
  Object.assign(turn, f.db.prepareTurn(session, 'a', turn.prompt, true))
  f.db.replySent(session, q.version, id, turn.message)
  const processing = f.db.list()[0]!
  expect(f.db.processingReply(processing)).toBe(turn.prompt)
  expect(() => f.db.discussionSession(ask)).toThrow()
  expect(() => f.db.command({ ...base, event: 'resolved', decision: 'D1', revision: 1,
    message: turn.message, quote: turn.prompt, note: 'A' })).toThrow()
  turn.finished = true
  await f.tick()
  const answer = { action: 'answer', id, version: f.db.list()[0]!.version } as const
  for (const selections of [['  ', 0], ['C'], [4, 1], ['C', 'x'.repeat(4001)]]) {
    expect(() => f.db.command({ ...answer, selections })).toThrow()
  }
  const result = f.db.command({ ...answer, selections: ['  C  ', 1] })
  expect(result.history.at(-1)?.note).toBe('方向 → C\n方式 → 右')
  expect(result.continuation?.session).toBe(session)
  expect(result.openDecisions).toBeUndefined()
})

it('only replaces pending options with a versioned explicit user plan', async () => {
  let busy = true
  const f = setup({sessionBusy: () => busy})
  const session = 'origin'
  const {id} = f.db.command({action:'track', session, fields:{bot:'a',title:'Plan'}})
  const q = f.db.command({action:'update', id, session, author:'a', event:'question', note:'Which?', choices:[
    {question:'First',options:['A','B']}, {question:'Second',options:['X','Y']}
  ]})
  const answer = {action:'answer', id, version:q.version, replaceChoices:true, note:'Instead use Z'} as const
  busy = false
  expect(() => f.db.command({...answer, note:''})).toThrow()
  expect(() => f.db.command({...answer, selections:[0,1]})).toThrow()
  const result = f.db.command(answer)
  expect(result.history.at(-1)?.decisions).toEqual(['D1','D2'])
  expect(result.history.at(-1)?.note).toContain('Instead use Z')
  expect(result.openDecisions).toBeUndefined()
  expect(() => f.db.command(answer)).toThrow()
})

it('allows accepting an exact revision without touching Git', async () => {
  const f = setup()
  const id = f.make('review')

  f.db.command({action:'start', id})
  await f.tick()
  f.db.command({action:'submit', id, author:'a', session:'a1', note:report('ready')})
  await f.tick()
  const version = f.db.list()[0]!.version
  expect(() => f.db.command({action:'accept', id, version:version-1})).toThrow()
  expect(f.db.command({action:'accept', id, version}).status).toBe('done')
})

describe('session-driven dispatch', () => {
  const idle = {
    status: 'idle' as const, sessionId: 'a1', pendingApprovalCount: 0,
    pendingWork: false, needsVerification: false, failedWork: false
  }

  it('saves a decision while busy and waits for all reports, including after restart', async () => {
    let busy = true
    let pendingWork = true
    const f = setup({ sessionBusy: () => busy, execution: () => [{ ...idle, pendingWork }] })
    const session = 'owner'
    const { id } = f.db.command({ action:'track', session, fields:{ title:'flow', bot:'a' } })
    const q = f.db.command({ action:'update', id, session, event:'question', note:'Where?' })
    const answer = { action:'answer', id, version:q.version, note:'Here' } as const
    expect(f.db.command(answer).phase).toBe('queued')
    await f.tick()
    expect(f.messages).toHaveLength(0)
    f.restart()
    busy = false
    await f.tick()
    expect(f.db.notificationReady(session).paused).toBe(false)
    expect(f.db.readOnly(session)).toBe(true)
    expect(f.db.canReplyWhileQueued(session, f.db.notificationState(session).binding)).toBe(true)
    expect(f.db.canReplyWhileQueued(session, 'old')).toBe(false)
    expect(f.messages).toHaveLength(0)
    pendingWork = false
    await f.tick()
    await f.tick()
    expect(f.messages).toHaveLength(1)
    expect(f.messages[0]).toContain('Here')
    expect(f.db.canReplyWhileQueued(session, f.db.notificationState(session).binding)).toBe(false)
    expect(() => f.db.command(answer)).toThrow()
  })

  it('blocks manual delivery until the parent has received the result', () => {
    let pendingWork = true
    const f = setup({execution: () => [{ ...idle, pendingWork }]})
    const { id } = f.db.command({ action:'track', session:'a1', fields:{ title:'flow', bot:'a' } })
    const submit = {action:'submit',id,note:'report'} as const
    expect(() => f.db.command(submit)).toThrow(/回报/)
    pendingWork = false
    expect(f.db.command(submit).attention).toBe('review')
  })

  it('keeps verification available after a mismatched turn with a pending question', async () => {
    let seq = 0
    let prompt = ''
    const f = setup({turnSequence:()=>seq, latestTurn:()=>({seq,prompt,finished:false}),
      async send(_, text) { prompt=text; seq++ }})
    const id = f.make('verify')
    f.db.command({action:'start',id})
    await f.tick()
    await f.tick()
    f.db.command({action:'update',id,session:'a1',author:'a',event:'question',note:'Plan?'})
    seq++
    await f.tick()
    const failed = f.db.list()[0]!
    expect(failed.runs.at(-1)?.uncertain).toBe(true)
    expect(f.db.prepareTurn('a1','a','D1 确认 A')).toBeUndefined()
    f.db.replySent('a1',failed.version,id)
    expect(() => f.db.discussionSession({action:'ask',id,version:failed.version,note:'Why?'})).toThrow()
    expect(f.db.command({ action:'reconcile', id, version:failed.version, checked:true }).attention).toBe('decision')
  })

  it('does not wake an idle conversation or fail an undelivered task', async () => {
    for (const interrupt of [true,false]) {
      let seq = 0
      let pendingWork = true
      let prompt = ''
      const f = setup({
        execution: () => [{ ...idle, pendingWork }],
        turnSequence:()=>seq, latestTurn:()=>({seq,prompt,finished:true}),
        async send(_, text) { prompt=text; seq++ },
        inspect:()=>({status:'finished',text:'no delivery'})
      })
      const id = f.make('started')
      pendingWork = false
      f.db.command({action:'start',id})
      await f.tick()
      await f.tick()
      pendingWork = true
      await f.tick(Date.now()+20000)
      expect(seq).toBe(1)
      pendingWork = false
      if (interrupt) seq++
      for (let i=0; i<9; i++) await f.tick(Date.now()+20000)
      expect(seq).toBe(interrupt ? 2 : 1)
      expect(f.db.list()[0]?.attention).toBeUndefined()
      expect(f.db.list()[0]?.runs.length).toBe(1)
    }
  })
})

it('keeps comments local and stores only lifecycle and operations in the task document', async () => {
  const f = setup()
  const id = f.make('isolation')
  f.db.command({ action: 'comment', id, note: 'local-only-note' })
  f.db.command({ action: 'start', id })
  await f.tick()
  expect(f.messages).toHaveLength(1)
  expect(f.messages[0]).not.toContain('local-only-note')
  f.db.command({ action: 'submit', id, session: 'a1', author: 'a', note: report('session-only') })
  const raw = new DatabaseSync(f.path, { readOnly: true })
  try {
    const text = String(raw.prepare('SELECT data FROM tasks WHERE id=?').get(id)?.data)
    expect(text).not.toContain('session-only')
    const doc = JSON.parse(text)
    expect(doc.status).toBe('in_progress')
    expect(doc.history.map((h: {action:string}) => h.action)).toEqual(['create','comment','start','link'])
    for (const key of ['runs', 'attention', 'phase', 'delivery', 'deliveryVersion']) expect(doc).not.toHaveProperty(key)
    expect(raw.prepare('SELECT data FROM session_work').get()?.data).not.toContain('local-only-note')
  } finally { raw.close() }
  f.restart()
  expect(f.db.list()[0]?.delivery?.summary).toBe('session-only')
  expect(f.db.list()[0]?.history.filter(h=>h.action==='comment')).toHaveLength(1)
})

it('rejects obsolete merge commands and structured Git deliveries', () => {
  expect(TaskCommandSchema.safeParse({action:'acceptMerge', id:1, version:1}).success).toBe(false)
  expect(TaskPackageSchema.safeParse({summary:'ready', changes:[{dispatchId:'worker', commit:'1'.repeat(40)}]}).success).toBe(false)
})

describe('completed conversations', () => {
  function completed() {
    const f = setup()
    const session = 'original'
    const task = f.db.command({action: 'track', session, fields: {title: 'Fix', bot: 'a'}})
    const id = task.id
    const binding = f.db.notificationState(session).binding
    const v1 = f.db.command({action: 'submit', id, session, author: 'a', note: report('first')}).version
    const done = f.db.command({action: 'accept', id, version: v1})
    f.restart()
    return {f, id, session, binding, v1, version: done.version}
  }

  it('preserves historical delivery, binds a new cycle without replay, and records the actual next turn', () => {
    const {f, id, session, binding, v1, version} = completed()
    expect(f.db.notificationState(session).binding).toBe('')
    expect(f.db.context({session,action:'read'}).previous).toMatchObject({id,version,firstReply:true})
    expect(() => f.db.command({action:'reopen', id, session, version: v1})).toThrow()
    expect(() => f.db.command({action:'reopen', id, session:'other', version})).toThrow()
    expect(f.db.command({action:'reopen', id, session, version})).toMatchObject({phase:'tracking',linked:[session]})
    expect(f.db.material(id)).toBeUndefined()
    const next = f.db.notificationState(session).binding
    expect(next).not.toBe(binding)
    expect(next).toMatch(/^1\//)
    f.restart()
    expect(f.db.notificationState(session).binding).toBe(next)
    expect(f.messages).toHaveLength(0)
    f.db.workerTurn(session, 42, true)
    expect(f.db.list()[0]?.runs).toMatchObject([{turnSeq:42,session}])
    const v2 = f.db.command({action:'submit', id, session, author:'a', note:report('second')}).version
    f.db.command({action:'accept', id, version:v2})
    f.restart()
    expect(f.db.material(id, v1)?.summary).toBe('first')
    expect(f.db.material(id)?.summary).toBe('second')
  })

  it('keeps downstream dependencies stable and links a distinct follow-up only once', () => {
    const {f, id, session, version} = completed()
    f.db.command({action:'create', fields:{title:'Dependent',depends:[id]}})
    expect(() => f.db.command({action:'reopen', id, session, version})).toThrow(/下游/)
    const follow = {action:'followup', id, session, version, fields:{title:'File an issue'}} as const
    const child = f.db.command(follow)
    expect(() => f.db.command(follow)).toThrow()
    f.restart()
    expect(f.db.context({session,action:'read'}).task).toMatchObject({id:child.id,followUpOf:id,phase:'tracking'})
    expect(f.db.list()[0]?.status).toBe('done')
    expect(f.db.notificationState(session).binding.startsWith(child.id+'/')).toBe(true)
  })

  it('allows manual status changes without skipping a pending review', () => {
    const f = setup()
    const {id} = f.db.command({action:'create',fields:{title:'Manual'}})
    const taken = f.db.command({action:'take',id})
    expect(f.db.command({action:'backlog',id,version:taken.version}).status).toBe('todo')
    const review = f.db.command({action:'submit',id,note:'done'})
    expect(() => f.db.command({action:'backlog',id,version:review.version})).toThrow()
    const done = f.db.command({action:'accept',id,version:review.version})
    expect(f.db.command({action:'reopen',id,version:done.version}).status).toBe('todo')
  })
})

it('persists a calendar day across restarts without scheduling or starting work', () => {
  const env = setup()
  const create = (planned: string) => TaskCommandSchema.parse({ action: 'create', fields: { title: 'Plan', planned } })
  expect(() => create('2026-02-29')).toThrow()
  expect(() => create('2026-12-17T00:00:00Z')).toThrow()
  const created = env.db.command(create('2024-02-29'))
  env.restart()
  const saved = env.db.list()[0]!
  expect(saved).toMatchObject({ id: created.id, planned: '2024-02-29', status: 'todo', due: null, runs: [] })
  expect(saved.schedule).toBeUndefined()
  env.db.command({ action: 'edit', id: saved.id, version: saved.version, fields: { planned: null } })
  env.restart()
  expect(env.db.list()[0]?.planned).toBeNull()
  expect(env.messages).toEqual([])
})
