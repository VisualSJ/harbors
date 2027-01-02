import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHOD, type TaskRecord } from '@harbor/contracts'
import { runCli } from '../../../../cli/entry/internal/run-cli.js'
import { isManagedTaskEnv, runTask } from '../../../../cli/entry/internal/task.js'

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
    for (const key of [
      'HARBOR_MANAGED_AGENT',
      'HARBOR_SESSION_ID',
      'HARBOR_BOT_SESSION_ID',
      'HARBOR_BOT_ID',
      'HARBOR_WORKER_OWNER',
      'HARBOR_DELEGATED_BY'
    ]) {
      vi.stubEnv(key, '')
      delete process.env[key]
    }
    vi.stubEnv('HARBOR_MANAGED_AGENT', '1')
    vi.stubEnv('HARBOR_SESSION_ID', 'sess_1')
    call.mockReset()
    close.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('harbor task current returns detail for single bound task, list for multiple, and NOT_FOUND when unbound', async () => {
    const t1 = makeTask('aaaa1111-1', { title: 'Single bound task', sessionRelation: 'execution' })
    call.mockResolvedValueOnce({ ok: true, value: [t1] })

    const single = await runTask({ subcommand: 'current', positionals: [], flags: {} })
    expect(single.exitCode).toBe(0)
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_LIST, { boundOnly: true })
    expect('data' in single ? single.data : undefined).toEqual(t1)
    expect('text' in single ? single.text : '').toContain('Single bound task')
    expect('text' in single ? single.text : '').toContain('已排查根因')
    expect('text' in single ? single.text : '').toContain('Steward · Main chat')

    call.mockResolvedValueOnce({ ok: true, value: [] })
    const empty = await runTask({ subcommand: 'current', positionals: [], flags: {} })
    expect(empty.exitCode).toBe(1)
    expect('error' in empty ? empty.error?.code : undefined).toBe('NOT_FOUND')

    const t2 = makeTask('aaaa1111-2', { title: 'Second bound task', sessionRelation: 'linked' })
    call.mockResolvedValueOnce({ ok: true, value: [t1, t2] })
    const multi = await runTask({ subcommand: 'current', positionals: [], flags: {} })
    expect(multi.exitCode).toBe(0)
    expect('text' in multi ? multi.text : '').not.toContain('[execution]')
    expect('text' in multi ? multi.text : '').not.toContain('[linked]')
    expect(('text' in multi ? multi.text : '')?.match(/Read only/g)).toHaveLength(1)
    expect('data' in multi ? multi.data : undefined).toEqual([t1, t2])
  })

  it('auto-resolves single bound task on rename & note without <id> via boundOnly, while list and get <id> read all visible tasks', async () => {
    const t1 = makeTask('aaaa1111-1', { title: 'Old Title' })
    const createdSubtask = makeTask('cccc3333-3', {
      title: 'Created Subtask',
      status: 'todo',
      author: 'session:sess_1',
      parent: 'aaaa1111-1',
      sessionIds: []
    })
    const renamedTask = { ...t1, title: 'New Title' }

    // Single bound task -> rename without id queries boundOnly: true
    call
      .mockResolvedValueOnce({ ok: true, value: [t1] })
      .mockResolvedValueOnce({ ok: true, value: renamedTask })
    const renameRes = await runTask({
      subcommand: 'rename',
      positionals: [],
      flags: { title: 'New Title' }
    })
    expect(renameRes.exitCode).toBe(0)
    expect(call).toHaveBeenNthCalledWith(1, RPC_METHOD.TASK_LIST, { boundOnly: true })
    expect(call).toHaveBeenNthCalledWith(2, RPC_METHOD.TASK_CHANGE, {
      action: 'edit',
      id: 'aaaa1111-1',
      fields: { title: 'New Title' }
    })

    // Single bound task -> note with positional text (no --note flag, no id) queries boundOnly: true
    call
      .mockResolvedValueOnce({ ok: true, value: [t1] })
      .mockResolvedValueOnce({ ok: true, value: t1 })
    const notePos = await runTask({
      subcommand: 'note',
      positionals: ['结论：已完成回归'],
      flags: {}
    })
    expect(notePos.exitCode).toBe(0)
    expect(call).toHaveBeenNthCalledWith(3, RPC_METHOD.TASK_LIST, { boundOnly: true })
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_CHANGE, {
      action: 'comment',
      id: 'aaaa1111-1',
      note: '结论：已完成回归'
    })

    // get without <id> queries boundOnly: true; get <id> and list query full visible tasks
    call.mockResolvedValueOnce({ ok: true, value: [t1] })
    const implicitGet = await runTask({ subcommand: 'get', positionals: [], flags: {} })
    expect(implicitGet.exitCode).toBe(0)
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_LIST, { boundOnly: true })

    call.mockResolvedValueOnce({ ok: true, value: [t1, createdSubtask] })
    const explicitGet = await runTask({
      subcommand: 'get',
      positionals: ['cccc3333'],
      flags: {}
    })
    expect(explicitGet.exitCode).toBe(0)
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_LIST)
    expect('data' in explicitGet ? explicitGet.data : undefined).toEqual(createdSubtask)

    call.mockResolvedValueOnce({ ok: true, value: [t1, createdSubtask] })
    const listAllVisible = await runTask({ subcommand: 'list', positionals: [], flags: {} })
    expect(listAllVisible.exitCode).toBe(0)
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_LIST)
    expect('data' in listAllVisible ? listAllVisible.data : undefined).toEqual([t1, createdSubtask])

    // Explicit id + --note works directly without extra TASK_LIST lookup
    call.mockResolvedValueOnce({ ok: true, value: t1 })
    const noteExplicit = await runTask({
      subcommand: 'note',
      positionals: ['aaaa1111-1'],
      flags: { note: '显式 ID 备注', attention: 'request' }
    })
    expect(noteExplicit.exitCode).toBe(0)
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_CHANGE, {
      action: 'comment',
      id: 'aaaa1111-1',
      attention: 'request', note: '显式 ID 备注'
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

  it('supports controlled draft task creation while rejecting malformed schedules and safety overrides in project sessions', async () => {
    expect(isManagedTaskEnv({ HARBOR_MANAGED_AGENT: '1' })).toBe(true)
    expect(isManagedTaskEnv({ HARBOR_SESSION_ID: 'sess_1' })).toBe(true)
    expect(isManagedTaskEnv({})).toBe(false)

    const dueIso = '2026-12-26T10:00:00.000Z'
    const draft = makeTask('dddd4444-1', {
      title: 'Split subtask A',
      status: 'todo',
      author: 'session:sess_1',
      sessionIds: []
    })
    call.mockResolvedValueOnce({ ok: true, value: draft })

    const created = await runTask({
      subcommand: 'create',
      positionals: [],
      flags: {
        title: 'Split subtask A',
        description: 'Implement part A',
        acceptance: '- [ ] Unit tests',
        priority: '1',
        planned: '2026-12-25',
        due: dueIso,
        tags: 'auth,subtask',
        parent: 'aaaa1111-1',
        depends: 'bbbb2222-1,bbbb2222-2',
        bot: 'bot_reviewer',
        note: 'Requested in chat'
      }
    })
    expect(created.exitCode).toBe(0)
    expect(call).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_CHANGE, {
      action: 'create',
      fields: {
        title: 'Split subtask A',
        description: 'Implement part A',
        acceptance: '- [ ] Unit tests',
        priority: 1,
        planned: '2026-12-25',
        due: Date.parse(dueIso),
        tags: ['auth', 'subtask'],
        parent: 'aaaa1111-1',
        depends: ['bbbb2222-1', 'bbbb2222-2'],
        assigneeBotId: 'bot_reviewer'
      },
      note: 'Requested in chat'
    })

    call.mockClear()

    // Missing title or unexpected positional argument on create is rejected before RPC
    expect((await runTask({ subcommand: 'create', positionals: [], flags: {} })).exitCode).toBe(2)
    expect(
      (await runTask({ subcommand: 'create', positionals: ['unexpected'], flags: { title: 'x' } })).exitCode
    ).toBe(2)

    // Malformed schedules, legacy intervals, safety, native-mode, session, and source flags are strictly rejected on managed create
    for (const badFlags of [
      { title: 'x', at: 'invalid' },
      { title: 'x', minutes: '60' },
      { title: 'x', every: '' },
      { title: 'x', time: '09:00' },
      { title: 'x', timezone: 'Asia/Shanghai' },
      { title: 'x', tz: 'Asia/Shanghai' },
      { title: 'x', days: '1,3' },
      { title: 'x', 'day-of-month': '15' },
      { title: 'x', 'on-miss': 'remind' },
      { title: 'x', safety: 'plan' },
      { title: 'x', 'native-mode': 'codex:full-auto' },
      { title: 'x', session: 'sess_1' },
      { title: 'x', source: 'https://github.com/org/repo/issues/1' }
    ] as Record<string, string>[]) {
      const denied = await runTask({ subcommand: 'create', positionals: [], flags: badFlags })
      expect(denied.exitCode).toBe(2)
    }
    expect(call).not.toHaveBeenCalled()

    vi.stubEnv('HARBOR_WORKER_OWNER', 'bot_parent')
    call.mockResolvedValueOnce({ ok: true, value: draft })
    const childDraft = await runTask({
      subcommand: 'create',
      positionals: [],
      flags: { title: 'Project follow-up' }
    })
    expect(childDraft.exitCode).toBe(0)
    expect(call).toHaveBeenCalledTimes(1)
    call.mockClear()

    // 1-hop delegated Bot (has HARBOR_BOT_ID) is allowed to create drafts
    vi.stubEnv('HARBOR_BOT_ID', 'bot_child')
    call.mockResolvedValueOnce({ ok: true, value: draft })
    const delegatedBotOk = await runTask({
      subcommand: 'create',
      positionals: [],
      flags: { title: 'Delegated Bot draft' }
    })
    expect(delegatedBotOk.exitCode).toBe(0)
    expect(call).toHaveBeenCalledTimes(1)
  })

  const requestId = 'bcedd12e-403f-4788-aefe-f8df7d7459d0'
  const at = '2030-01-01T12:00:00.000Z'
  const receipt = {
    requestId, sessionId: 'sess_1', command: { action: 'schedule', id: 't1', at: Date.parse(at) },
    status: 'pending', createdAt: 1700000000000, expiresAt: 1700000300000
  }

  it.each<{ subcommand: string; flags: Record<string, string>; command: object }>([
    { subcommand: 'create', flags: { title: 'Report', at },
      command: { action: 'create', fields: { title: 'Report' }, at: Date.parse(at) } },
    { subcommand: 'create', flags: { title: 'Report', every: 'daily', time: '09:00', tz: 'Asia/Shanghai' },
      command: { action: 'create', fields: { title: 'Report' },
        recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '09:00', timeZone: 'Asia/Shanghai' } } },
    { subcommand: 'edit', flags: { title: 'Report', description: 'Review', acceptance: '- [ ] Verify', 'task-version': '2' },
      command: { action: 'edit', id: 't1', version: 2,
        fields: { title: 'Report', description: 'Review', acceptance: '- [ ] Verify' } } },
    { subcommand: 'edit', flags: { acceptance: 'A\nB', every: 'daily', time: '06:00' },
      command: { action: 'edit', id: 't1', fields: { acceptance: 'A\nB' },
        recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '06:00' } } },
    { subcommand: 'schedule', flags: { at }, command: receipt.command },
    { subcommand: 'schedule', flags: { every: 'weekdays' },
      command: { action: 'schedule', id: 't1', recurrence: { mode: 'calendar', frequency: 'weekdays' } } }
  ])('requests confirmation for $subcommand $flags', async ({ subcommand, flags, command }) => {
    call.mockImplementationOnce(async (_, { requestId, command }) => ({ ok: true, value: { ...receipt, requestId, command } }))
    const result = await runTask({ subcommand, positionals: subcommand === 'create' ? [] : ['t1'], flags })
    expect(call).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledWith('task.approval', {
      action: 'request', command, requestId: expect.stringMatching(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
    })
    expect(result).toMatchObject({ exitCode: 0, data: { status: 'pending' },
      text: expect.stringContaining('Awaiting user confirmation') })
    expect('text' in result && result.text).toContain(`harbor task approval ${call.mock.calls[0]![1].requestId}`)
    expect(close).toHaveBeenCalledOnce()
  })

  const pendingReply = async (_method: string, params: { requestId: string }) => ({
    ok: true, value: { ...receipt, requestId: params.requestId }
  })

  it.each(['applied', 'denied', 'failed', 'expired'])('returns %s in the waiting call after a lost poll', async status => {
    vi.useFakeTimers()
    call.mockImplementationOnce(pendingReply)
      .mockResolvedValueOnce({ ok: false, error: { code: 'OUTCOME_UNKNOWN' } })
      .mockImplementationOnce(async (_, { requestId }) => ({
        ok: true, value: { ...receipt, requestId, status, taskId: 't1' }
      }))
    const result = runTask({ subcommand: 'edit', positionals: ['t1'], flags: { acceptance: 'done', wait: '90' } })
    await vi.advanceTimersByTimeAsync(1000)
    const id = call.mock.calls[0]![1].requestId
    expect(await result).toMatchObject({ exitCode: 0, data: { status, requestId: id, taskId: 't1' } })
    expect(call.mock.calls.map(([method, params]) => [method, params.action, params.requestId])).toEqual([
      ['task.approval', 'request', id], ['task.approval', 'get', id], ['task.approval', 'get', id]
    ])
    expect(close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns pending with a lookup command at the deadline and bounds the poll timeout', async () => {
    vi.useFakeTimers()
    call.mockImplementation(pendingReply)
    const result = runTask({ subcommand: 'schedule', positionals: ['t1'], flags: { at, wait: '1' } })
    await vi.advanceTimersByTimeAsync(1000)
    const id = call.mock.calls[0]![1].requestId
    const checkCommand = `harbor task approval ${id}`
    expect(await result).toMatchObject({
      exitCode: 0, data: { status: 'pending', requestId: id, timedOut: true, checkCommand },
      text: expect.stringContaining(checkCommand)
    })
    expect(call).toHaveBeenCalledTimes(2)
    expect(call).toHaveBeenLastCalledWith('task.approval', { action: 'get', requestId: id }, 500)
  })

  it('recovers a lost write reply using only get', async () => {
    vi.useFakeTimers()
    call.mockResolvedValueOnce({ ok: false, error: { code: 'OUTCOME_UNKNOWN' } })
      .mockImplementationOnce(async (_, { requestId }) => ({
        ok: true, value: { ...receipt, requestId, status: 'applied' }
      }))
    const result = runTask({ subcommand: 'create', positionals: [], flags: { title: 'x', at, wait: '2' } })
    await vi.advanceTimersByTimeAsync(500)
    const id = call.mock.calls[0]![1].requestId
    expect(await result).toMatchObject({ data: { requestId: id, status: 'applied' } })
    expect(call).toHaveBeenCalledTimes(2)
    expect(call.mock.calls[1]![1]).toEqual({ action: 'get', requestId: id })
  })

  it('preserves the original request ID on a lost reply without inventing a pending receipt', async () => {
    call.mockResolvedValueOnce({ ok: false, error: { code: 'OUTCOME_UNKNOWN' } })
    const stderr = vi.fn()
    expect(await runCli(['task', 'schedule', 't1', '--at', at, '--json'], { stderr })).toBe(1)
    const id = call.mock.calls[0]![1].requestId
    expect(JSON.parse(stderr.mock.lastCall![0]).error).toMatchObject({
      code: 'OUTCOME_UNKNOWN', details: { requestId: id, checkCommand: `harbor task approval ${id}` }
    })
    expect(call).toHaveBeenCalledOnce()
  })

  it('parses --wait before the task ID and rejects missing or invalid durations before RPC', async () => {
    for (const value of ['', '0', '-1', '1.5', '91', 'abc']) {
      const args = ['task', 'schedule', 't1', '--at', at, '--wait']
      if (value) args.push(value)
      expect(await runCli(args, { stderr: vi.fn() })).toBe(2)
    }
    expect(call).not.toHaveBeenCalled()
    call.mockResolvedValueOnce({ ok: true, value: { ...receipt, status: 'denied' } })
    const stdout = vi.fn()
    expect(await runCli(['task', 'schedule', '--wait', '3', 't1', '--at', at], { stdout })).toBe(0)
    expect(call.mock.calls[0]![1].command.id).toBe('t1')
    expect(call.mock.calls[0]![2]).toBe(3000)
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining('denied'))
    expect(call).toHaveBeenCalledOnce()
  })

  it('resolves an implicit checklist edit and never falls back to direct changes on rejection', async () => {
    const error = { code: 'FORBIDDEN', message: 'Denied' }
    call.mockResolvedValueOnce({ ok: true, value: [makeTask('t1')] }).mockResolvedValueOnce({ ok: false, error })
    const result = await runTask({ subcommand: 'edit', positionals: [], flags: { acceptance: '' } })
    expect(call).toHaveBeenNthCalledWith(1, RPC_METHOD.TASK_LIST, { boundOnly: true })
    expect(call).toHaveBeenNthCalledWith(2, RPC_METHOD.TASK_APPROVAL, {
      action: 'request', requestId: expect.any(String), command: { action: 'edit', id: 't1', fields: { acceptance: '' } }
    })
    expect(call).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ exitCode: 1, error })
  })

  it('keeps title-only edits and unmanaged scheduling direct', async () => {
    call.mockResolvedValue({ ok: true, value: makeTask('t1') })
    await runTask({ subcommand: 'edit', positionals: ['t1'], flags: { title: 'New' } })
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_CHANGE, { action: 'edit', id: 't1', fields: { title: 'New' } })
    vi.stubEnv('HARBOR_MANAGED_AGENT', '')
    vi.stubEnv('HARBOR_SESSION_ID', '')
    await runTask({ subcommand: 'schedule', positionals: ['t1'], flags: { at } })
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_CHANGE, receipt.command)
  })

  it.each(['applied', 'denied', 'failed', 'expired'])('reads %s receipts without deciding', async status => {
    const value = { ...receipt, status,
      ...(status === 'applied' ? { taskId: 't1', version: 3, nextRunAt: Date.parse(at) } : {}),
      ...(status === 'failed' ? { error: 'Version mismatch' } : {}) }
    call.mockResolvedValue({ ok: true, value })
    const stdout = vi.fn()
    const args = ['task', 'approval', requestId]
    expect(await runCli(args, { stdout })).toBe(0)
    expect(call).toHaveBeenCalledWith(RPC_METHOD.TASK_APPROVAL, { action: 'get', requestId })
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining(status))
    if (status === 'applied') expect(stdout).toHaveBeenCalledWith(expect.stringContaining(`#t1\nVersion: 3\nNext run: ${at}`))
    if (status === 'failed') expect(stdout).toHaveBeenCalledWith(expect.stringContaining('Version mismatch'))
    expect(await runCli([...args, '--json'], { stdout })).toBe(0)
    expect(JSON.parse(stdout.mock.lastCall![0])).toEqual({ ok: true, data: value })
  })

  it('rejects self-approval, unsupported field combinations and incomplete schedules without sending RPC', async () => {
    for (const args of [
      ['approval'], ['approval', 'invalid'], ['approval', requestId, '--allow'], ['approval', requestId, 'deny'],
      ['edit', 't1', '--at', at], ['edit', 't1', '--acceptance', 'x', '--safety', 'auto'],
      ['create', '--title', 'x', '--at'], ['create', '--title', 'x', '--every', 'daily', '--parent', 't1'],
      ['schedule', 't1'], ['schedule', '--at', at], ['schedule', 't1', '--at', at, '--minutes', '10'],
      ['schedule', 't1', '--every', 'daily', '--native-mode', 'bypass']
    ]) {
      expect(await runCli(['task', ...args], { stderr: vi.fn() }), args.join(' ')).toBe(2)
    }
    expect(call).not.toHaveBeenCalled()
  })

  it('searches archives, requests scoped changes and never forwards managed delete confirmation', async () => {
    const task = makeTask('t1', { archived: true })
    call.mockResolvedValueOnce({ ok: true, value: [task] })
    const search = await runTask({ subcommand: 'search', positionals: ['proof'], flags: {} })
    expect(search).toMatchObject({ data: [task] })
    expect(call).toHaveBeenCalledWith(RPC_METHOD.TASK_LIST, { query: 'proof' })
    call.mockResolvedValueOnce({ ok: true, value: task })
    await runTask({ subcommand: 'start', positionals: ['t1'], flags: { 'inline-parent': true } })
    expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_CHANGE, { action: 'start', id: 't1', inlineParent: true })
    for (const [subcommand, action] of [['submit-review', 'submitReview'], ['return-review', 'returnReview'],
      ['pause-task', 'pauseTask'], ['resume-task', 'resumeTask'], ['complete', 'complete']] as const) {
      call.mockResolvedValueOnce({ ok: true, value: task })
      await runTask({ subcommand, positionals: ['t1'], flags: { note: 'proof' } })
      expect(call).toHaveBeenLastCalledWith(RPC_METHOD.TASK_CHANGE, { action, id: 't1', note: 'proof' })
    }
    call.mockClear()
    expect((await runTask({ subcommand: 'delete', positionals: ['t1'], flags: { confirm: true } })).exitCode).toBe(2)
    expect(call).not.toHaveBeenCalled()
  })

  it('rejects forbidden subcommands and unsafe edit flags in managed sessions before opening RPC', async () => {
    for (const subcommand of [
      'complete',
      'cancel',
      'delete',
      'start',
      'run-now',
      'backlog',
      'reopen',
      'archive',
      'restore',
      'decide',
      'pause',
      'resume',
      'link',
      'unlink',
      'import',
      'unmerge'
    ]) {
      const res = await runTask({ subcommand, positionals: ['t1'], flags: { title: 'x', confirm: true } })
      expect(res.exitCode).toBe(2)
    }

    const editDesc = await runTask({
      subcommand: 'edit',
      positionals: ['t1'],
      flags: { acceptance: 'x', session: 'not allowed' }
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
