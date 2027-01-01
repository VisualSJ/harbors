import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, IStructuredAgentSession } from '@harbor/contracts'
import { createCodexAdapter } from '../../../../agent-adapters/codex-adapter/index.js'
import { clearCliVersionCache } from '../../../../agent-adapters/event-normalizer/index.js'
import { connectProcessHost, createInlineProcessHost, startProcessHostServer } from '../../../../server/process-host/index.js'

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

const THREAD_UUID = '019c1111-2222-7333-8444-555555555555'

const MOCK_APP_SERVER_SCRIPT = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });

const versionBanner = process.env.MOCK_CODEX_VERSION || 'codex-cli 0.180.0-alpha.5.1';
if (process.argv[2] === '--version') {
  process.stdout.write(versionBanner + '\n');
  process.exit(0);
}

if (process.env.MOCK_ARGV_LOG) {
  fs.appendFileSync(process.env.MOCK_ARGV_LOG, JSON.stringify(process.argv.slice(2)) + '\n', 'utf8');
}

if (process.argv[2] === 'app-server' && process.env.MOCK_REJECT_APP_SERVER === '1') {
  process.stderr.write("error: unrecognized subcommand 'app-server'\n");
  process.exit(2);
}

// Legacy exec mode handler when routed or fallen back to legacy-exec
if (process.argv[2] === 'exec') {
  const sendLegacy = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  sendLegacy({ type: 'thread.started', thread_id: 'legacy-thread-99' });
  sendLegacy({ type: 'turn.started' });
  sendLegacy({ type: 'item.completed', item: { id: 'm-leg', type: 'agent_message', text: 'legacy-exec-reply' } });
  sendLegacy({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 6 } });
  process.exit(0);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const logRpc = (obj) => {
  if (process.env.MOCK_RPC_LOG) {
    fs.appendFileSync(process.env.MOCK_RPC_LOG, JSON.stringify(obj) + '\n', 'utf8');
  }
};

