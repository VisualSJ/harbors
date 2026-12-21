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

it('keeps agent project membership fixed, removes legacy memory CLI, and enforces 1-hop Bot delegation rules', async () => {
  vi.stubEnv('HARBOR_SESSION_ID', 'owner')
  vi.stubEnv('HARBOR_BOT_ID', 'bot')
  vi.stubEnv('HARBOR_BOT_SESSION_ID', 'owner')
  try {
    expect((await run('ws', 'create', 'temporary')).code).toBe(1)
    expect((await run('project', 'rm', 'repo')).code).toBe(1)
    expect((await run('memory', 'save', 'topic', '--text', 'x')).code).toBe(2)
    expect((await run('worker', 'bots')).code).toBe(0)
    expect(call).toHaveBeenLastCalledWith(
      'worker.bots',
      expect.objectContaining({ parentSessionId: 'owner', fromBotSession: 'owner' }),
      expect.any(Number)
    )
    expect((await run('worker', 'start', '--workspace', 'repo', '--cwd', '/tmp/wt', '--prompt', 'review')).code).toBe(0)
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
