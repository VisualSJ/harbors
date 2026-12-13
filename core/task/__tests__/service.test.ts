import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, afterEach } from 'vitest'
import { createTaskService, type TaskExecutor } from '../index.js'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
function setup() {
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
    async release() {}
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
    f.outcomes.set('a2', { status: 'finished', text: 'artifact-1' })
    await f.tick()
    expect(f.messages).toHaveLength(2)
    f.db.command({ action: 'accept', id: 2 })
    await f.tick()
    expect(f.messages[2]).toContain('artifact-1')
    f.outcomes.set('b3', { status: 'finished', text: 'artifact-2' })
    await f.tick()
    f.db.command({ action: 'reject', id: 3, note: 'add tests' })
    f.db.command({ action: 'start', id: 3 })
    await f.tick()
    expect(f.messages[3]).toContain('add tests')
    f.outcomes.set('b4', { status: 'finished', text: 'tested' })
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