let turnSeq = 0;
let waitingCmdApprovalTurn = null;
let waitingPermApprovalTurn = null;
let waitingQuestionTurn = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  logRpc(msg);

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex/0.180.0' } });
    return;
  }
  if (msg.method === 'initialized') {
    return;
  }
  if (msg.method === 'experimentalFeature/list') {
    send({ id: msg.id, result: { data: [{ name: 'network_proxy', enabled: true }] } });
    return;
  }
  if (msg.method === 'config/read') {
    const domains = { localhost: 'allow', '127.0.0.1': 'allow' };
    if (process.env.EXTRA_DOMAIN) domains['*'] = 'allow';
    send({ id: msg.id, result: { config: { features: { network_proxy: {
      enabled: true, allow_local_binding: false, domains
    } } } } });
    return;
  }
  if (msg.method === 'model/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [
          {
            model: 'gpt-5.2-codex',
            serviceTiers: [{ id: 'fast', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }],
            supportedReasoningEfforts: [
              { reasoningEffort: 'low' },
              { reasoningEffort: 'medium' },
              { reasoningEffort: 'high' },
              { reasoningEffort: 'xhigh' }
            ]
          },
          {
            model: 'gpt-5-mini',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }]
          }
        ]
      }
    });
    return;
  }
  if (msg.method === 'thread/start') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { thread: { id: ${JSON.stringify(THREAD_UUID)} } }
    });
    return;
  }
  if (msg.method === 'thread/resume') {
    if (process.env.MOCK_LARGE_RESUME) {
      process.stdout.write('{"jsonrpc":"2.0","id":' + msg.id + ',"result":{"thread":{"turns":[{"text":"');
      const block = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 145; i++) process.stdout.write(block);
      process.stdout.write('"}],"id":' + JSON.stringify(msg.params.threadId) + '}}}\n');
      return;
    }
    if (process.env.MOCK_RESUME_NOT_FOUND === '1') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32004, message: 'No rollout found for threadId' }
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { thread: { id: msg.params.threadId } }
    });
    return;
  }
  if (msg.method === 'turn/steer') {
    if (msg.params.expectedTurnId !== 'cturn-1' || msg.params.input[0].text !== '整页重连，回到首页') {
      send({ id: msg.id, error: { message: 'Wrong turn or answer' } });
    } else send({ id: msg.id, result: { turnId: msg.params.expectedTurnId } });
    return;
  }
  if (msg.method === 'turn/interrupt') {
    if (process.env.MOCK_REJECT_INTERRUPT === '1') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Interrupt refused' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: msg.params.turnId, status: 'interrupted' } }
    });
    return;
  }
  if (msg.method === 'turn/start') {
    process.stderr.write('{"timestamp":"2026-12-26","path":"plugin/marketplace.json"}\n');
    turnSeq += 1;
    const cTurnId = 'cturn-' + turnSeq;
    const promptText = msg.params.input?.[0]?.text || '';
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { turn: { id: cTurnId, status: 'inProgress' } }
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: msg.params.threadId, turn: { id: cTurnId, status: 'inProgress' } }
    });

    if (promptText === 'async-question') {
      send({ method: 'item/agentMessage/delta', params: { turnId: cTurnId, itemId: 'ask', delta: '重连' } });
      send({ method: 'item/completed', params: { turnId: cTurnId, item: {
        type: 'agentMessage', id: 'ask', delivery: 'async', text: '重连',
        questions: [
          { title: '你点「重连」时，屏幕上还看得到原来的工作台吗？', options: ['看得到','看不到','不确定'] },
          { title: '重连后具体跳到了哪里？', options: ['其他会话','滚动位置变了','首页','不确定'] }
        ]
      } } });
      return;
    }
    if (promptText === 'stream-and-tools') {
      send({
        jsonrpc: '2.0',
        method: 'item/reasoning/summaryTextDelta',
        params: { turnId: cTurnId, itemId: 'r-1', delta: 'Thinking step...' }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { turnId: cTurnId, item: { id: 'r-1', type: 'reasoning', summary: ['Thinking step...'] } }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          turnId: cTurnId,
          startedAtMs: 1000,
          item: { id: 'cmd-1', type: 'commandExecution', command: 'pnpm test', cwd: msg.params.cwd }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          turnId: cTurnId,
          completedAtMs: 1045,
          item: { id: 'cmd-1', type: 'commandExecution', command: 'pnpm test', exitCode: 0, aggregatedOutput: 'PASS' }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { turnId: cTurnId, itemId: 'msg-1', delta: 'Hello from ' }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { turnId: cTurnId, itemId: 'msg-1', delta: 'app-server!' }
      });
      // item/completed with same itemId MUST NOT duplicate streamed text
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { turnId: cTurnId, item: { id: 'msg-1', type: 'agentMessage', text: 'Hello from app-server!' } }
      });
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: msg.params.threadId,
          turnId: cTurnId,
          tokenUsage: {
            last: { inputTokens: 210, outputTokens: 55, cachedInputTokens: 90 }
          }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'account/rateLimits/updated',
        params: {
          rateLimits: {
            planType: 'pro',
            primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1900000000 }
          }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { turn: { id: cTurnId, status: 'completed' } }
      });
      return;
    }

    if (promptText === 'need-approval') {
      waitingCmdApprovalTurn = cTurnId;
      send({
        jsonrpc: '2.0',
        id: 501,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: msg.params.threadId,
          turnId: cTurnId,
          itemId: 'perm-cmd-1',
          command: 'git status',
          reason: 'Inspect git working tree'
        }
      });
      return;
    }

    if (promptText === 'need-extra-perms') {
      waitingPermApprovalTurn = cTurnId;
      send({
        jsonrpc: '2.0',
        id: 502,
        method: 'item/permissions/requestApproval',
        params: {
          threadId: msg.params.threadId,
          turnId: cTurnId,
          itemId: 'perm-fs-1',
          reason: 'Write outside sandbox',
          permissions: { fileSystem: { write: ['/tmp/demo'] } }
        }
      });
      return;
    }

    if (promptText === 'ask-user-question') {
      waitingQuestionTurn = cTurnId;
      send({
        jsonrpc: '2.0',
        id: 601,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: msg.params.threadId,
          turnId: cTurnId,
          itemId: 'ask-item-1',
          questions: [
            {
              id: 'deploy_env',
              header: 'Environment',
              question: 'Which environment should we deploy to?',
              options: [
                { label: 'Staging', description: 'Pre-production staging cluster' },
                { label: 'Production', description: 'Live production cluster' }
              ]
            }
          ]
        }
      });
      return;
    }

    if (promptText === 'hang-for-interrupt') {
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { turnId: cTurnId, itemId: 'echo-' + turnSeq, delta: 'Echo: ' + promptText }
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: cTurnId, status: 'completed' } }
    });
    return;
  }

  // Client responses to server-initiated requests
  if (msg.id === 501 && msg.result) {
    const decision = msg.result.decision;
    const cTurnId = waitingCmdApprovalTurn;
    waitingCmdApprovalTurn = null;
    send({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { turnId: cTurnId, itemId: 'after-501', delta: 'Approval decision=' + decision }
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: cTurnId, status: 'completed' } }
    });
    return;
  }

  if (msg.id === 502 && msg.result) {
    const cTurnId = waitingPermApprovalTurn;
    waitingPermApprovalTurn = null;
    send({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        turnId: cTurnId,
        itemId: 'after-502',
        delta: 'Granted=' + JSON.stringify(msg.result.permissions)
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: cTurnId, status: 'completed' } }
    });
    return;
  }

  if (msg.id === 601 && msg.result) {
    const cTurnId = waitingQuestionTurn;
    waitingQuestionTurn = null;
    const picked = msg.result.answers?.deploy_env?.answers?.join(',') || '';
    send({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { turnId: cTurnId, itemId: 'after-601', delta: 'Deploying to ' + picked }
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: cTurnId, status: 'completed' } }
    });
  }
});
`

async function createMockCodexBinary(dir: string): Promise<string> {
  const binPath = path.join(dir, 'mock-codex')
  await writeFile(binPath, `#!${process.execPath}\n${MOCK_APP_SERVER_SCRIPT}`, { mode: 0o700 })
  await chmod(binPath, 0o700)
  return binPath
}

