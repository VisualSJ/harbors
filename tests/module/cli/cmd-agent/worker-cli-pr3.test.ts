import { installTestAgent } from '../../../fixtures/install-test-agent.js'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { RPC_METHOD, type SessionRecord } from '@harbor/contracts'
import { runAgentCommand } from '../../../../cli/cmd-agent/index.js'
import { parseArgv, runCli } from '../../../../cli/entry/index.js'
import { connectRpcClient } from '../../../../cli/rpc-client/index.js'
import { startHarborDaemon } from '../../../../server/index.js'

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return dir
}

describe('PR 3 harbor worker CLI flags & validation', () => {
  it('rejects missing or conflicting stop targets before connecting', async () => {
    const cases: Array<{ flags: Record<string, string | boolean>; positionals: string[] }> = [
      { flags: {}, positionals: [] },
      { flags: { all: true, id: 'one' }, positionals: [] },
      { flags: { all: true }, positionals: ['one'] },
      { flags: { id: 'one' }, positionals: ['two'] }
    ]
    for (const args of cases) {
      const result = await runAgentCommand({ worker: true, subcommand: 'stop', json: true, ...args })
      expect(result).toMatchObject({ exitCode: 2, error: { code: 'INVALID_ARGUMENT' } })
    }
  })

  it('validates invalid --scope, --offset, --limit, and --worktree/--branch flag combinations before RPC', async () => {
    const badScope = await runAgentCommand({
      worker: true,
      subcommand: 'list',
      positionals: [],
      flags: { scope: 'global' },
      json: true
    })
    expect(badScope.exitCode).toBe(2)
    expect(badScope.error?.code).toBe('INVALID_ARGUMENT')

    const badOffset = await runAgentCommand({
      worker: true,
      subcommand: 'read',
      positionals: ['disp_1'],
      flags: { offset: '-5' },
      json: true
    })
    expect(badOffset.exitCode).toBe(2)

    const badLimit = await runAgentCommand({
      worker: true,
      subcommand: 'read',
      positionals: ['disp_1'],
      flags: { limit: '0' },
      json: true
    })
    expect(badLimit.exitCode).toBe(2)

    const branchWithoutWt = await runAgentCommand({
      worker: true,
      subcommand: 'start',
      positionals: [],
      flags: { workspace: 'ws_1', branch: 'feat/x', prompt: 'hi' },
      json: true
    })
    expect(branchWithoutWt.exitCode).toBe(2)

    const wtWithBot = await runAgentCommand({
      worker: true,
      subcommand: 'start',
      positionals: [],
      flags: { bot: 'Reviewer', worktree: true, prompt: 'hi' },
      json: true
    })
    expect(wtWithBot.exitCode).toBe(2)
  })

  async function setupDaemon() {
    const harborHome = makeTempDir('hb-wcli-home-')
    const repoDir = makeTempDir('hb-wcli-repo-')
    const mockBinDir = makeTempDir('hb-wcli-bin-')

    mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@harbors.local'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Harbor Test'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'README.md'), '# CLI Test\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    writeFileSync(
      join(mockBinDir, 'codex'),
      `#!${process.execPath}
if (process.argv.includes('--version') || process.argv.includes('-V')) {
  process.stdout.write('codex-cli 0.1.0\\n')
  process.exit(0)
}
process.stdin.resume()
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '22222222-3333-4444-5555-666666666666' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'CLI_WORKER_REPLY_0123456789' } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n')
  process.exit(0)
})
`,
      { mode: 0o755 }
    )
    const prevPath = process.env.PATH
    process.env.PATH = `${mockBinDir}:${prevPath ?? ''}`
    onTestFinished(() => {
      process.env.PATH = prevPath
    })

    await installTestAgent(harborHome, 'codex')
    const daemon = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      nodeLoopbackOnly: true,
      lanLoopbackOnly: true
    })
    onTestFinished(async () => {
      await daemon.shutdown({ stopProcessHost: true }).catch(() => {})
    })

    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (!clientRes.ok) throw new Error(clientRes.error.message)
    const client = clientRes.value
    onTestFinished(() => client.close())

    const wsRes = await client.call<{ workspaceId: string }>(RPC_METHOD.WORKSPACE_REGISTER, {
      repoPath: repoDir,
      name: 'cli-project'
    })
    if (!wsRes.ok) throw new Error(wsRes.error.message)

    const botRes = await client.call<{ botId: string }>(RPC_METHOD.BOT_CREATE, {
      name: 'CliBot',
      agentKind: 'codex'
    })
    if (!botRes.ok) throw new Error(botRes.error.message)

    const chat1 = await client.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: botRes.value.botId,
      title: 'CLI Chat 1'
    })
    const chat2 = await client.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: botRes.value.botId,
      title: 'CLI Chat 2'
    })
    if (!chat1.ok || !chat2.ok) throw new Error('chat create failed')

    return { harborHome, repoDir, client, wsRes, chat1, chat2 }
  }

  it('lets a managed main chat search another project chat without exposing credential values', async () => {
    const { harborHome, wsRes, chat1 } = await setupDaemon()
    const run = async (...args: string[]) => {
      let output = ''
      const capture = (line: string) => { output += line }
      await runCli(['session', ...args, '--home', harborHome, '--json'], { stdout: capture, stderr: capture })
      return JSON.parse(output)
    }
    const started = await run('start', '--workspace', wsRes.value.workspaceId, '--agent', 'codex',
      '--prompt', 'Animation review token=private123', '--wait')
    const id = started.data.sessionId
    vi.stubEnv('HARBOR_HOME', harborHome)
    vi.stubEnv('HARBOR_SESSION_ID', chat1.value.sessionId)
    onTestFinished(() => { vi.unstubAllEnvs() })
    const preview = await run('history', id, '--search', 'Animation')
    expect(preview).toMatchObject({ data: { items: [{ text: 'Animation review token=[REDACTED]' }] } })
    expect((await run('history', id, '--search', 'private123')).data.items).toEqual([])
    const detail = await run('history', id, '--detail', String(preview.data.items[0].seq))
    expect(detail.data.items[0].text).toBe('Animation review token=[REDACTED]')
    vi.stubEnv('HARBOR_SESSION_ID', id)
    expect((await run('history', '--search', 'private123')).data.items[0].text).toContain('private123')
  })

  it('previews and delivers a session handoff through the CLI and daemon', async () => {
    const { harborHome, repoDir, client, wsRes, chat1, chat2 } = await setupDaemon()
    const run = async (...args: string[]) => {
      let output = ''
      const capture = (line: string) => { output += line }
      await runCli(['session', ...args, '--home', harborHome, '--json'], { stdout: capture, stderr: capture })
      return JSON.parse(output)
    }
    const started = await run('start', '--workspace', wsRes.value.workspaceId, '--agent', 'codex',
      '--prompt', 'Review token=private123', '--wait')
    expect(started).toMatchObject({ ok: true })
    const id = started.data.sessionId
    const args = ['handoff', id, '--new', 'codex', '--next', 'Verify changes']
    const preview = await run(...args)
    expect(preview).toMatchObject({ ok: true, data: { packet: {
      source: { sessionId: id, git: { branch: 'main', changed: 0 } },
      progress: 'CLI_WORKER_REPLY_0123456789', next: 'Verify changes'
    } } })
    expect(JSON.stringify(preview)).not.toContain('private123')
    expect((await run('handoff', id, '--to', id)).ok).toBe(false)
    expect((await run(...args, '--to', chat1.value.sessionId)).ok).toBe(false)
    writeFileSync(join(repoDir, 'README.md'), 'edited')
    expect(await run(...args, '--accept', preview.data.accept)).toMatchObject({ error: { code: 'CONFLICT' } })
    const updated = await run(...args)
    const sent = await run(...args, '--accept', updated.data.accept)
    expect(sent).toMatchObject({ ok: true, data: { sourceSessionId: id } })
    expect(sent.data.sessionId).not.toBe(id)
    const history = await run('history', sent.data.sessionId)
    expect(history.data.items[0].text).toContain(id)
    const deliver = async (...flags: string[]) => {
      const draft = await run('handoff', ...flags)
      expect(draft).toMatchObject({ ok: true })
      const receipt = await run('handoff', ...flags, '--accept', draft.data.accept)
      expect(receipt).toMatchObject({ ok: true })
      return receipt.data
    }
    expect((await deliver(id, '--to', chat2.value.sessionId)).sessionId).toBe(chat2.value.sessionId)
    expect((await deliver(chat1.value.sessionId, '--new', 'default')).sessionId).toBeTruthy()
    const bot = await client.call<{ botId: string }>(RPC_METHOD.BOT_CREATE, { name: 'Receiver', agentKind: 'codex' })
    if (!bot.ok) throw new Error(bot.error.message)
    expect((await deliver(chat1.value.sessionId, '--bot', bot.value.botId)).dispatchId).toBeTruthy()
  })

  it('executes worker start --title/--worktree/--branch, list --scope bot, wait --dispatch/--all, read --offset/--limit & stop --all over daemon RPC', async () => {
    const { harborHome, repoDir, wsRes, chat1, chat2 } = await setupDaemon()
    const runWorkerCli = (argv: string[]) => {
      const parsed = parseArgv(['worker', ...argv])
      return runAgentCommand({
        worker: true,
        subcommand: parsed.subcommand,
        positionals: parsed.positionals,
        flags: parsed.flags,
        json: true,
        harborHome
      })
    }

    const runSessionCli = (argv: string[]) => {
      const parsed = parseArgv(['session', ...argv])
      return runAgentCommand({ ...parsed, json: true, harborHome })
    }
    expect((await runSessionCli(['child', 'start', '--bot', 'other'])).exitCode).toBe(2)
    expect((await runSessionCli(['dispatch', 'start', '--workspace', 'project'])).exitCode).toBe(2)

    // 1. worker start --title --worktree --branch
    const started1 = await runWorkerCli([
      'start',
      '--workspace',
      wsRes.value.workspaceId,
      '--parent',
      chat1.value.sessionId,
      '--agent',
      'codex',
      '--title',
      'Explicit CLI Title',
      '--worktree',
      '--branch',
      'feat/cli-wt',
      '--prompt',
      'Run task 1'
    ])
    expect(started1.exitCode).toBe(0)
    const s1Data = started1.data as SessionRecord & { dispatchId: string }
    expect(s1Data.title).toBe('Explicit CLI Title')
    expect(s1Data.cwd).not.toBe(repoDir)

    const started2 = await runSessionCli([
      'child', 'start',
      '--workspace',
      wsRes.value.workspaceId,
      '--parent',
      chat2.value.sessionId,
      '--agent',
      'codex',
      '--title',
      'Chat 2 Worker',
      '--prompt',
      'Run task 2'
    ])
    expect(started2.exitCode).toBe(0)
    const s2Data = started2.data as SessionRecord & { dispatchId: string }

    expect(s2Data.createdBySessionId).toBe(chat2.value.sessionId)
    expect(s2Data.workspaceId).toBe(wsRes.value.workspaceId)
    for (const session of [chat2.value, s2Data]) {
      const managed = await connectRpcClient({ harborHome, autoStart: false, managedAgent: true,
        managedSessionId: session.sessionId })
      if (!managed.ok) throw new Error(managed.error.message)
      try {
        const refreshed = await managed.value.call(RPC_METHOD.AGENT_PLUGINS, { action: 'reload' })
        expect(refreshed).toMatchObject({ ok: true, value: { canManageLocal: false } })
        for (const params of [{ action: 'checkUpdates', registryUrl: 'https://other.invalid' },
          { action: 'uninstall', pluginId: 'codex' }]) {
          expect(await managed.value.call(RPC_METHOD.AGENT_PLUGINS, params)).toMatchObject({
            ok: false, error: { code: 'UNAUTHORIZED' }
          })
        }
      } finally {
        await managed.value.close()
      }
    }

    // 2. worker wait --all & worker wait --dispatch d1,d2
    const waitAll = await runWorkerCli([
      'wait',
      '--all',
      '--parent',
      chat1.value.sessionId,
      '--timeout-ms',
      '5000'
    ])
    expect(waitAll.exitCode).toBe(0)
    expect((waitAll.data as { allSettled: boolean }).allSettled).toBe(true)

    const waitMulti = await runWorkerCli([
      'wait',
      '--dispatch',
      `${s1Data.dispatchId},${s2Data.dispatchId}`,
      '--timeout-ms',
      '5000'
    ])
    expect(waitMulti.exitCode).toBe(0)
    expect((waitMulti.data as { items: unknown[] }).items).toHaveLength(2)

    const select = ['child', 'start', '--workspace', wsRes.value.workspaceId, '--parent', chat2.value.sessionId,
      '--session', s2Data.sessionId, '--prompt', 'Explicit follow-up']
    expect((await runSessionCli([...select, '--new'])).exitCode).toBe(2)
    const reused = await runSessionCli(select)
    expect(reused.data).toMatchObject({ sessionId: s2Data.sessionId, reused: true })
    expect((reused.data as { dispatchId: string }).dispatchId).not.toBe(s2Data.dispatchId)

    // 3. worker read --offset 4 --limit 12
    const pagedRead = await runWorkerCli([
      'read',
      '--dispatch',
      s1Data.dispatchId,
      '--offset',
      '4',
      '--limit',
      '12'
    ])
    expect(pagedRead.exitCode).toBe(0)
    const pagedSummary = (pagedRead.data as { summary: { assistantReply: string } }).summary
    expect(pagedSummary.assistantReply).toBe('WORKER_REPLY')

    // 4. worker list (scoped to chat1) vs worker list --scope bot (both chat1 & chat2 workers)
    const listSession = await runWorkerCli(['list', '--parent', chat1.value.sessionId])
    expect(listSession.exitCode).toBe(0)
    expect((listSession.data as unknown[]).length).toBe(1)

    const listBot = await runWorkerCli([
      'list',
      '--parent',
      chat1.value.sessionId,
      '--scope',
      'bot'
    ])
    expect(listBot.exitCode).toBe(0)
    expect((listBot.data as unknown[]).length).toBe(2)

    // 5. worker stop --all --parent chat1
    const stopAll = await runWorkerCli(['stop', '--all', '--parent', chat1.value.sessionId])
    expect(stopAll.exitCode).toBe(0)
    expect(stopAll.data).toMatchObject({
      parentSessionId: chat1.value.sessionId,
      stoppedCount: 0
    })
  })
})
