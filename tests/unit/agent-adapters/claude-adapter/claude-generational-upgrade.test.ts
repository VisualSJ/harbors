import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, IStructuredAgentSession } from '@harbor/contracts'
import {
  createClaudeAdapter,
  readClaudeSessionUsageBaseline,
  slugifyClaudeProjectPath
} from '../../../../agent-adapters/claude-adapter/index.js'
import { clearCliVersionCache } from '../../../../agent-adapters/event-normalizer/index.js'
import { createInlineProcessHost } from '../../../../server/process-host/index.js'

const tempDirs: string[] = []
const activeSessions: IStructuredAgentSession[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearCliVersionCache()
  while (activeSessions.length > 0) {
    const s = activeSessions.pop()
    if (s) {
      await s.stop().catch(() => {})
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
})

const MOCK_CLAUDE_SCRIPT = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });

const versionBanner = process.env.MOCK_CLAUDE_VERSION || '2.1.12 (Claude Code)';
if (process.argv[2] === '--version') {
  process.stdout.write(versionBanner + '\n');
  process.exit(0);
}

if (process.env.MOCK_ARGV_LOG) {
  fs.appendFileSync(process.env.MOCK_ARGV_LOG, JSON.stringify(process.argv.slice(2)) + '\n', 'utf8');
}

if (process.env.MOCK_REJECT_EFFORT === '1' && process.argv.includes('--effort')) {
  // Simulate a cold CLI that parses flags after the ordinary silent-start deadline.
  if (process.env.MOCK_COLD_START) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120)
  process.stderr.write("error: unknown option '--effort'\n");
  process.exit(1);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
if (process.env.MOCK_STDIN_LOG) {
  rl.on('line', (l) => fs.appendFileSync(process.env.MOCK_STDIN_LOG, l + '\n', 'utf8'));
}

const resumeIdx = process.argv.indexOf('--resume');
const boundSessionId = resumeIdx !== -1 ? process.argv[resumeIdx + 1] : 'claude-sess-live-1';

// Immediate startup stdout init signal
send({ type: 'system', subtype: 'init', session_id: boundSessionId });

let turnNum = 0;

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.type === 'user') {
    turnNum += 1;
    const text = typeof msg.message?.content === 'string'
      ? msg.message.content
      : (msg.message?.content?.[0]?.text || '');

    if (text === 'resumed-turn-1') {
      send({
        type: 'assistant',
        message: { id: 'a-1', content: [{ type: 'text', text: 'Resumed reply 1' }] }
      });
      const frame = {
        type: 'result',
        subtype: 'success',
        uuid: 'res-uuid-1',
        session_id: boundSessionId,
        total_cost_usd: 0.07,
        usage: { input_tokens: 1350, output_tokens: 520, cache_read_input_tokens: 260 }
      };
      // Emit duplicate uuid to verify idempotency
      send(frame);
      send(frame);
      return;
    }

    if (text === 'resumed-turn-2') {
      send({
        type: 'assistant',
        message: { id: 'a-2', content: [{ type: 'text', text: 'Resumed reply 2' }] }
      });
      send({
        type: 'result',
        subtype: 'success',
        uuid: 'res-uuid-2',
        session_id: boundSessionId,
        total_cost_usd: 0.09,
        usage: { input_tokens: 1600, output_tokens: 620, cache_read_input_tokens: 300 }
      });
      return;
    }

    if (text === 'need-tool-approval') {
      send({
        type: 'control_request',
        request_id: 'claude-perm-77',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'rm -rf build' }
        }
      });
      return;
    }

    if (text === 'ask-question') {
      send({
        type: 'control_request',
        request_id: 'claude-ask-88',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          input: {
            questions: [
              {
                header: 'Database',
                question: 'Which database driver should we use?',
                options: [
                  { label: 'SQLite', description: 'Embedded local database' },
                  { label: 'PostgreSQL', description: 'Managed server database' }
                ]
              }
            ]
          }
        }
      });
      return;
    }

    send({
      type: 'assistant',
      message: {
        id: 'a-generic-' + turnNum,
        content: [{ type: 'text', text: 'Args=' + process.argv.slice(2).join(' ') }]
      }
    });
    send({
      type: 'result',
      subtype: 'success',
      uuid: 'res-generic-' + Date.now() + '-' + turnNum,
      session_id: boundSessionId,
      total_cost_usd: 0.01 * turnNum,
      usage: { input_tokens: 100 * turnNum, output_tokens: 40 * turnNum, cache_read_input_tokens: 10 * turnNum }
    });
    return;
  }

  if (msg.type === 'control_response') {
    const reqId = msg.response?.request_id;
    if (reqId === 'claude-perm-77') {
      const behavior = msg.response?.response?.behavior;
      send({
        type: 'assistant',
        message: { id: 'a-perm-done', content: [{ type: 'text', text: 'Tool decision=' + behavior }] }
      });
      send({
        type: 'result',
        subtype: 'success',
        uuid: 'res-perm-77',
        session_id: boundSessionId,
        usage: { input_tokens: 50, output_tokens: 20 }
      });
      return;
    }
    if (reqId === 'claude-ask-88') {
      const ans = msg.response?.response?.updatedInput?.answers?.['Which database driver should we use?'] || '';
      send({
        type: 'assistant',
        message: { id: 'a-ask-done', content: [{ type: 'text', text: 'Picked DB=' + ans }] }
      });
      send({
        type: 'result',
        subtype: 'success',
        uuid: 'res-ask-88',
        session_id: boundSessionId,
        usage: { input_tokens: 80, output_tokens: 30 }
      });
    }
  }
});
`

async function createMockClaudeBinary(dir: string): Promise<string> {
  const binPath = path.join(dir, 'mock-claude')
  await writeFile(binPath, `#!${process.execPath}\n${MOCK_CLAUDE_SCRIPT}`, { mode: 0o700 })
  await chmod(binPath, 0o700)
  return binPath
}