describe('Module 2: codex-adapter generational drivers (app-server + legacy-exec)', () => {
  it('runs persistent app-server JSON-RPC with dynamic model/list, streaming deltas/tools/usage/quota, live setConfigOption (zero -c flags), and turn/interrupt', async () => {
    const dir = await makeTempDir('hb-codex-appsrv-')
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const argvLog = path.join(dir, 'argv.jsonl')
    const rpcLog = path.join(dir, 'rpc.jsonl')
    const mockCodex = await createMockCodexBinary(dir)

    const adapter = createCodexAdapter()
    const spawned = await adapter.spawnStructured({
      sessionId: 'sess-codex-app-1',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockCodex,
      safetyMode: 'default',
      env: {
        MOCK_ARGV_LOG: argvLog,
        MOCK_RPC_LOG: rpcLog
      }
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    const session = spawned.value
    activeSessions.push(session)

    const events: AgentEvent[] = []
    session.onEvent((ev) => events.push(ev))

    // Verify zero deprecated `-c` flags on app-server process launch
    const argvLines = (await readFile(argvLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[])
    expect(argvLines).toContainEqual(['app-server', '--listen', 'stdio://'])
    expect(argvLines.flat()).not.toContain('-c')

    // Dynamic model/list populated config.updated options + thread bound
    expect(events.find((e) => e.type === 'agent.session_bound')).toMatchObject({
      externalSessionId: THREAD_UUID,
      resumable: true
    })
    const initialCfg = events.find((e) => e.type === 'config.updated')
    expect(initialCfg?.type === 'config.updated' && initialCfg.options.map((o) => o.id)).toEqual([
      'model',
      'thought_level',
      'speed',
      'mode'
    ])

    // Turn 1: streaming thoughts, tool execution, deduplicated assistant text, token usage, passive quota
    expect((await session.sendTurn('stream-and-tools')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn.finished')).toBe(true)
    })

    const assistantText = events
      .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta' && e.role === 'assistant')
      .map((e) => e.delta)
      .join('')
    expect(assistantText).toBe('Hello from app-server!')
    expect(events.some((e) => e.type === 'message.delta' && e.delta.includes('marketplace.json'))).toBe(false)

    const thinkingText = events
      .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta' && e.role === 'thinking')
      .map((e) => e.delta)
      .join('')
    expect(thinkingText).toBe('Thinking step...')

    expect(events.find((e) => e.type === 'tool.started')).toMatchObject({
      toolCallId: 'cmd-1',
      toolName: 'shell'
    })
    expect(events.find((e) => e.type === 'tool.finished')).toMatchObject({
      toolCallId: 'cmd-1',
      ok: true
    })
    expect(events.find((e) => e.type === 'turn.finished')).toMatchObject({
      outcome: 'completed',
      usage: { inputTokens: 210, outputTokens: 55, cacheReadTokens: 90 }
    })
    expect(events.find((e) => e.type === 'quota.updated')).toMatchObject({
      type: 'quota.updated',
      snapshot: { agentKind: 'codex', planLabel: 'Pro', source: 'passive' }
    })

    // Live setConfigOption updates model, thought_level, and mode for Turn 2 on the SAME process
    expect((await session.setConfigOption!('model', 'gpt-5.2-codex')).ok).toBe(true)
    expect((await session.setConfigOption!('thought_level', 'xhigh')).ok).toBe(true)
    expect((await session.setConfigOption!('mode', 'accept-edits')).ok).toBe(true)

    expect((await session.setConfigOption!('speed', 'invalid')).ok).toBe(false)
    expect((await session.setConfigOption!('speed', 'ultrafast')).ok).toBe(true)
    expect((await session.sendTurn('second-turn')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn.finished')).toHaveLength(2)
    })

    const sentRpc = (await readFile(rpcLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    const secondTurnRpc = sentRpc.filter((m) => m.method === 'turn/start')[1]!
    expect(secondTurnRpc.params).toMatchObject({
      threadId: THREAD_UUID,
      model: 'gpt-5.2-codex',
      effort: 'xhigh',
      serviceTierForTurn: 'ultrafast',
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'workspaceWrite' }
    })

    // Turn 3: precise turn/interrupt
    expect((await session.sendTurn('hang-for-interrupt')).ok).toBe(true)
    expect((await session.sendTurn('', { interrupt: true })).ok).toBe(true)
    await vi.waitFor(() => {
      const finishes = events.filter(
        (e): e is Extract<AgentEvent, { type: 'turn.finished' }> => e.type === 'turn.finished'
      )
      expect(finishes).toHaveLength(3)
      expect(finishes[2]?.outcome).toBe('interrupted')
    })
  })

  it('propagates interrupt rejection without starting a replacement turn', async () => {
    const dir = await makeTempDir('hb-codex-interrupt-')
    const rpcLog = path.join(dir, 'rpc.jsonl')
    const result = await createCodexAdapter().spawnStructured({
      sessionId: 'reject-interrupt', workspaceId: 'ws', cwd: dir,
      commandOverride: await createMockCodexBinary(dir),
      env: { MOCK_RPC_LOG: rpcLog, MOCK_REJECT_INTERRUPT: '1' }
    })
    if (!result.ok) throw Error(result.error.message)
    const session = result.value
    activeSessions.push(session)
    expect((await session.sendTurn('hang-for-interrupt')).ok).toBe(true)
    for (const prompt of ['', 'replacement']) {
      expect(await session.sendTurn(prompt, { interrupt: true })).toMatchObject({
        ok: false, error: { message: 'Interrupt refused' }
      })
    }
    expect((await readFile(rpcLog, 'utf8')).match(/"turn\/start"/g)).toHaveLength(1)
  })

  it('persists pendingApprovals across processHost detach/attachStructured and drains approvals when switched to bypass', async () => {
    const dir = await makeTempDir('hb-codex-handover-')
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const mockCodex = await createMockCodexBinary(dir)
    const processHost = createInlineProcessHost()

    try {
      const adapter = createCodexAdapter()
      const spawned = await adapter.spawnStructured({
        sessionId: 'sess-codex-ho',
        workspaceId: 'ws-ho',
        cwd: wsDir,
        commandOverride: mockCodex,
        processHost
      })
      expect(spawned.ok).toBe(true)
      if (!spawned.ok) return

      const eventsA: AgentEvent[] = []
      spawned.value.onEvent((ev) => eventsA.push(ev))

      expect((await spawned.value.sendTurn('need-approval')).ok).toBe(true)
      await vi.waitFor(() => {
        expect(eventsA.some((e) => e.type === 'approval.requested')).toBe(true)
      })
      const approvalEv = eventsA.find(
        (e): e is Extract<AgentEvent, { type: 'approval.requested' }> =>
          e.type === 'approval.requested'
      )!
      expect(approvalEv.requestId).toBe('perm-cmd-1')

      // Detach session A (simulating daemon hot-reload / plugin hot-update)
      await spawned.value.detach!()

      const listed = await processHost.list()
      expect(listed.ok).toBe(true)
      if (!listed.ok) return
      const hosted = listed.value.find((p) => p.sessionId === 'sess-codex-ho')!
      expect(hosted.meta.pendingApprovals).toHaveProperty('perm-cmd-1')

      // Reattach session B and resolve the in-flight approval
      const attached = await adapter.attachStructured!({
        hostedProcess: hosted,
        processHost,
        workspaceId: 'ws-ho',
        cwd: wsDir
      })
      expect(attached.ok).toBe(true)
      if (!attached.ok) return
      activeSessions.push(attached.value)

      const eventsB: AgentEvent[] = []
      attached.value.onEvent((ev) => eventsB.push(ev))

      const resolved = await attached.value.resolveApproval!('perm-cmd-1', 'allow')
      expect(resolved.ok).toBe(true)
      await vi.waitFor(() => {
        expect(eventsB.some((e) => e.type === 'turn.finished')).toBe(true)
      })
      const textB = eventsB
        .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
        .map((e) => e.delta)
        .join('')
      expect(textB).toContain('Approval decision=accept')

      // Trigger permissions approval and switch mode -> bypass to auto-drain pending approval
      expect((await attached.value.sendTurn('need-extra-perms')).ok).toBe(true)
      await vi.waitFor(() => {
        expect(
          eventsB.some(
            (e) => e.type === 'approval.requested' && e.requestId === 'perm-fs-1'
          )
        ).toBe(true)
      })
      expect((await attached.value.setConfigOption!('mode', 'bypass')).ok).toBe(true)
      await vi.waitFor(() => {
        expect(eventsB.filter((e) => e.type === 'turn.finished')).toHaveLength(2)
      })
      const drainedText = eventsB
        .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
        .map((e) => e.delta)
        .join('')
      expect(drainedText).toContain('Granted={"fileSystem":{"write":["/tmp/demo"]}}')
    } finally {
      await processHost.dispose()
    }
  })

  it('steers a live async card once without interrupting or duplicating streamed text', async () => {
    const dir = await makeTempDir('hb-async-question-')
    const spawned = await createCodexAdapter().spawnStructured({
      sessionId: 'sess-async', workspaceId: 'ws-q', cwd: dir,
      commandOverride: await createMockCodexBinary(dir)
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    const session = spawned.value
    activeSessions.push(session)
    const events: AgentEvent[] = []
    session.onEvent(e => events.push(e))
    expect((await session.sendTurn('async-question')).ok).toBe(true)
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: 'message.delta', delta: '', card: expect.objectContaining({
        requestId: 'ask', delivery: 'async', questions: [
          expect.objectContaining({ options: expect.arrayContaining([{ label: '看不到' }]) }),
          expect.objectContaining({ question: '重连后具体跳到了哪里？' })
        ]
      })
    })))
    const reply = { turnId: 'codex-turn-1', delivery: 'async' as const, requestId: 'ask',
      answers: [['看不到'], ['首页']] }
    expect((await session.sendTurn('整页重连，回到首页', { questionReply: reply })).ok).toBe(true)
    expect((await session.sendTurn('整页重连，回到首页', { questionReply: reply })).ok).toBe(false)
    expect(events.some(e => e.type === 'message.delta' && e.answered)).toBe(true)
    expect(events.some(e => e.type === 'turn.finished' ||
      (e.type === 'session.status' && e.status === 'waiting_input'))).toBe(false)
  })

  it('handles native item/tool/requestUserInput via waiting_input status and chat reply round-trip', async () => {
    const dir = await makeTempDir('hb-codex-question-')
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const mockCodex = await createMockCodexBinary(dir)

    const adapter = createCodexAdapter()
    const spawned = await adapter.spawnStructured({
      sessionId: 'sess-codex-q',
      workspaceId: 'ws-q',
      cwd: wsDir,
      commandOverride: mockCodex
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    activeSessions.push(spawned.value)

    const events: AgentEvent[] = []
    spawned.value.onEvent((ev) => events.push(ev))

    expect((await spawned.value.sendTurn('ask-user-question')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'session.status' && e.status === 'waiting_input')
      ).toBe(true)
    })

    // Turn must NOT have prematurely emitted turn.finished while waiting for user answer
    expect(events.some(e => e.type === 'message.delta' && e.card?.delivery === 'sync')).toBe(true)
    expect(events.some((e) => e.type === 'turn.finished')).toBe(false)
    const questionRendered = events
      .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
      .map((e) => e.delta)
      .join('')
    expect(questionRendered).toContain('Which environment should we deploy to?')
    expect(questionRendered).toContain('1. **Staging**')
    expect(questionRendered).toContain('2. **Production**')

    // User replies "2" in chat input -> maps to "Production" and completes the turn
    expect(
      (await spawned.value.sendTurn('2', { clientMessageId: 'cmsg-answer-1' })).ok
    ).toBe(true)
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn.finished')).toHaveLength(2)
    })

    const finalText = events
      .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
      .map((e) => e.delta)
      .join('')
    expect(finalText).toContain('Deploying to Production')
  })

  it('resumes a 145 MiB single-line thread through the external process host', async () => {
    const dir = await makeTempDir('hb-resume-')
    const options = { socketPath: path.join(dir, 'host.sock'), token: 'test-resume-secret-token' }
    const server = await startProcessHostServer(options)
    if (!server.ok) throw Error(server.error.message)
    try {
      const client = await connectProcessHost(options)
      if (!client.ok) throw Error(client.error.message)
      try {
        const result = await createCodexAdapter().spawnStructured({
          sessionId: 'sess-large', workspaceId: 'ws', cwd: dir,
          commandOverride: await createMockCodexBinary(dir),
          resumeExternalSessionId: THREAD_UUID, processHost: client.value,
          env: { MOCK_LARGE_RESUME: '1' }
        })
        if (!result.ok) throw Error(result.error.message)
        expect((await result.value.sendTurn('hello')).ok).toBe(true)
        await result.value.stop()
        expect((await client.value.list()).ok).toBe(true)
      } finally {
        await client.value.dispose()
      }
    } finally {
      await server.value.close(true)
    }
  }, 30000)

  it('keeps the resume error when process exit cannot be confirmed', async () => {
    const dir = await makeTempDir('hb-cleanup-')
    const host = createInlineProcessHost()
    const spawn = host.spawn.bind(host)
    vi.spyOn(host, 'spawn').mockImplementation(async options => {
      const result = await spawn(options)
      if (result.ok) vi.spyOn(result.value, 'onExit').mockReturnValue(() => {})
      return result
    })
    vi.spyOn(host, 'list').mockResolvedValue({ ok: true, value: [] })
    try {
      const result = await createCodexAdapter().spawnStructured({
        sessionId: 'sess-cleanup', workspaceId: 'ws', cwd: dir, processHost: host,
        commandOverride: await createMockCodexBinary(dir),
        resumeExternalSessionId: THREAD_UUID, env: { MOCK_RESUME_NOT_FOUND: '1' }
      })
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'NOT_FOUND', message: expect.stringContaining('No rollout found'),
          details: { cleanupError: expect.stringContaining('exit unconfirmed') }
        }
      })
    } finally {
      await host.dispose()
    }
  }, 10000)

  it('maps missing thread/resume to NOT_FOUND and automatically routes <0.110.0 or unsupported app-server subcommand to legacy-exec', async () => {
    const dir = await makeTempDir('hb-codex-fallback-')
    const wsDir = path.join(dir, 'ws')
    await mkdir(wsDir, { recursive: true })
    const mockCodex = await createMockCodexBinary(dir)
    const adapter = createCodexAdapter()

    // 1. Missing thread on thread/resume returns NOT_FOUND
    const missingResume = await adapter.spawnStructured({
      sessionId: 'sess-codex-404',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockCodex,
      resumeExternalSessionId: THREAD_UUID,
      env: { MOCK_RESUME_NOT_FOUND: '1' }
    })
    expect(missingResume.ok).toBe(false)
    if (!missingResume.ok) {
      expect(missingResume.error.code).toBe('NOT_FOUND')
    }

    // 2. CLI version <0.110.0 routes directly to legacy-exec without attempting app-server
    clearCliVersionCache()
    const legacyArgvLog = path.join(dir, 'legacy-argv.jsonl')
    const legacySpawn = await adapter.spawnStructured({
      sessionId: 'sess-codex-old',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockCodex,
      env: {
        MOCK_CODEX_VERSION: 'codex-cli 0.104.2',
        MOCK_ARGV_LOG: legacyArgvLog
      }
    })
    expect(legacySpawn.ok).toBe(true)
    if (!legacySpawn.ok) return
    activeSessions.push(legacySpawn.value)
    const legacyEvents: AgentEvent[] = []
    legacySpawn.value.onEvent((ev) => legacyEvents.push(ev))
    expect((await legacySpawn.value.sendTurn('hi legacy')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(legacyEvents.some((e) => e.type === 'turn.finished')).toBe(true)
    })
    const loggedLegacyCalls = (await readFile(legacyArgvLog, 'utf8')).trim().split('\n')
    expect(loggedLegacyCalls.some((l) => l.includes('app-server'))).toBe(false)
    expect(loggedLegacyCalls.some((l) => l.includes('"exec"'))).toBe(true)

    // 3. Modern version banner whose binary rejects `app-server` subcommand gracefully degrades to legacy-exec
    clearCliVersionCache()
    const fallbackSpawn = await adapter.spawnStructured({
      sessionId: 'sess-codex-degrade',
      workspaceId: 'ws-1',
      cwd: wsDir,
      commandOverride: mockCodex,
      env: {
        MOCK_CODEX_VERSION: 'codex-cli 0.180.0',
        MOCK_REJECT_APP_SERVER: '1'
      }
    })
    expect(fallbackSpawn.ok).toBe(true)
    if (!fallbackSpawn.ok) return
    activeSessions.push(fallbackSpawn.value)
    const fbEvents: AgentEvent[] = []
    fallbackSpawn.value.onEvent((ev) => fbEvents.push(ev))
    expect((await fallbackSpawn.value.sendTurn('hi fallback')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(
        fbEvents.some(
          (e) =>
            e.type === 'message.delta' &&
            e.role === 'assistant' &&
            e.delta.includes('legacy-exec-reply')
        )
      ).toBe(true)
    })
  })
})

