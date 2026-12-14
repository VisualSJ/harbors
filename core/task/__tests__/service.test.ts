import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, afterEach } from 'vitest'
import { createTaskService, type TaskExecutor } from '../index.js'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
function report(summary: string, commit?: string) {
  return JSON.stringify({
    summary,
    artifact: 'report',
    evidence: ['checked'],
    verification: 'tested',
    risks: 'none',
    commit
  })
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
    project: (id) => id,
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
      expect(f.db.list()[0]?.status).toBe(text.includes('executor error') ? 'failed' : 'tracking')
      expect(() => f.db.command({ action: 'accept', id })).toThrow()
      await f.tick()
      expect(f.messages).toHaveLength(1)
    }
  })
  it('binds human approval to the reviewed revision and never merges on inquiry or failure', async () => {
    const commit = '1'.repeat(40)
    let merges = 0
    let dirty = true
    const f = setup({
      review: () => ({ base: '2'.repeat(40), diff: '+ delivered' }),
      merge: () => {
        if (dirty) throw Error('dirty')
        merges++
      }
    })
    const id = f.make('review')
    f.db.command({ action: 'edit', id, fields: { project: 'repo' } })
    f.db.command({ action: 'start', id })
    await f.tick()
    f.db.command({
      action: 'submit',
      id: 1,
      author: 'a',
      session: 'a1',
      note: report('ready', commit)
    })
    await f.tick()
    const version = f.db.list()[0]!.version
    const request = { action: 'acceptMerge', id, commit, version } as const
    f.db.command({ action: 'comment', id, note: '现在什么情况？' })
    expect(() => f.db.command(request)).toThrow()
    const current = { ...request, version: version + 1 }
    expect(() => f.db.command({ ...current, author: 'a', session: 'a1' })).toThrow()
    expect(() => f.db.command({ ...current, commit: '3'.repeat(40) })).toThrow()
    expect(() => f.db.command({ action: 'accept', id })).toThrow()
    expect(() => f.db.command(current)).toThrow('dirty')
    expect(f.db.list()[0]?.status).toBe('review')
    expect(merges).toBe(0)
    dirty = false
    expect(f.db.command(current).status).toBe('done')
    expect(() => f.db.command(current)).toThrow()
    expect(merges).toBe(1)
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
    expect(f.db.command({ ...submit, note: report('ready') }).status).toBe('review')
    f.restart()
    expect(f.db.material(id)?.artifact).toBe('report')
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
    expect(f.db.list()[0]?.status).toBe('running')
    expect(submit({ summary: 'Completed' }).status).toBe('review')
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
    expect(f.db.list()[1]?.status).toBe('waiting')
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
    f.db.command({ action: 'start', id: 3 })
    await f.tick()
    expect(f.messages[3]).toContain('add tests')
    f.db.command({ action: 'submit', id: 3, author: 'b', session: 'b4', note: report('tested') })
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
    expect(f.db.list()[0]?.status).toBe('failed')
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
    expect(f.db.list().filter((t) => t.status === 'failed')).toHaveLength(3)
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
      status: 'tracking'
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
    expect(f.db.list()[0]?.status).toBe('running')
    expect(turns).toHaveLength(1)
    expect(turns[0]?.[0]).toBe('first')
    expect(turns[0]?.[1]).toContain('Layout → List')
    seq++
    f.outcomes.set('first', { status: 'finished', text: 'continued' })
    await f.tick()
    f.restart()
    await f.tick()
    expect(turns).toHaveLength(1)
    expect(f.db.list()[0]).toMatchObject({ status: 'tracking', runs: [{ session: 'first', result: 'continued' }] })
    expect(f.db.list()[0]?.pending).toBeUndefined()
  })

  it('retains the original text question on failed send and permits explicit retry', async () => {
    let fail = true
    const f = setup({ async send() { if (fail) throw Error('offline') } })
    const { id } = f.db.command({ action: 'track', fields: { title: 'Design', bot: 'a' }, session: 'ask' })
    const q = f.db.command({ action: 'update', event: 'question', session: 'ask', id, note: 'Where?' })
    const answer = { action: 'answer', id, note: 'Here', version: q.version } as const
    f.db.command(answer)
    await f.tick()
    await f.tick()
    expect(f.db.list()[0]).toMatchObject({ status: 'failed', pending: 'Where?' })
    fail = false
    f.db.command({ ...answer, version: f.db.list()[0]!.version })
    expect(f.db.list()[0]?.pending).toBeUndefined()
    expect(f.db.list()[0]?.runs.at(-1)?.session).toBe('ask')
  })

  it('rejects busy or unlinked sessions without consuming the decision', () => {
    const f = setup({ checkResume() { throw Error('busy') } })
    const { id } = f.db.command({ action: 'track', fields: { title: 'Design', bot: 'a' }, session: 'ask' })
    const q = f.db.command({ action: 'update', event: 'question', session: 'ask', id, note: 'Where?' })
    const answer = { action: 'answer', id, note: 'Here', version: q.version } as const
    expect(() => f.db.command(answer)).toThrow('busy')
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
  turn.prompt = '选本地'
  Object.assign(turn, f.db.prepareTurn(session,'a',turn.prompt))
  const resolve = { ...base, event:'resolved', decision:'D1', revision:1, note:'本地',
    message:turn.message, quote:'选本地' } as const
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
  turn.prompt = '定了，本地'
  Object.assign(turn, f.db.prepareTurn(session,'a',turn.prompt))
  expect(turn.message).not.toBe(old)
  expect(() => f.db.command({...answer, quote:'本地'})).toThrow()
  const task = f.db.command({...answer, quote:'本地',message:turn.message})
  await f.tick()
  expect(task.pending).toBeUndefined()
  expect(task.runs).toEqual([])
  expect(f.messages).toEqual([])
  expect(f.db.prepareTurn(session,'a','hi')).toBeUndefined()
})