describe('Module 3: claude-adapter generational drivers (modern-stream + legacy-stream)', () => {
  it('computes exact per-turn token/cost deltas on --resume from local transcript baseline and deduplicates result.uuid', async () => {
    const dir = await makeTempDir('hb-claude-tokens-')
    const wsDir = path.join(dir, 'project-alpha')
    const claudeConfigDir = path.join(dir, 'claude-home')
    const slug = slugifyClaudeProjectPath(wsDir)
    const projectTranscriptDir = path.join(claudeConfigDir, 'projects', slug)
    await mkdir(wsDir, { recursive: true })
    await mkdir(projectTranscriptDir, { recursive: true })

    const sessionId = 'sess_resume_baseline_01'
    await writeFile(
      path.join(projectTranscriptDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          sessionId,
          cwd: wsDir,
          message: { role: 'user', content: 'Initial historical prompt' }
        }),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          uuid: 'res-uuid-0',
          session_id: sessionId,
          total_cost_usd: 0.05,
          usage: { input_tokens: 1000, output_tokens: 400, cache_read_input_tokens: 200 }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const mockClaude = await createMockClaudeBinary(dir)
    const adapter = createClaudeAdapter()
    const spawned = await adapter.spawnStructured({
      sessionId: 'sess-claude-res',
      workspaceId: 'ws-alpha',
      cwd: wsDir,
      commandOverride: mockClaude,
      resumeExternalSessionId: sessionId,
      env: { CLAUDE_CONFIG_DIR: claudeConfigDir }
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    activeSessions.push(spawned.value)

    const events: AgentEvent[] = []
    spawned.value.onEvent((ev) => events.push(ev))

    expect((await spawned.value.sendTurn('resumed-turn-1')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn.finished')).toHaveLength(1)
    })

    const baseline = await readClaudeSessionUsageBaseline(sessionId, wsDir, {
      claudeConfigDir
    })
    expect(baseline).toMatchObject({
      inputTokens: 1000,
      outputTokens: 400,
      cacheReadTokens: 200,
      totalCostUsd: 0.05,
      lastResultUuid: 'res-uuid-0'
    })

    // Duplicate result.uuid emitted only 1 turn.finished, with exact delta (1350-1000=350, 520-400=120, 260-200=60)
    const turn1Finish = events.find(
      (e): e is Extract<AgentEvent, { type: 'turn.finished' }> => e.type === 'turn.finished'
    )!
    expect(turn1Finish.usage).toEqual({
      inputTokens: 350,
      outputTokens: 120,
      cacheReadTokens: 60
    })

    // Turn 2 delta: (1600-1350=250, 620-520=100, 300-260=40)
    expect((await spawned.value.sendTurn('resumed-turn-2')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn.finished')).toHaveLength(2)
    })
    const turn2Finish = events.filter(
      (e): e is Extract<AgentEvent, { type: 'turn.finished' }> => e.type === 'turn.finished'
    )[1]!
    expect(turn2Finish.usage).toEqual({
      inputTokens: 250,
      outputTokens: 100,
      cacheReadTokens: 40
    })
  })

  it('discovers external Claude sessions under ~/.claude/projects with tag sanitization, symlink/sidechain filtering, and malformed JSON tolerance', async () => {
    const dir = await makeTempDir('hb-claude-disc-')
    const wsDir = path.join(dir, 'repo-one')
    const otherWsDir = path.join(dir, 'repo-two')
    const claudeConfigDir = path.join(dir, 'claude-cfg')
    const slugOne = slugifyClaudeProjectPath(wsDir)
    const projOneDir = path.join(claudeConfigDir, 'projects', slugOne)
    const projTwoDir = path.join(claudeConfigDir, 'projects', slugifyClaudeProjectPath(otherWsDir))
    await mkdir(wsDir, { recursive: true })
    await mkdir(otherWsDir, { recursive: true })
    await mkdir(projOneDir, { recursive: true })
    await mkdir(projTwoDir, { recursive: true })

    // Valid session with IDE tag noise and malformed first line
    await writeFile(
      path.join(projOneDir, 'session_valid_001.jsonl'),
      [
        '{corrupted-json-line',
        JSON.stringify({
          type: 'user',
          sessionId: 'session_valid_001',
          cwd: wsDir,
          message: {
            role: 'user',
            content:
              '<ide_opened_file>src/app.ts</ide_opened_file><system-reminder>secret</system-reminder>Refactor auth middleware'
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    // Sidechain session -> must be skipped
    await writeFile(
      path.join(projOneDir, 'session_sidechain_002.jsonl'),
      JSON.stringify({
        type: 'user',
        isSidechain: true,
        sessionId: 'session_sidechain_002',
        cwd: wsDir,
        message: { role: 'user', content: 'Subagent task' }
      }) + '\n',
      'utf8'
    )

    // Subagent agent-*.jsonl -> must be skipped
    await writeFile(
      path.join(projOneDir, 'agent-sub_003.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'agent-sub_003',
        cwd: wsDir,
        message: { role: 'user', content: 'Internal agent' }
      }) + '\n',
      'utf8'
    )

    // Other workspace session -> must be skipped
    await writeFile(
      path.join(projTwoDir, 'session_other_004.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'session_other_004',
        cwd: otherWsDir,
        message: { role: 'user', content: 'Other project' }
      }) + '\n',
      'utf8'
    )

    // Symlink file -> must be skipped
    const outsideTarget = path.join(dir, 'outside.jsonl')
    await writeFile(
      outsideTarget,
      JSON.stringify({
        type: 'user',
        sessionId: 'session_symlink_005',
        cwd: wsDir,
        message: { role: 'user', content: 'Symlinked' }
      }) + '\n',
      'utf8'
    )
    await symlink(outsideTarget, path.join(projOneDir, 'session_symlink_005.jsonl'))

    const adapter = createClaudeAdapter()
    expect(adapter.manifest.supportsExternalDiscovery).toBe(true)
    const discovered = await adapter.listExternalSessions!({
      cwd: wsDir,
      env: { CLAUDE_CONFIG_DIR: claudeConfigDir }
    })
    expect(discovered.ok).toBe(true)
    if (!discovered.ok) return
    expect(discovered.value).toHaveLength(1)
    expect(discovered.value[0]).toMatchObject({
      externalSessionId: 'session_valid_001',
      agentKind: 'claude',
      cwd: wsDir,
      title: 'Refactor auth middleware'
    })
  })

  it('supports runtime setConfigOption for model and thought_level with transparent --resume hot-reconnect on the next turn', async () => {
    const dir = await makeTempDir('hb-claude-livecfg-')
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const argvLog = path.join(dir, 'argv.jsonl')
    const mockClaude = await createMockClaudeBinary(dir)

    const adapter = createClaudeAdapter()
    const spawned = await adapter.spawnStructured({
      sessionId: 'sess-claude-cfg',
      workspaceId: 'ws-cfg',
      cwd: wsDir,
      commandOverride: mockClaude,
      model: 'sonnet',
      effort: 'medium',
      env: { MOCK_ARGV_LOG: argvLog }
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    activeSessions.push(spawned.value)

    const events: AgentEvent[] = []
    spawned.value.onEvent((ev) => events.push(ev))

    // Initial config exposes mode, model, and thought_level
    const cfgEv = events.find(
      (e): e is Extract<AgentEvent, { type: 'config.updated' }> => e.type === 'config.updated'
    )!
    expect(cfgEv.options.map((o) => ({ id: o.id, current: o.currentValue }))).toEqual([
      { id: 'mode', current: 'default' },
      { id: 'model', current: 'sonnet' },
      { id: 'thought_level', current: 'medium' },
      { id: 'speed', current: 'cli-default' }
    ])

    // Turn 1 binds externalSessionId 'claude-sess-live-1'
    expect((await spawned.value.sendTurn('first turn')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn.finished')).toHaveLength(1)
    })

    // Runtime switch of model & thought_level
    const updatedModel = await spawned.value.setConfigOption!('model', 'claude-opus-4-6')
    expect(updatedModel.ok).toBe(true)
    const updatedEffort = await spawned.value.setConfigOption!('thought_level', 'xhigh')
    expect(updatedEffort.ok).toBe(true)
    if (updatedEffort.ok) {
      expect(updatedEffort.value.find((o) => o.id === 'model')?.currentValue).toBe(
        'claude-opus-4-6'
      )
      expect(updatedEffort.value.find((o) => o.id === 'thought_level')?.currentValue).toBe('xhigh')
    }

    expect((await spawned.value.setConfigOption!('speed', 'fast')).ok).toBe(true)
    // Turn 2 transparently reconnects with --resume claude-sess-live-1 --model claude-opus-4-6 --settings {"fastMode":true} --effort xhigh
    expect((await spawned.value.sendTurn('second turn')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn.finished')).toHaveLength(2)
    })
    // No spurious agent.exited during internal hot-reconnect
    expect(events.some((e) => e.type === 'agent.exited')).toBe(false)

    const deltaTexts = events
      .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta' && e.role === 'assistant')
      .map((e) => e.delta)
      .join('\n')
    expect(deltaTexts).toContain(
      '--resume claude-sess-live-1 --model claude-opus-4-6 --settings {"fastMode":true} --effort xhigh'
    )
  })

  it('persists pendingApprovals across attachStructured and handles AskUserQuestion via waiting_input even in bypass mode', async () => {
    const dir = await makeTempDir('hb-claude-ho-ask-')
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const mockClaude = await createMockClaudeBinary(dir)
    const processHost = createInlineProcessHost()

    try {
      const adapter = createClaudeAdapter()

      // 1. Handover with pending approval
      const spawned = await adapter.spawnStructured({
        sessionId: 'sess-claude-ho',
        workspaceId: 'ws-ho',
        cwd: wsDir,
        commandOverride: mockClaude,
        processHost
      })
      expect(spawned.ok).toBe(true)
      if (!spawned.ok) return

      const eventsA: AgentEvent[] = []
      spawned.value.onEvent((ev) => eventsA.push(ev))

      expect((await spawned.value.sendTurn('need-tool-approval')).ok).toBe(true)
      await vi.waitFor(() => {
        expect(eventsA.some((e) => e.type === 'approval.requested')).toBe(true)
      })
      await spawned.value.detach!()

      const listed = await processHost.list()
      expect(listed.ok).toBe(true)
      if (!listed.ok) return
      const hosted = listed.value.find((p) => p.sessionId === 'sess-claude-ho')!
      expect(hosted.meta.pendingApprovals).toHaveProperty('claude-perm-77')

      const reattached = await adapter.attachStructured!({
        hostedProcess: hosted,
        processHost,
        workspaceId: 'ws-ho',
        cwd: wsDir
      })
      expect(reattached.ok).toBe(true)
      if (!reattached.ok) return
      activeSessions.push(reattached.value)

      const eventsB: AgentEvent[] = []
      reattached.value.onEvent((ev) => eventsB.push(ev))

      expect((await reattached.value.resolveApproval!('claude-perm-77', 'allow')).ok).toBe(true)
      await vi.waitFor(() => {
        expect(eventsB.some((e) => e.type === 'turn.finished')).toBe(true)
      })
      expect(
        eventsB
          .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
          .map((e) => e.delta)
          .join('')
      ).toContain('Tool decision=allow')

      // 2. AskUserQuestion in bypass mode MUST enter waiting_input (never auto-skipped!)
      const bypassSpawn = await adapter.spawnStructured({
        sessionId: 'sess-claude-ask',
        workspaceId: 'ws-ho',
        cwd: wsDir,
        commandOverride: mockClaude,
        safetyMode: 'bypass'
      })
      expect(bypassSpawn.ok).toBe(true)
      if (!bypassSpawn.ok) return
      activeSessions.push(bypassSpawn.value)

      const askEvents: AgentEvent[] = []
      bypassSpawn.value.onEvent((ev) => askEvents.push(ev))

      expect((await bypassSpawn.value.sendTurn('ask-question')).ok).toBe(true)
      await vi.waitFor(() => {
        expect(
          askEvents.some((e) => e.type === 'session.status' && e.status === 'waiting_input')
        ).toBe(true)
      })
      expect(askEvents.some(e => e.type === 'message.delta' && e.card?.delivery === 'sync')).toBe(true)
      expect(askEvents.some((e) => e.type === 'turn.finished')).toBe(false)

      // Reply "2" -> selects "PostgreSQL" via updatedInput.answers
      expect((await bypassSpawn.value.sendTurn('2')).ok).toBe(true)
      await vi.waitFor(() => {
        expect(askEvents.filter((e) => e.type === 'turn.finished')).toHaveLength(2)
      })
      const askOutput = askEvents
        .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
        .map((e) => e.delta)
        .join('')
      expect(askOutput).toContain('Picked DB=PostgreSQL')
    } finally {
      await processHost.dispose()
    }
  })

  it.each(['warm', 'cold'])('routes <1.0.0 to legacy and falls back exactly once on %s --effort rejection', async (start) => {
    const dir = await makeTempDir('hb-claude-legacy-')
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const argvLog = path.join(dir, 'argv.jsonl')
    const mockClaude = await createMockClaudeBinary(dir)
    const adapter = createClaudeAdapter()

    // 1. Version <1.0.0 routes directly to legacy-stream (omits --effort)
    const legacyRes = await adapter.spawnStructured({
      sessionId: 'sess-claude-02',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockClaude,
      effort: 'high',
      env: {
        MOCK_CLAUDE_VERSION: '0.2.45 (Claude Code)',
        MOCK_ARGV_LOG: argvLog
      }
    })
    expect(legacyRes.ok).toBe(true)
    if (!legacyRes.ok) return
    activeSessions.push(legacyRes.value)
    // spawnStructured can resolve before the child has appended its arguments.
    const waitForArgs = (log: string, count: number) => vi.waitFor(async () => {
      const rows = (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[])
        .filter((args) => !args.includes('--version'))
      expect(rows).toHaveLength(count)
      return rows
    }, { timeout: 3000 })
    const argRows1 = await waitForArgs(argvLog, 1)
    expect(argRows1[0]).not.toContain('--effort')

    // 2. Unknown `--effort` startup stderr automatically retries via legacy-stream without `--effort`
    clearCliVersionCache()
    const fallbackLog = path.join(dir, 'fallback-argv.jsonl')
    const stdinLog = path.join(dir, 'fallback-stdin.jsonl')
    const fallbackRes = await adapter.spawnStructured({
      sessionId: 'sess-claude-fb',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockClaude,
      effort: 'high',
      env: {
        MOCK_CLAUDE_VERSION: '1.0.2 (Claude Code)',
        MOCK_REJECT_EFFORT: '1',
        MOCK_COLD_START: start === 'cold' ? 'yes' : '',
        MOCK_STDIN_LOG: stdinLog,
        MOCK_ARGV_LOG: fallbackLog
      }
    })
    expect(fallbackRes.ok).toBe(true)
    if (!fallbackRes.ok) return
    activeSessions.push(fallbackRes.value)
    const argRows2 = await waitForArgs(fallbackLog, 2)
    expect(argRows2[0]).toContain('--effort')
    expect(argRows2[1]).not.toContain('--effort')
    const events: AgentEvent[] = []
    fallbackRes.value.onEvent(event => events.push(event))
    expect((await fallbackRes.value.sendTurn('only once')).ok).toBe(true)
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: 'turn.finished', outcome: 'completed'
    })))
    const input = (await readFile(stdinLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(input.filter(frame => frame.type === 'user')).toHaveLength(1)
    expect(JSON.stringify(input)).toContain('only once')
  })
})