it.each(['restricted', 'localhost', 'enabled'] as const)('applies %s to workspace turns without changing approvals', async codexNetwork => {
  const dir = await makeTempDir('hb-codex-network-')
  const log = path.join(dir, 'rpc.jsonl')
  const argv = path.join(dir, 'argv.jsonl')
  const spawned = await createCodexAdapter().spawnStructured({
    sessionId: 'network', workspaceId: 'ws', cwd: dir, commandOverride: await createMockCodexBinary(dir),
    safetyMode: 'auto', codexNetwork, env: { MOCK_RPC_LOG: log, MOCK_ARGV_LOG: argv }
  })
  if (!spawned.ok) throw new Error(spawned.error.message)
  activeSessions.push(spawned.value)
  expect((await spawned.value.sendTurn('test')).ok).toBe(true)
  await vi.waitFor(async () => {
    const rpc = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(rpc.find(m => m.method === 'turn/start')?.params).toMatchObject({
      sandboxPolicy: { type: 'workspaceWrite', networkAccess: codexNetwork !== 'restricted' },
      approvalPolicy: 'never'
    })
  })
  const flags = await readFile(argv, 'utf8')
  expect(flags.includes('features.network_proxy.enabled=true')).toBe(codexNetwork === 'localhost')
  expect(flags).not.toContain('dangerously-bypass')
})

it('refuses local-only startup before thread creation if the proxy also allows external domains', async () => {
  const dir = await makeTempDir('hb-codex-local-')
  const log = path.join(dir, 'rpc.jsonl')
  const result = await createCodexAdapter().spawnStructured({
    sessionId: 'network', workspaceId: 'ws', cwd: dir, commandOverride: await createMockCodexBinary(dir),
    safetyMode: 'accept-edits', codexNetwork: 'localhost', env: { MOCK_RPC_LOG: log, EXTRA_DOMAIN: '1' }
  })
  expect(result.ok).toBe(false)
  expect(await readFile(log, 'utf8')).not.toContain('thread/start')
})