it('dismisses a wait without deciding, then reconciles an interrupted reply across restart', async () => {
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
  const first = chat('确定采用 Hub')
  turns[0]!.finished = true
  expect(f.db.prepareTurn(session,'a','')).toBeUndefined()
  const dismiss = {action:'discuss',session,id,version:q.version} as const
  expect(() => f.db.command({...dismiss,author:'a'})).toThrow()
  const discussion = f.db.command(dismiss)
  expect(discussion.pending).toBeUndefined()
  expect(discussion.discussion).toBe('采用 Hub？')
  expect(() => f.db.command({...base,event:'stage',note:'开工'})).toThrow()
  expect(() => f.db.command({...base,action:'submit',note:report('done')})).toThrow()
  expect(() => f.db.command({action:'answer',id,version:discussion.version,note:'yes'})).toThrow()
  f.restart()
  expect(f.db.list()[0]?.discussion).toBe('采用 Hub？')
  expect(chat('怎么还在等待？').suffix).toContain(first.message)
  const resolve = {...base,event:'resolved',decision:'D1',revision:1,message:first.message,
    quote:'确定采用 Hub',note:'选择 Hub'} as const
  expect(() => f.db.command({...resolve,quote:'怎么还在等待？'})).toThrow()
  const result = f.db.command(resolve)
  expect(result.history.at(-1)?.sourceSeq).toBe(1)
  expect(result.discussion).toBeUndefined()
  expect(result.pending).toBeUndefined()
  expect(() => f.db.command(resolve)).toThrow()
  f.db.command({...base,event:'stage',note:'开工'})
  await f.tick()
  expect(f.messages).toEqual([])
  expect(result.runs).toEqual([])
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

it('recovers pre-upgrade stamped messages only after the original question', () => {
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
  expect(f.db.command(answer).history.at(-1)?.sourceSeq).toBe(443)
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
  expect(f.db.list()[0]).toMatchObject({ id, status: 'running', runs: [{ session: 'a1' }] })
  f.outcomes.set('a1', { status: 'finished', text: 'done' })
  await f.tick()
  expect(f.db.list()[0]?.status).toBe('tracking')
  expect(f.messages).toHaveLength(1)
})
