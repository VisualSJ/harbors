import { beforeEach, expect, it, vi } from 'vitest'
import { createHarborError, err, ok } from '@harbor/contracts'
import { runCli } from '../../../../cli/entry/index.js'

const { call, close, connect } = vi.hoisted(() => ({
  call: vi.fn(), close: vi.fn(), connect: vi.fn()
}))
vi.mock('../../../../cli/rpc-client/index.js', () => ({ connectRpcClient: connect }))

beforeEach(() => {
  vi.resetAllMocks()
  connect.mockResolvedValue(ok({ call, close }))
  call.mockResolvedValue(ok({ sessionId: 's1' }))
})

async function run(...args: string[]) {
  const stdout = vi.fn()
  const stderr = vi.fn()
  const code = await runCli(args, { stdout, stderr })
  return { code, stdout, stderr }
}

it('rejects legacy deletion and missing or ambiguous confirmations before connecting', async () => {
  for (const args of [
    ['stop', 's1', '--remove'],
    ['kill', '--id', 's1', '--remove=true'],
    ['delete', 's1'],
    ['delete', 's1', '--confirm=false'],
    ['delete', 's1', '--confirm', 'false'],
    ['delete', '--id', 's1', '--session', 's2', '--confirm'],
    ['rename', 's1', '--title', '  ']
  ]) {
    const { code, stderr } = await run('session', ...args, '--json')
    expect(code).toBe(2)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('INVALID_ARGUMENT'))
  }
  expect(connect).not.toHaveBeenCalled()
})

it('allows checking the configured plugin source without granting an update or registry override', async () => {
  vi.stubEnv('HARBOR_SESSION_ID', 'owner')
  try {
    call.mockResolvedValueOnce(ok({ updates: [] }))
    expect((await run('agent', 'update', '--check')).code).toBe(0)
    expect(call).toHaveBeenCalledWith('agent.plugins', { action: 'checkUpdates' }, expect.any(Number))
    expect((await run('agent', 'update')).code).toBe(1)
    expect((await run('agent', 'update', '--check', '--registry', 'https://other.invalid')).code).toBe(1)
    expect(call).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllEnvs()
  }
})

it('routes management commands and aliases to session RPCs and keeps the history reader', async () => {
  for (const [command, method] of [
    ['get', 'session.get'], ['capabilities', 'session.capabilities'],
    ['stop', 'session.stop'], ['kill', 'session.stop'], ['archive', 'session.archive'],
    ['restore', 'session.restore'], ['read', 'agent.readSummary']
  ] as const) {
    expect((await run('agent', command, '--id', 's1', '--json')).code).toBe(0)
    expect(call).toHaveBeenLastCalledWith(method, { sessionId: 's1' })
  }
  expect((await run('sessions', 'rename', 's1', '--title', ' Test ')).code).toBe(0)
  expect(call).toHaveBeenLastCalledWith('session.rename', { sessionId: 's1', title: 'Test' })
  call.mockResolvedValueOnce(err(createHarborError('CONFLICT', 'Archive first')))
  const { code, stderr } = await run('session', 'delete', '--confirm', 's1')
  expect(code).toBe(1)
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('CONFLICT'))
  expect(call).toHaveBeenLastCalledWith('session.delete', { sessionId: 's1', confirm: true })
  expect(close).toHaveBeenCalledTimes(call.mock.calls.length)
})

it('requests archived records only on demand and preserves terminal identity and Bot filtering', async () => {
  call.mockResolvedValueOnce(ok([]))
  await run('session', 'list')
  expect(call).toHaveBeenCalledWith('session.list', {})
  call.mockResolvedValueOnce(ok([
    { sessionId: 's1', workspaceId: 'w', sessionKind: 'terminal', agentKind: 'codex',
      management: 'archived', status: 'exited', title: 'Shell' },
    { sessionId: 's2', workspaceId: '__harbor_bots__', botId: 'bot1', title: 'Bot' }
  ]))
  const { stdout } = await run('session', 'ls', '--include-archived')
  expect(call).toHaveBeenLastCalledWith('session.list', { includeArchived: true })
  expect(stdout).toHaveBeenCalledWith('s1\tw\tterminal\texited\tShell [archived]')
})

