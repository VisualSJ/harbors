import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHOD, type TaskRecord } from '@harbor/contracts'
import { runTask } from '../../../../cli/entry/internal/task.js'

const call = vi.hoisted(() => vi.fn())
const close = vi.hoisted(() => vi.fn(async () => {}))

vi.mock('../../../../cli/rpc-client/index.js', () => ({
  resolveHarborHome: () => '',
  connectRpcClient: async () => ({ ok: true, value: { call, close } })
}))

const makeTask = (id: string, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  version: 2,
  status: 'in_progress',
  title: `Task ${id}`,
  description: 'Review PR and summarize findings',
  acceptance: '- [ ] Check tests',
  priority: 1,
  tags: [],
  parent: null,
  depends: [],
  planned: null,
  due: null,
  source: '',
  archived: false,
  created: 1700000000000,
  author: 'user',
  sessionIds: ['sess_1'],
  sessionRefs: {
    sess_1: { scopeName: 'Steward', title: 'Main chat', kind: 'bot', lastState: 'running' }
  },
  sessionMirrors: {
    sess_1: { state: 'running', preview: 'Checking build' }
  },
  history: [
    { time: 1700000001000, action: 'comment', author: 'session:sess_1', note: '已排查根因' }
  ],
  ...overrides
})

describe('Managed session CLI commands (current / get / rename / note)', () => {
  beforeEach(() => {
    vi.stubEnv('HARBOR_MANAGED_AGENT', '1')
    vi.stubEnv('HARBOR_SESSION_ID', 'sess_1')
    call.mockReset()
    close.mockClear()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('harbor task current returns detail for single bound task, list for multiple, and NOT_FOUND when unbound', async () => {
    const t1 = makeTask('aaaa1111-1', { title: 'Single bound task' })
    call.mockResolvedValueOnce({ ok: true, value: [t1] })

    const single = await runTask({ subcommand: 'current', positionals: [], flags: {} })
    expect(single.exitCode).toBe(0)
    expect('data' in single ? single.data : undefined).toEqual(t1)
    expect('text' in single ? single.text : '').toContain('Single bound task')
    expect('text' in single ? single.text : '').toContain('已排查根因')
    expect('text' in single ? single.text : '').toContain('Steward · Main chat')

    call.mockResolvedValueOnce({ ok: true, value: [] })
    const empty = await runTask({ subcommand: 'current', positionals: [], flags: {} })
    expect(empty.exitCode).toBe(1)
    expect('error' in empty ? empty.error?.code : undefined).toBe('NOT_FOUND')

    const t2 = makeTask('aaaa1111-2', { title: 'Second bound task' })
    call.mockResolvedValueOnce({ ok: true, value: [t1, t2] })
    const multi = await runTask({ subcommand: 'current', positionals: [], flags: {} })
    expect(multi.exitCode).toBe(0)
    expect('data' in multi ? multi.data : undefined).toEqual([t1, t2])
  })

  it('auto-resolves single bound task on rename & note without <id>, and prompts with list when multiple tasks are bound', async () => {
    const t1 = makeTask('aaaa1111-1', { title: 'Old Title' })
    const renamedTask = { ...t1, title: 'New Title' }

    // Single bound task -> rename without id
    call
      .mockResolvedValueOnce({ ok: true, value: [t1] })
      .mockResolvedValueOnce({ ok: true, value: renamedTask })
    const renameRes = await runTask({
      subcommand: 'rename',
      positionals: [],
      flags: { title: 'New Title' }
    })
    expect(renameRes.exitCode).toBe(0)
    expect(call).toHaveBeenNthCalledWith(1, RPC_METHOD.TASK_LIST)
    expect(call).toHaveBeenNthCalledWith(2, RPC_METHOD.TASK_CHANGE, {
      action: 'edit',
      id: 'aaaa1111-1',
      fields: { title: 'New Title' }
    })

    // Single bound task -> note with positional text (no --note flag, no id)
    call
      .mockResolvedValueOnce({ ok: true, value: [t1] })
      .mockResolvedValueOnce({ ok: true, value: t1 })
    const notePos = await runTask({
      subcommand: 'note',
      positionals: ['结论：已完成回归'],
      flags: {}
    })
    expect(notePos.exitCode).toBe(0)
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_CHANGE, {
      action: 'comment',
      id: 'aaaa1111-1',
      note: '结论：已完成回归'
    })

    // Explicit id + --note works directly without extra TASK_LIST lookup
    call.mockResolvedValueOnce({ ok: true, value: t1 })
    const noteExplicit = await runTask({
      subcommand: 'note',
      positionals: ['aaaa1111-1'],
      flags: { note: '显式 ID 备注' }
    })
    expect(noteExplicit.exitCode).toBe(0)
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_CHANGE, {
      action: 'comment',
      id: 'aaaa1111-1',
      note: '显式 ID 备注'
    })

    // Multiple bound tasks without <id> returns clear disambiguation error with IDs and titles
    const t2 = makeTask('bbbb2222-2', { title: 'Another Bound Task' })
    call.mockResolvedValueOnce({ ok: true, value: [t1, t2] })
    const ambiguous = await runTask({
      subcommand: 'note',
      positionals: [],
      flags: { note: 'ambiguous' }
    })
    expect(ambiguous.exitCode).toBe(2)
    const errMsg = 'error' in ambiguous ? ambiguous.error?.message ?? '' : ''
    expect(errMsg).toContain('aaaa1111-1')
    expect(errMsg).toContain('Old Title')
    expect(errMsg).toContain('bbbb2222-2')
    expect(errMsg).toContain('Another Bound Task')

    // Unbound session without <id> returns NOT_FOUND
    call.mockResolvedValueOnce({ ok: true, value: [] })
    const unbound = await runTask({
      subcommand: 'rename',
      positionals: [],
      flags: { title: 'Nothing bound' }
    })
    expect(unbound.exitCode).toBe(1)
    expect('error' in unbound ? unbound.error?.code : undefined).toBe('NOT_FOUND')
  })

  it('rejects forbidden subcommands and non-title edit flags in managed sessions before opening RPC', async () => {
    for (const subcommand of ['create', 'complete', 'cancel', 'delete', 'start', 'schedule', 'link', 'unlink']) {
      const res = await runTask({ subcommand, positionals: ['t1'], flags: { title: 'x', confirm: true } })
      expect(res.exitCode).toBe(2)
    }

    const editDesc = await runTask({
      subcommand: 'edit',
      positionals: ['t1'],
      flags: { title: 'x', description: 'not allowed' }
    })
    expect(editDesc.exitCode).toBe(2)

    const renamePriority = await runTask({
      subcommand: 'rename',
      positionals: ['t1'],
      flags: { title: 'x', priority: '0' }
    })
    expect(renamePriority.exitCode).toBe(2)

    expect(call).not.toHaveBeenCalled()
  })
})
