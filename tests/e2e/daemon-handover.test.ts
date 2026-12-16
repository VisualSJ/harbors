import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RPC_METHOD,
  type AgentEvent,
  type AgentHistoryPage,
  type SessionRecord,
  type TerminalSnapshot
} from '../../contracts/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { createCodexAdapter } from '../../agent-adapters/codex-adapter/index.js'
import { createInlineProcessHost, readProcessHostPid } from '../../server/process-host/index.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'

const tempDirs: string[] = []
const activeDaemons: HarborDaemonHandle[] = []
const trackedPids = new Set<number>()

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()
    if (d) {
      await d.shutdown({ stopProcessHost: true }).catch(() => {})
    }
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already exited
    }
  }
  trackedPids.clear()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
})

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const MOCK_ACP_SCRIPT = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });

const pidFile = process.argv[2];
if (pidFile) {
  fs.writeFileSync(pidFile, String(process.pid), 'utf8');
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

let activePromptReqId = null;

rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-handover-1' } });
  } else if (msg.method === 'session/prompt') {
    activePromptReqId = msg.id;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: [{ type: 'text', text: 'Before restart ' }]
        }
      }
    });
    send({
      jsonrpc: '2.0',
      id: 77,
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: 'tc-handover-1', title: 'Run check', kind: 'execute' },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' }
        ]
      }
    });
  } else if (msg.id === 77 && msg.result) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: [{ type: 'text', text: 'Done after handover!' }]
        }
      }
    });
    send({
      jsonrpc: '2.0',
      id: activePromptReqId,
      result: { stopReason: 'end_turn' }
    });
    activePromptReqId = null;
  }
});
`

describe('Daemon handover via detached process-host', () => {
  it('keeps structured waiting_approval CLI & live PTY across daemon restart without interrupting the turn, then stops all cleanly', async () => {
    const harborHome = await createTempDir('hb-ho-home-')
    const workspaceDir = await createTempDir('hb-ho-ws-')
    const pidFile = join(harborHome, 'mock-agy.pid')
    const mockScript = join(workspaceDir, 'mock-agy.cjs')
    await writeFile(mockScript, MOCK_ACP_SCRIPT, 'utf8')

    // 1. Start Daemon A with detached process-host
    const daemonA = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      nodeLoopbackOnly: true,
      lanLoopbackOnly: true,
      processHost: 'external'
    })
    activeDaemons.push(daemonA)

    const clientARes = await connectRpcClient({
      socketPath: daemonA.metadata.socketPath,
      token: daemonA.token,
      autoStart: false
    })
    expect(clientARes.ok).toBe(true)
    if (!clientARes.ok) return
    const clientA = clientARes.value

    let sessionId = ''
    let ptySessionId = ''
    let approvalRequestId = ''
    let childPid = 0

    try {
      const wsRes = await clientA.call<{ workspaceId: string }>(RPC_METHOD.WORKSPACE_REGISTER, {
        repoPath: workspaceDir,
        name: 'handover-ws'
      })
      expect(wsRes.ok).toBe(true)
      if (!wsRes.ok) return
      const workspaceId = wsRes.value.workspaceId

      // Create structured session waiting on approval
      const createdAgentRes = await clientA.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
        workspaceId,
        kind: 'antigravity',
        commandOverride: process.execPath,
        argsOverride: [mockScript, pidFile],
        initialPrompt: 'Run handover test'
      })
      expect(createdAgentRes.ok ? null : createdAgentRes.error).toBeNull()
      expect(createdAgentRes.ok).toBe(true)
      if (!createdAgentRes.ok) return
      sessionId = createdAgentRes.value.sessionId

      await expect
        .poll(
          async () => {
            const s = await clientA.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId })
            return s.ok ? s.value.status : null
          },
          { timeout: 5000 }
        )
        .toBe('waiting_approval')

      const histRes = await clientA.call<AgentHistoryPage>(RPC_METHOD.AGENT_SUBSCRIBE, {
        sessionId,
        paged: true
      })
      expect(histRes.ok).toBe(true)
      if (!histRes.ok) return
      const pending = histRes.value.pendingApprovals?.[0]
      expect(pending?.event.type).toBe('approval.requested')
      if (pending?.event.type === 'approval.requested') {
        approvalRequestId = pending.event.requestId
      }
      expect(approvalRequestId).toBeTruthy()

      childPid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10)
      expect(childPid).toBeGreaterThan(0)
      trackedPids.add(childPid)
      expect(isPidAlive(childPid)).toBe(true)

      // Also create a live PTY session on Daemon A
      const ptyRes = await clientA.call<{ session: SessionRecord; snapshot: TerminalSnapshot }>(
        RPC_METHOD.TERMINAL_CREATE,
        {
          workspaceId,
          cols: 80,
          rows: 24,
          command: '/bin/sh'
        }
      )
      expect(ptyRes.ok).toBe(true)
      if (!ptyRes.ok) return
      ptySessionId = ptyRes.value.session.sessionId

      expect(clientA.sendPtyWrite(ptySessionId, 'echo PTY_BEFORE_HANDOVER_123\n').ok).toBe(true)
      await expect
        .poll(
          async () => {
            const att = await clientA.call<TerminalSnapshot>(RPC_METHOD.TERMINAL_ATTACH, {
              sessionId: ptySessionId
            })
            return att.ok ? att.value.snapshotAnsi : ''
          },
          { timeout: 5000 }
        )
        .toContain('PTY_BEFORE_HANDOVER_123')
    } finally {
      await clientA.close()
    }

    const phPidBefore = await readProcessHostPid(join(harborHome, 'run', 'process-host.pid'))
    expect(phPidBefore?.pid).toBeGreaterThan(0)
    if (phPidBefore?.pid) trackedPids.add(phPidBefore.pid)

    // 2. Normal shutdown of Daemon A (handover mode — keeps process-host & child CLIs alive!)
    await daemonA.shutdown()
    activeDaemons.pop()

    expect(isPidAlive(childPid)).toBe(true)
    expect(phPidBefore && isPidAlive(phPidBefore.pid)).toBe(true)

    // 3. Start Daemon B on same harborHome
    const daemonB = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      nodeLoopbackOnly: true,
      lanLoopbackOnly: true,
      processHost: 'external'
    })
    activeDaemons.push(daemonB)

    const clientBRes = await connectRpcClient({
      socketPath: daemonB.metadata.socketPath,
      token: daemonB.token,
      autoStart: false
    })
    expect(clientBRes.ok).toBe(true)
    if (!clientBRes.ok) return
    const clientB = clientBRes.value

    try {
      // Structured session should still be live & waiting_approval (NOT dormant/interrupted!)
      const sessionB = await clientB.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId })
      expect(sessionB.ok).toBe(true)
      if (!sessionB.ok) return
      expect(sessionB.value.status).toBe('waiting_approval')
      expect(sessionB.value.capabilities).toContain('approve')

      const daemonStatusB = await clientB.call<{
        processHost?: { mode: string; alive: boolean; hostedCount: number }
      }>(RPC_METHOD.DAEMON_STATUS)
      expect(daemonStatusB.ok).toBe(true)
      if (daemonStatusB.ok) {
        expect(daemonStatusB.value.processHost?.mode).toBe('external')
        expect(daemonStatusB.value.processHost?.alive).toBe(true)
        expect(daemonStatusB.value.processHost?.hostedCount).toBeGreaterThanOrEqual(2)
      }

      // Verify reattached runtime still exposes pending approval in AGENT_SUBSCRIBE snapshot
      const subB = await clientB.call<AgentHistoryPage>(RPC_METHOD.AGENT_SUBSCRIBE, {
        sessionId,
        paged: true
      })
      expect(subB.ok).toBe(true)
      if (subB.ok) {
        expect(subB.value.pendingApprovals).toHaveLength(1)
      }

      // Resolve the pre-restart approval on Daemon B!
      const approveRes = await clientB.call(RPC_METHOD.AGENT_APPROVE, {
        sessionId,
        requestId: approvalRequestId,
        decision: 'allow'
      })
      expect(approveRes.ok).toBe(true)

      await expect
        .poll(
          async () => {
            const s = await clientB.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId })
            return s.ok ? s.value.status : null
          },
          { timeout: 5000 }
        )
        .toBe('idle')

      // Verify post-approval output recorded into SQLite history & same PID stayed alive!
      const histAfter = await clientB.call<AgentHistoryPage>(RPC_METHOD.AGENT_HISTORY, {
        sessionId
      })
      expect(histAfter.ok).toBe(true)
      if (histAfter.ok) {
        const text = histAfter.value.events
          .filter((e) => e.event.type === 'message.delta')
          .map((e) => (e.event.type === 'message.delta' ? e.event.delta : ''))
          .join('')
        expect(text).toContain('Done after handover!')
        const statusReasons = histAfter.value.events
          .filter((e) => e.event.type === 'session.status')
          .map((e) => (e.event.type === 'session.status' ? e.event.reason ?? '' : ''))
        expect(statusReasons.join('|')).not.toContain('Daemon restarted')
      }
      expect(Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10)).toBe(childPid)

      // Verify live PTY survived handover and accepts new input
      const ptyAttB = await clientB.call<TerminalSnapshot>(RPC_METHOD.TERMINAL_ATTACH, {
        sessionId: ptySessionId
      })
      expect(ptyAttB.ok).toBe(true)
      if (ptyAttB.ok) {
        expect(ptyAttB.value.snapshotAnsi).toContain('PTY_BEFORE_HANDOVER_123')
      }
      expect(clientB.sendPtyWrite(ptySessionId, 'echo PTY_AFTER_HANDOVER_456\n').ok).toBe(true)
      await expect
        .poll(
          async () => {
            const att = await clientB.call<TerminalSnapshot>(RPC_METHOD.TERMINAL_ATTACH, {
              sessionId: ptySessionId
            })
            return att.ok ? att.value.snapshotAnsi : ''
          },
          { timeout: 5000 }
        )
        .toContain('PTY_AFTER_HANDOVER_456')
    } finally {
      await clientB.close()
    }

    // 4. stopProcessHost: true terminates sidecar and hosted children cleanly
    await daemonB.shutdown({ stopProcessHost: true })
    activeDaemons.pop()

    await expect.poll(() => isPidAlive(childPid), { timeout: 5000 }).toBe(false)
    if (phPidBefore) {
      await expect.poll(() => isPidAlive(phPidBefore.pid), { timeout: 5000 }).toBe(false)
    }
  })

  it('replays trailing output before recording exit when a hosted CLI finishes & exits during daemon downtime', async () => {
    const harborHome = await createTempDir('hb-exit-home-')
    const workspaceDir = await createTempDir('hb-exit-ws-')
    const pidFile = join(harborHome, 'mock-claude.pid')
    const triggerFile = join(harborHome, 'go-exit')
    const scriptPath = join(workspaceDir, 'mock-claude.cjs')

    await writeFile(
      scriptPath,
      String.raw`
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-ext-9' }) + '\n');
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(triggerFile)})) {
    clearInterval(timer);
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      message: { id: 'msg-final', content: [{ type: 'text', text: 'Final downtime reply' }] }
    }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'cl-ext-9' }) + '\n');
    setTimeout(() => process.exit(0), 20);
  }
}, 25);
      `,
      'utf8'
    )

    const daemonA = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      nodeLoopbackOnly: true,
      lanLoopbackOnly: true,
      processHost: 'external'
    })
    activeDaemons.push(daemonA)

    let sessionId = ''
    const clientARes = await connectRpcClient({
      socketPath: daemonA.metadata.socketPath,
      token: daemonA.token,
      autoStart: false
    })
    expect(clientARes.ok).toBe(true)
    if (!clientARes.ok) return
    try {
      const wsRes = await clientARes.value.call<{ workspaceId: string }>(
        RPC_METHOD.WORKSPACE_REGISTER,
        { repoPath: workspaceDir, name: 'exit-ws' }
      )
      expect(wsRes.ok).toBe(true)
      if (!wsRes.ok) return

      const created = await clientARes.value.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
        workspaceId: wsRes.value.workspaceId,
        kind: 'claude',
        commandOverride: process.execPath,
        argsOverride: [scriptPath],
        initialPrompt: 'hi'
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      sessionId = created.value.sessionId
    } finally {
      await clientARes.value.close()
    }

    // Dispatch confirms the write to stdin. The hosted CLI may still be starting.
    const childPid = await vi.waitFor(async () => {
      const pid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10)
      expect(pid).toBeGreaterThan(0)
      return pid
    }, { timeout: 5000 })
    trackedPids.add(childPid)

    // Handover shutdown Daemon A
    await daemonA.shutdown()
    activeDaemons.pop()
    expect(isPidAlive(childPid)).toBe(true)

    // Trigger CLI to emit final turn output and exit WHILE daemon is down!
    await writeFile(triggerFile, 'go', 'utf8')
    await expect.poll(() => isPidAlive(childPid), { timeout: 5000 }).toBe(false)

    // Start Daemon B: must replay trailing output BEFORE agent.exited / session status reconciliation!
    const daemonB = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      nodeLoopbackOnly: true,
      lanLoopbackOnly: true,
      processHost: 'external'
    })
    activeDaemons.push(daemonB)

    const clientBRes = await connectRpcClient({
      socketPath: daemonB.metadata.socketPath,
      token: daemonB.token,
      autoStart: false
    })
    expect(clientBRes.ok).toBe(true)
    if (!clientBRes.ok) return
    try {
      await expect
        .poll(
          async () => {
            const hist = await clientBRes.value.call<AgentHistoryPage>(RPC_METHOD.AGENT_HISTORY, {
              sessionId
            })
            if (!hist.ok) return false
            return hist.value.events.some(
              (e) =>
                e.event.type === 'agent.exited' ||
                (e.event.type === 'session.status' &&
                  (e.event.status === 'dormant' || e.event.status === 'exited'))
            )
          },
          { timeout: 5000 }
        )
        .toBe(true)

      const histAfter = await clientBRes.value.call<AgentHistoryPage>(RPC_METHOD.AGENT_HISTORY, {
        sessionId
      })
      expect(histAfter.ok).toBe(true)
      if (histAfter.ok) {
        const deltaIdx = histAfter.value.events.findIndex(
          (e) => e.event.type === 'message.delta' && e.event.delta.includes('Final downtime reply')
        )
        const finishIdx = histAfter.value.events.findIndex((e) => e.event.type === 'turn.finished')
        const exitIdx = histAfter.value.events.findIndex(
          (e) =>
            e.event.type === 'agent.exited' ||
            (e.event.type === 'session.status' && (e.event.status === 'dormant' || e.event.status === 'exited'))
        )
        expect(deltaIdx).toBeGreaterThan(-1)
        expect(finishIdx).toBeGreaterThan(deltaIdx)
        expect(exitIdx).toBeGreaterThan(finishIdx)
      }
    } finally {
      await clientBRes.value.close()
    }

    await daemonB.shutdown({ stopProcessHost: true })
    activeDaemons.pop()
  })
})

it('completes successive hosted Codex turns once each in the same session', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'hb-multi-'))
  tempDirs.push(cwd)
  const command = join(cwd, 'codex')
  await writeFile(command, '#!' + process.execPath + '\n' + `
    const prompt = require('fs').readFileSync(0, 'utf8')
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread' }))
    console.log(JSON.stringify({ type: 'turn.started' }))
    console.log(JSON.stringify({ type: 'item.completed', item: { id:'1', type:'agent_message', text: prompt } }))
    console.log(JSON.stringify({ type: 'turn.completed' }))
  `, { mode: 0o700 })
  const host = createInlineProcessHost()
  try {
    const result = await createCodexAdapter().spawnStructured({
      commandOverride: command, sessionId: 's', workspaceId: 'w', cwd, env: { CODEX_HOME: cwd }, processHost: host
    })
    if (!result.ok) throw Error(result.error.message)
    const events: AgentEvent[] = []
    result.value.onEvent(e => events.push(e))
    for (const n of [1, 2]) {
      expect((await result.value.sendTurn('turn ' + n)).ok).toBe(true)
      await vi.waitFor(() => expect(events.filter(e => e.type === 'turn.finished')).toHaveLength(n))
    }
    expect(events.filter(e => e.type === 'message.delta').map(e => e.delta)).toEqual(['turn 1', 'turn 2'])
    expect(events.filter(e => e.type === 'session.status' && e.status === 'idle')).toHaveLength(2)
    await result.value.stop()
  } finally {
    await host.dispose()
  }
})