it('routes worker requests by original conversation and dispatch ID without task coupling', async () => {
  vi.stubEnv('HARBOR_BOT_SESSION_ID', 'owner')
  vi.stubEnv('HARBOR_BOT_ID', 'bot')
  try {
    expect((await run('worker', 'start', '--workspace', 'repo', '--prompt', 'review', '--request-id', 'R')).code).toBe(0)
    expect(call).toHaveBeenLastCalledWith(
      'worker.start',
      expect.objectContaining({
        parentSessionId: 'owner',
        requestId: 'R',
        initialPrompt: 'review'
      }),
      90_000
    )
    expect((await run('worker', 'send', '--id', 'w', '--prompt', 'check')).code).toBe(0)
    expect(call).toHaveBeenLastCalledWith(
      'worker.send',
      expect.objectContaining({
        fromBotSession: 'owner',
        sessionId: 'w',
        content: 'check'
      }),
      90_000
    )
    expect((await run('worker', 'wait', '--dispatch', 'd', '--timeout-ms', '150')).code).toBe(0)
    expect(call).toHaveBeenLastCalledWith(
      'worker.wait',
      expect.objectContaining({
        dispatchId: 'd',
        fromBotSession: 'owner',
        timeoutMs: 150
      }),
      10150
    )
    vi.stubEnv('HARBOR_WORKER_OWNER', 'bot')
    expect((await run('worker', 'start', '--workspace', 'repo', '--prompt', 'recurse')).code).toBe(1)
  } finally {
    vi.unstubAllEnvs()
  }
})

it('forwards child ownership and isolated review only to a project start', async () => {
  vi.stubEnv('HARBOR_BOT_SESSION_ID', 'owner')
  vi.stubEnv('HARBOR_BOT_ID', 'bot')
  try {
    const args = ['--task', 'child-id', '--independent-review', '--prompt', 'verify']
    expect((await run('session', 'child', 'start', '--workspace', 'repo', ...args)).code).toBe(0)
    expect(call).toHaveBeenCalledWith('worker.start', expect.objectContaining({
      taskId: 'child-id', independentReview: true, parentSessionId: 'owner', workspaceId: 'repo'
    }), expect.any(Number))
    expect((await run('session', 'dispatch', 'start', '--bot', 'other', ...args)).code).toBe(2)
    expect((await run('session', 'child', 'send', '--id', 's1', ...args)).code).toBe(2)
    expect(call.mock.calls.map(([method]) => method)).toEqual(['workspace.list', 'worker.start'])
  } finally {
    vi.unstubAllEnvs()
  }
})

it('keeps agent project membership fixed, removes legacy memory CLI, and enforces 1-hop Bot delegation rules', async () => {
  vi.stubEnv('HARBOR_SESSION_ID', 'owner')
  vi.stubEnv('HARBOR_BOT_ID', 'bot')
  vi.stubEnv('HARBOR_BOT_SESSION_ID', 'owner')
  try {
    expect((await run('ws', 'create', 'temporary')).code).toBe(0)
    expect(call).toHaveBeenLastCalledWith('workspace.create', expect.objectContaining({ name: 'temporary' }))
    expect((await run('project', 'rm', 'repo')).code).toBe(1)
    expect((await run('memory', 'save', 'topic', '--text', 'x')).code).toBe(2)
    expect((await run('session', 'dispatch', 'bots')).code).toBe(0)
    expect(call).toHaveBeenLastCalledWith(
      'worker.bots',
      expect.objectContaining({ parentSessionId: 'owner', fromBotSession: 'owner' }),
      expect.any(Number)
    )
    expect((await run('session', 'child', 'start', '--workspace', 'repo', '--cwd', '/tmp/wt', '--prompt', 'review')).code).toBe(0)
    expect(call).toHaveBeenLastCalledWith(
      'worker.start',
      expect.objectContaining({ workspaceId: 'repo', cwd: '/tmp/wt', useDefaultAgent: true }),
      90_000
    )
    expect(
      (
        await run(
          'worker',
          'start',
          '--workspace',
          'repo',
          '--agent',
          'codex',
          '--model',
          'gpt-5-codex',
          '--effort',
          'high',
          '--prompt',
          'audit'
        )
      ).code
    ).toBe(0)
    expect(call).toHaveBeenLastCalledWith(
      'worker.start',
      expect.objectContaining({
        workspaceId: 'repo',
        agentKind: 'codex',
        model: 'gpt-5-codex',
        effort: 'high',
        initialPrompt: 'audit'
      }),
      90_000
    )
    expect((await run('worker', 'start', '--workspace', 'repo', '--host', 'mini', '--prompt', 'cross-ws')).code).toBe(2)
    expect((await run('worker', 'start', '--bot', 'reviewer', '--model', 'opus', '--prompt', 'audit')).code).toBe(2)
    expect((await run('worker', 'start', '--bot', 'reviewer', '--agent', 'codex', '--prompt', 'audit')).code).toBe(2)
    expect((await run('worker', 'start', '--bot', 'reviewer', '--effort', 'high', '--prompt', 'audit')).code).toBe(2)
    expect((await run('worker', 'start', '--bot', 'reviewer', '--host', 'mini', '--prompt', 'audit')).code).toBe(0)
    expect(call).toHaveBeenLastCalledWith(
      'worker.start',
      expect.objectContaining({
        parentSessionId: 'owner',
        fromBotSession: 'owner',
        targetBotId: 'reviewer',
        targetHost: 'mini',
        initialPrompt: 'audit'
      }),
      90_000
    )

    // Delegated child Bot session: allowed to spawn same-host project Workers, forbidden from 2nd-hop Bot delegation
    vi.stubEnv('HARBOR_DELEGATED_BY', 'parent_bot')
    expect((await run('worker', 'start', '--workspace', 'repo', '--prompt', 'local-work')).code).toBe(0)
    expect((await run('worker', 'start', '--bot', 'third-bot', '--prompt', 're-delegate')).code).toBe(1)
  } finally {
    vi.unstubAllEnvs()
  }
})

it('refuses managed handoffs, ambiguous destinations and busy receivers', async () => {
  vi.stubEnv('HARBOR_SESSION_ID', 's1')
  try {
    expect((await run('session', 'handoff', 's1')).code).toBe(1)
  } finally {
    vi.unstubAllEnvs()
  }
  for (const flags of [['--host', 'peer'], ['--new', 'default', '--to', 's2'], ['--context', 'manual'],
    ['--accept', 'x'], ['--interrupt'], ['--to', 's1']]) {
    expect((await run('session', 'handoff', 's1', ...flags)).code).toBe(2)
  }
  expect(connect).not.toHaveBeenCalled()
  call.mockResolvedValueOnce(ok({ agentMode: 'structured' }))
    .mockResolvedValueOnce(ok({ agentMode: 'structured', status: 'running' }))
  expect((await run('session', 'handoff', 's1', '--to', 's2')).code).toBe(1)
  expect(call).toHaveBeenCalledTimes(2)
  expect(close).toHaveBeenCalledOnce()
})

it('omits history in manual mode and binds confirmation to the destination', async () => {
  const source = { sessionId: 's1', agentMode: 'structured', title: 'Test', cwd: '/nonexistent/harbor-test', botId: 'b1' }
  call.mockResolvedValue(ok(source))
  const args = ['session', 'handoff', 's1', '--json', '--context', 'manual', '--goal', 'Review',
    '--next', 'Verify', '--bot', 'b2', '--host']
  const preview = await run(...args, 'peer')
  const { data } = JSON.parse(preview.stdout.mock.calls[0]![0])
  expect(data.packet.history).toEqual({ omitted: true })
  expect(data.packet.source.git.unavailable).toBe(true)
  expect((await run(...args, 'other', '--accept', data.accept)).code).toBe(1)
  expect(call.mock.calls.map(args => args[0])).toEqual(['session.get', 'session.get'])
  expect((await run(...args, 'peer', '--accept', data.accept)).code).toBe(0)
  expect(call).toHaveBeenLastCalledWith('worker.start', expect.objectContaining({
    parentSessionId: 's1', targetHost: 'peer', targetBotId: 'b2', initialPrompt: data.prompt
  }), expect.any(Number))
})
