import { describe, expect, it, vi } from 'vitest'
import type { AgentEvent, ForegroundProcessSnapshot } from '@harbor/contracts'
import { createProcessDetector } from '../../../../agent-adapters/process-detector/index.js'
import {
  createAntigravityAcpState,
  createAntigravityAdapter,
  parseAntigravityAcpMessage
} from '../../../../agent-adapters/antigravity-adapter/index.js'

describe('antigravity-adapter', () => {
  it('exposes complete builtin manifest and returns UNAVAILABLE immediately on missing command override', async () => {
    const adapter = createAntigravityAdapter()
    expect(adapter.kind).toBe('antigravity')
    expect(adapter.supportsStructured).toBe(true)
    expect(adapter.manifest).toMatchObject({
      kind: 'antigravity',
      displayName: 'Antigravity (agy)',
      defaultCommand: 'agy',
      supportsStructured: true,
      supportsPty: true,
      source: 'builtin'
    })

    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-agy-missing',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: 'harbors-nonexistent-agy-bin-xyz'
    })

    expect(spawnRes.ok).toBe(false)
    if (!spawnRes.ok) {
      expect(spawnRes.error.code).toBe('UNAVAILABLE')
      expect(spawnRes.error.message).toContain('harbors-nonexistent-agy-bin-xyz')
      expect(spawnRes.error.message).toContain('not found on PATH')
    }
  })

  it('fails fast with UNAVAILABLE and stderr when child exits immediately with code 2', async () => {
    const adapter = createAntigravityAdapter()
    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-agy-crash',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', 'console.error("bad flag"); process.exit(2)']
    })

    expect(spawnRes.ok).toBe(false)
    if (!spawnRes.ok) {
      expect(spawnRes.error.code).toBe('UNAVAILABLE')
      expect(spawnRes.error.message).toContain('bad flag')
      expect(spawnRes.error.message).toContain('code 2')
    }
  })

  it('completes full ACP v1 round-trip (initialize, session/new, prompt, updates, permission, completion)', async () => {
    const adapter = createAntigravityAdapter()
    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'let activePromptId = null;',
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Mock Antigravity ACP", version: "1.5.25" } } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/new") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-conv-42" } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/prompt") {',
      '    if (msg.params?.sessionId !== "acp-conv-42") {',
      '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "wrong sessionId" } });',
      '      return;',
      '    }',
      '    activePromptId = msg.id;',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-conv-42", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning command..." } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-conv-42", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Run echo", kind: "execute", rawInput: { cmd: "echo ok" } } } });',
      '    send({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { sessionId: "acp-conv-42", toolCall: { toolCallId: "tc-1", title: "Approve echo", kind: "execute" }, options: [{ optionId: "opt_allow_once", name: "Allow once", kind: "allow_once" }, { optionId: "opt_reject", name: "Reject", kind: "reject_once" }] } });',
      '    return;',
      '  }',
      '  if (msg.id === 99 && msg.result) {',
      '    const outcome = msg.result.outcome;',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-conv-42", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "outcome=" + outcome.outcome + ":" + outcome.optionId } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-conv-42", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-conv-42", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world!" } } } });',
      '    send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });',
      '  }',
      '});'
    ].join('\n')

    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-agy-roundtrip',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })

    expect(spawnRes.ok).toBe(true)
    if (!spawnRes.ok) return

    const session = spawnRes.value
    const events: AgentEvent[] = []
    let resolveApprovalSeen: ((reqId: string) => void) | null = null
    let resolveTurnDone: (() => void) | null = null

    const approvalSeen = new Promise<string>((r) => {
      resolveApprovalSeen = r
    })
    const turnDone = new Promise<void>((r) => {
      resolveTurnDone = r
    })

    session.onEvent((ev) => {
      events.push(ev)
      if (ev.type === 'approval.requested') {
        resolveApprovalSeen?.(ev.requestId)
      }
      if (ev.type === 'turn.finished') {
        resolveTurnDone?.()
      }
    })

    const turnRes = await session.sendTurn('Run echo please')
    expect(turnRes.ok).toBe(true)

    const approvalReqId = await approvalSeen
    expect(approvalReqId).toBe('tc-1')

    const approveRes = await session.resolveApproval(approvalReqId, 'allow')
    expect(approveRes.ok).toBe(true)

    await turnDone
    const stopRes = await session.stop()
    expect(stopRes.ok).toBe(true)

    expect(events.some((e) => e.type === 'agent.detected' && e.agentKind === 'antigravity')).toBe(
      true
    )
    expect(
      events.some((e) => e.type === 'turn.started' && e.userPrompt === 'Run echo please')
    ).toBe(true)
    expect(
      events.some(
        (e) =>
          e.type === 'message.delta' &&
          e.role === 'thinking' &&
          e.delta === 'Planning command...'
      )
    ).toBe(true)
    expect(
      events.some(
        (e) => e.type === 'tool.started' && e.toolCallId === 'tc-1' && e.toolName === 'Run echo' && e.toolKind === 'execute'
      )
    ).toBe(true)
    expect(
      events.some((e) => e.type === 'approval.requested' && e.requestId === 'tc-1')
    ).toBe(true)
    expect(
      events.some(
        (e) => e.type === 'approval.resolved' && e.requestId === 'tc-1' && e.decision === 'allow'
      )
    ).toBe(true)
    expect(
      events.some(
        (e) =>
          e.type === 'tool.finished' &&
          e.toolCallId === 'tc-1' &&
          e.ok === true &&
          e.outputSummary.includes('outcome=selected:opt_allow_once')
      )
    ).toBe(true)

    // Contiguous assistant chunks without explicit messageId should share one messageId for smooth streaming
    const assistantDeltas = events.filter(
      (e): e is Extract<AgentEvent, { type: 'message.delta' }> =>
        e.type === 'message.delta' && e.role === 'assistant'
    )
    expect(assistantDeltas.map((d) => d.delta).join('')).toBe('Hello world!')
    expect(new Set(assistantDeltas.map((d) => d.messageId)).size).toBe(1)

    expect(
      events.some((e) => e.type === 'turn.finished' && e.outcome === 'completed')
    ).toBe(true)
    expect(events.some((e) => e.type === 'agent.exited' && e.confirmed)).toBe(true)
  })

  it('fails spawnStructured cleanly and terminates child when session/new returns JSON-RPC -32603', async () => {
    const adapter = createAntigravityAdapter()
    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Mock Antigravity", version: "1.5.25" } } });',
      '    return;',
      '  }',
      '  if (msg.method === "session/new") {',
      '    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Failed to start Antigravity conversation (pid=" + process.pid + ")" } });',
      '  }',
      '});'
    ].join('\n')

    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-agy-new-err',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })

    expect(spawnRes.ok).toBe(false)
    if (!spawnRes.ok) {
      expect(spawnRes.error.code).toBe('UNAVAILABLE')
      expect(spawnRes.error.message).toContain('Failed to start Antigravity conversation')
      expect(spawnRes.error.message).toContain('agy acp --login')

      const match = spawnRes.error.message.match(/pid=(\d+)/)
      expect(match).not.toBeNull()
      if (match !== null) {
        const childPid = Number(match[1])
        let alive = true
        try {
          process.kill(childPid, 0)
        } catch {
          alive = false
        }
        expect(alive).toBe(false)
      }
    }
  })

  it('sends session/cancel on empty-content interrupt without starting a phantom turn', async () => {
    const adapter = createAntigravityAdapter()
    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'let activePromptId = null;',
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
      '  } else if (msg.method === "session/new") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-int-1" } });',
      '  } else if (msg.method === "session/prompt") {',
      '    activePromptId = msg.id;',
      '  } else if (msg.method === "session/cancel" && msg.params?.sessionId === "acp-int-1" && activePromptId !== null) {',
      '    send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } });',
      '    activePromptId = null;',
      '  }',
      '});'
    ].join('\n')

    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-agy-interrupt',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })
    expect(spawnRes.ok).toBe(true)
    if (!spawnRes.ok) return

    const session = spawnRes.value
    const events: AgentEvent[] = []
    let resolveDone: (() => void) | null = null
    const done = new Promise<void>((r) => {
      resolveDone = r
    })
    session.onEvent((ev) => {
      events.push(ev)
      if (ev.type === 'turn.finished' && ev.outcome === 'interrupted') {
        resolveDone?.()
      }
    })

    const startRes = await session.sendTurn('Long task')
    expect(startRes.ok).toBe(true)
    const cancelRes = await session.sendTurn('   ', { interrupt: true })
    expect(cancelRes.ok).toBe(true)
    await done
    await session.stop()

    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1)
    expect(events.some((e) => e.type === 'turn.finished' && e.outcome === 'interrupted')).toBe(true)
  })

  it('parses legacy session/update shapes (thought, message, tool_start, tool_end)', () => {
    const state = createAntigravityAcpState('turn-legacy')
    expect(
      parseAntigravityAcpMessage(
        { method: 'session/update', params: { type: 'thought', text: 'Thinking...' } },
        state
      )
    ).toMatchObject([{ type: 'message.delta', role: 'thinking', delta: 'Thinking...' }])

    expect(
      parseAntigravityAcpMessage(
        { method: 'session/update', params: { type: 'message', text: 'Answer' } },
        state
      )
    ).toMatchObject([{ type: 'message.delta', role: 'assistant', delta: 'Answer' }])

    expect(
      parseAntigravityAcpMessage(
        {
          method: 'session/update',
          params: { type: 'tool_start', id: 't1', name: 'ReadFile', input: { path: 'a.ts' } }
        },
        state
      )
    ).toMatchObject([{ type: 'tool.started', toolCallId: 't1', toolName: 'ReadFile' }])

    expect(
      parseAntigravityAcpMessage(
        {
          method: 'session/update',
          params: { type: 'tool_end', id: 't1', ok: true, output: 'done' }
        },
        state
      )
    ).toMatchObject([{ type: 'tool.finished', toolCallId: 't1', ok: true, outputSummary: 'done' }])
  })

  it('detects agy and antigravity processes as antigravity in process-detector', () => {
    const detector = createProcessDetector()
    const agyDirect: ForegroundProcessSnapshot = {
      pid: 1001,
      fgPgid: 1001,
      processName: 'agy',
      argv: ['/Users/dev/.local/bin/agy', 'acp'],
      cwd: '/tmp/repo'
    }
    const agyWrapped: ForegroundProcessSnapshot = {
      pid: 1002,
      fgPgid: 1002,
      processName: 'node',
      argv: ['node', '/usr/local/bin/antigravity', 'acp'],
      cwd: '/tmp/repo'
    }

    expect(detector.detectFromProcess(agyDirect)?.agentKind).toBe('antigravity')
    expect(detector.detectFromProcess(agyWrapped)?.agentKind).toBe('antigravity')
  })

  it('emits initial configOptions from session/new and updates via setConfigOption', async () => {
    const adapter = createAntigravityAdapter()
    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'const baseConfig = (thought, mode) => ([',
      '  { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "claude-opus-5-5", name: "Claude Opus 5.5" }] },',
      '  { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: thought, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },',
      '  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] }',
      ']);',
      'let curThought = "high";',
      'let curMode = "default";',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
      '  } else if (msg.method === "session/new") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-cfg-1", configOptions: baseConfig(curThought, curMode) } });',
      '  } else if (msg.method === "session/set_config_option") {',
      '    if (msg.params?.configId === "thought_level") curThought = msg.params.value;',
      '    if (msg.params?.configId === "mode") curMode = msg.params.value;',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: baseConfig(curThought, curMode) } });',
      '  }',
      '});'
    ].join('\n')

    const start = (model: string, effort: string) => adapter.spawnStructured({
      sessionId: 'sess-agy-launch', workspaceId: 'ws-1', cwd: process.cwd(),
      commandOverride: process.execPath, argsOverride: ['-e', script], model, effort
    })
    // The fixture acknowledges RPCs but always reports Neon. Never silently accept a different model.
    expect((await start('claude-opus-5-5', 'low')).ok).toBe(false)
    expect((await start('gemini-4-neon', 'unsupported')).ok).toBe(false)
    const configured = await start('gemini-4-neon', 'low')
    expect(configured.ok).toBe(true)
    if (configured.ok) {
      const levels: string[] = []
      configured.value.onEvent(event => {
        if (event.type === 'config.updated') {
          for (const option of event.options) if (option.id === 'thought_level') levels.push(option.currentValue)
        }
      })
      expect(levels.at(-1)).toBe('low')
      await configured.value.stop()
    }

    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-agy-cfg',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })
    expect(spawnRes.ok).toBe(true)
    if (!spawnRes.ok) return

    const session = spawnRes.value
    const events: AgentEvent[] = []
    session.onEvent((ev) => events.push(ev))

    const initialConfig = events.find(
      (e): e is Extract<AgentEvent, { type: 'config.updated' }> => e.type === 'config.updated'
    )
    expect(initialConfig?.options.map((o) => o.id)).toEqual(['model', 'thought_level', 'mode'])
    expect(initialConfig?.options.find((o) => o.id === 'thought_level')?.currentValue).toBe('high')

    expect(session.setConfigOption).toBeDefined()
    const updateRes = await session.setConfigOption!('thought_level', 'low')
    expect(updateRes.ok).toBe(true)
    if (updateRes.ok) {
      expect(updateRes.value.find((o) => o.id === 'thought_level')?.currentValue).toBe('low')
    }

    const modeRes = await session.setConfigOption!('mode', 'auto')
    expect(modeRes.ok).toBe(true)
    if (modeRes.ok) {
      expect(modeRes.value.find((o) => o.id === 'mode')?.currentValue).toBe('auto')
    }

    await session.stop()
  })

  it('replays full transcript on session/load and lists external sessions via session/list', async () => {
    const adapter = createAntigravityAdapter()
    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
      '  } else if (msg.method === "session/list") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { sessions: [',
      '      { sessionId: "agy-hist-1", cwd: msg.params.cwd, title: "Apple Screenshot Task", updatedAt: "2026-12-12T12:00:00Z" }',
      '    ] } });',
      '  } else if (msg.method === "session/load") {',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Open apple.com" } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-hist", name: "run_command", title: "chrome-ctl open", status: "completed", rawOutput: "OK" } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: [apple.png](file:///tmp/apple.png)" } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "session_info_update", title: "Apple Screenshot Task" } } });',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [] } });',
      '  }',
      '});'
    ].join('\n')

    // 1. Test external session discovery via temporary wrapper executable
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-agy-list-'))
    const wrapperPath = path.join(tmpDir, 'mock-agy')
    fs.writeFileSync(wrapperPath, `#!${process.execPath}\n${script}\n`, { mode: 0o755 })

    try {
      const listRes = await adapter.listExternalSessions!({
        cwd: process.cwd(),
        commandOverride: wrapperPath
      })
      expect(listRes.ok).toBe(true)
      if (listRes.ok) {
        expect(listRes.value).toEqual([
          {
            externalSessionId: 'agy-hist-1',
            agentKind: 'antigravity',
            cwd: process.cwd(),
            title: 'Apple Screenshot Task',
            updatedAtMs: Date.parse('2026-12-12T12:00:00Z')
          }
        ])
      }

      // 2. Test session/load historical replay with settled tool_call & title sync
      const loadRes = await adapter.spawnStructured({
        sessionId: 'sess-agy-loaded',
        workspaceId: 'ws-1',
        cwd: process.cwd(),
        resumeExternalSessionId: 'agy-hist-1',
        resumeMode: 'load',
        commandOverride: process.execPath,
        argsOverride: ['-e', script]
      })
      expect(loadRes.ok).toBe(true)
      if (!loadRes.ok) return

      const events: AgentEvent[] = []
      loadRes.value.onEvent((ev) => events.push(ev))

      expect(
        events.some(
          (e) =>
            e.type === 'agent.session_bound' &&
            e.externalSessionId === 'agy-hist-1' &&
            e.title === 'Apple Screenshot Task'
        )
      ).toBe(true)
      expect(
        events.some((e) => e.type === 'turn.started' && e.userPrompt === 'Open apple.com')
      ).toBe(true)
      expect(
        events.some((e) => e.type === 'tool.started' && e.toolCallId === 'tc-hist')
      ).toBe(true)
      expect(
        events.some((e) => e.type === 'tool.finished' && e.toolCallId === 'tc-hist' && e.ok)
      ).toBe(true)
      expect(
        events.some((e) => e.type === 'turn.finished' && e.outcome === 'completed')
      ).toBe(true)

      await loadRes.value.stop()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('marks tool.finished as failed when completed tool_call_update carries a non-zero exit_code', () => {
    const state = createAntigravityAcpState('turn-exit', 'acp-1')
    const failed = parseAntigravityAcpMessage(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-fail',
            status: 'completed',
            rawOutput: { output: 'zsh:1: operation not permitted: harbor', exit_code: 127 }
          }
        }
      },
      state
    )
    expect(failed).toEqual([
      expect.objectContaining({ type: 'tool.finished', toolCallId: 'tc-fail', ok: false })
    ])

    const okRes = parseAntigravityAcpMessage(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-ok',
            status: 'completed',
            rawOutput: { output: '{"ok":true}', exit_code: 0 }
          }
        }
      },
      state
    )
    expect(okRes).toEqual([
      expect.objectContaining({ type: 'tool.finished', toolCallId: 'tc-ok', ok: true })
    ])
  })

  it('assigns distinct messageIds to thinking and assistant chunks sharing the same update.messageId', () => {
    const state = createAntigravityAcpState('turn-sep', 'acp-1')

    const thoughtEvents = parseAntigravityAcpMessage(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-1',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            messageId: 'step-16',
            content: { type: 'text', text: 'Internal thought' }
          }
        }
      },
      state
    )
    const assistantEvents = parseAntigravityAcpMessage(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-16',
            content: { type: 'text', text: 'Final answer' }
          }
        }
      },
      state
    )

    expect(thoughtEvents).toEqual([
      {
        type: 'message.delta',
        turnId: 'turn-sep',
        messageId: 'step-16:thought',
        role: 'thinking',
        delta: 'Internal thought'
      }
    ])
    expect(assistantEvents).toEqual([
      {
        type: 'message.delta',
        turnId: 'turn-sep',
        messageId: 'step-16',
        role: 'assistant',
        delta: 'Final answer'
      }
    ])
  })
})

it('does not turn a single approval into a permanent grant', () => {
  const state = createAntigravityAcpState()
  parseAntigravityAcpMessage({
    id: 1, method:'session/request_permission',
    params:{requestId:'only',options:[{optionId:'always',kind:'allow_always'}]}
  },state)
  expect(state.pendingPermissions.get('only')?.allowOptionId).toBe('')
})

it('does not offer or simulate modes when the engine advertises none', async () => {
  const script = [
    'const readline = require("node:readline");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", line => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");',
    '  if (msg.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "no-modes" } }) + "\\n");',
    '});'
  ].join('\n')
  const spawned = await createAntigravityAdapter().spawnStructured({
    sessionId: 'sess-no-modes', workspaceId: 'ws-1', cwd: process.cwd(),
    commandOverride: process.execPath, argsOverride: ['-e', script]
  })
  expect(spawned.ok).toBe(true)
  if (!spawned.ok) return
  const events: AgentEvent[] = []
  spawned.value.onEvent((event) => events.push(event))
  expect(events.some((event) => event.type === 'config.updated' && event.options.some((option) => option.id === 'mode'))).toBe(false)
  expect((await spawned.value.setConfigOption!('mode', 'auto')).ok).toBe(false)
  await spawned.value.stop()
  const unsupported = await createAntigravityAdapter().spawnStructured({
    sessionId: 'sess-no-modes-requested', workspaceId: 'ws-1', cwd: process.cwd(),
    commandOverride: process.execPath, argsOverride: ['-e', script], safetyMode: 'auto'
  })
  expect(unsupported.ok).toBe(false)
  const withoutFlag = await createAntigravityAdapter().spawnStructured({
    sessionId: 'sess-no-launch-flag', workspaceId: 'ws-1', cwd: process.cwd(),
    commandOverride: process.execPath, argsOverride: ['-e', script], safetyMode: 'bypass'
  })
  expect(withoutFlag).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
})

it.each([false, true])('uses advertised modes and requires user approval (bypass supported=%s)', async (supportsBypass) => {
  const adapter = createAntigravityAdapter()
  const script = [
    'const readline = require("node:readline");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'let activePromptId = null;',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
    '  } else if (msg.method === "session/new") {',
    `    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-turbo-1", configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "plan", name: "Plan" }, { value: "default", name: "Request Review" }, { value: "accept-edits", name: "Accept Edits" }, { value: "auto", name: "Auto" }${supportsBypass ? ', { value: "bypass", name: "Turbo" }' : ''}] }] } });`,
    '  } else if (msg.method === "session/set_config_option") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '  } else if (msg.method === "session/prompt") {',
    '    activePromptId = msg.id;',
    '    send({ jsonrpc: "2.0", id: 77, method: "session/request_permission", params: { sessionId: "acp-turbo-1", toolCall: { toolCallId: "tc-turbo", title: "Run build", kind: "execute" }, options: [{ optionId: "opt_allow_once", name: "Allow once", kind: "allow_once" }] } });',
    '  } else if (msg.id === 77 && msg.result) {',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-turbo-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AutoApproved:" + msg.result.outcome.optionId } } } });',
    '    send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });',
    '  }',
    '});'
  ].join('\n')

  const spawnRes = await adapter.spawnStructured({
    sessionId: 'sess-agy-turbo',
    workspaceId: 'ws-1',
    cwd: process.cwd(),
    commandOverride: process.execPath,
    argsOverride: ['-e', script]
  })
  expect(spawnRes.ok).toBe(true)
  if (!spawnRes.ok) return

  const session = spawnRes.value
  const events: AgentEvent[] = []
  let turnDone!: () => void
  const finished = new Promise<void>((r) => {
    turnDone = r
  })
  session.onEvent((ev) => {
    events.push(ev)
    if (ev.type === 'turn.finished') turnDone()
  })

  const cfg = events.find(
    (e): e is Extract<AgentEvent, { type: 'config.updated' }> => e.type === 'config.updated'
  )
  const modeOpt = cfg?.options.find((o) => o.id === 'mode')
  expect(modeOpt?.options.map((c) => c.value)).toEqual([
    'plan',
    'default',
    'accept-edits',
    'auto',
    ...(supportsBypass ? ['bypass'] : [])
  ])
  expect(Boolean(modeOpt?.options.find((c) => c.value === 'bypass'))).toBe(supportsBypass)

  const setRes = await session.setConfigOption!('mode', 'bypass')
  expect(setRes.ok).toBe(supportsBypass)

  expect((await session.sendTurn('Run build in Turbo')).ok).toBe(true)
  await vi.waitFor(() => expect(events.some((e) => e.type === 'approval.requested')).toBe(true))
  expect((await session.resolveApproval('tc-turbo', 'allow')).ok).toBe(true)
  await finished
  await session.stop()

  expect(events.some((e) => e.type === 'approval.requested')).toBe(true)
  const text = events
    .filter(
      (e): e is Extract<AgentEvent, { type: 'message.delta' }> =>
        e.type === 'message.delta' && e.role === 'assistant'
    )
    .map((e) => e.delta)
    .join('')
  expect(text).toBe('AutoApproved:opt_allow_once')
})

it('parses ACP available_commands_update while stripping pure TUI commands and forwards suggestedPrompt on turn.finished', () => {
  const state = createAntigravityAcpState('turn-1', 'acp-1')
  const cmdEvents = parseAntigravityAcpMessage(
    {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'plan', description: 'Draft implementation plan', input: { hint: '<task>' } },
            { name: '/compact', description: 'Compact context' },
            { name: 'exit', description: 'Quit TUI' },
            { name: '/logout', description: 'Sign out' },
            { name: 'keybindings', description: 'Edit terminal bindings' },
            { name: 'statusline', description: 'Configure status line' },
            { name: 'resume', description: 'Resume picker' },
            { name: 'config', description: 'TUI settings' },
            { name: 'vim', description: 'Toggle vim mode' }
          ]
        }
      }
    },
    state
  )
  expect(cmdEvents).toEqual([
    {
      type: 'commands.updated',
      commands: [
        {
          name: 'plan',
          trigger: '/',
          kind: 'command',
          description: 'Draft implementation plan',
          argumentHint: '<task>',
          source: 'protocol'
        },
        {
          name: 'compact',
          trigger: '/',
          kind: 'command',
          description: 'Compact context',
          source: 'protocol'
        }
      ]
    }
  ])

  state.pendingPromptTurns.set(77, 'turn-77')
  const doneEvents = parseAntigravityAcpMessage(
    {
      jsonrpc: '2.0',
      id: 77,
      result: {
        stopReason: 'end_turn',
        suggestedPrompt: 'Run the test suite to verify'
      }
    },
    state
  )
  expect(doneEvents[0]).toMatchObject({
    type: 'turn.finished',
    turnId: 'turn-77',
    outcome: 'completed',
    suggestedPrompt: 'Run the test suite to verify'
  })
})

it.each(['new', 'resume', 'load'] as const)('honors agy launch Turbo through session/%s with ordinary ACP modes', async (method) => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-agy-launch-'))
  const wrapper = path.join(dir, 'mock-agy')
  const script = `#!${process.execPath}
const rl = require('node:readline').createInterface({input: process.stdin})
const mode = {id: 'mode', name: 'Mode', type: 'select', currentValue: 'default',
  options: ['default', 'accept-edits', 'auto', 'plan'].map(value => ({value, name: value}))}
rl.on('line', line => {
  const {id, method} = JSON.parse(line)
  const send = result => console.log(JSON.stringify({jsonrpc: '2.0', id, result}))
  if (method === 'initialize') return send({protocolVersion: 1})
  if (method !== 'session/${method}' || process.argv[2] !== 'acp' || process.argv[3] !== '--dangerously-skip-permissions') process.exit(1)
  const fs = require('node:fs')
  fs.writeFileSync('waiting', '')
  const poll = setInterval(() => {
    if (!fs.existsSync('release')) return
    clearInterval(poll)
    send({sessionId: 'example', configOptions: [mode]})
  }, 10)
})`
  fs.writeFileSync(wrapper, script, { mode: 0o755 })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const pending = createAntigravityAdapter().spawnStructured({
      sessionId: 'launch-turbo', workspaceId: 'ws', cwd: dir, safetyMode: 'bypass',
      commandOverride: wrapper,
      ...(method === 'new' ? {} : { resumeExternalSessionId: 'example', resumeMode: method })
    })
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'waiting'))).toBe(true), { timeout: 3000 })
    await vi.advanceTimersByTimeAsync(20_000)
    fs.writeFileSync(path.join(dir, 'release'), '')
    const result = await pending
    if (!result.ok) throw new Error(result.error.message)
    try {
      const events: AgentEvent[] = []
      result.value.onEvent(event => events.push(event))
      const config = events.find(event => event.type === 'config.updated')
      expect(config?.options.find(option => option.id === 'mode')).toMatchObject({
        currentValue: 'bypass', options: [{ value: 'bypass', name: 'Turbo' }]
      })
      expect((await result.value.setConfigOption!('mode', 'auto')).ok).toBe(false)
      expect((await result.value.setConfigOption!('mode', 'bypass')).ok).toBe(true)
    } finally {
      await result.value.stop()
    }
  } finally {
    vi.useRealTimers()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('lists AGY model families without treating unrelated suffixes as thinking levels', async () => {
  const { parseAgyModels } = await import('../../../../agent-adapters/antigravity-adapter/internal/models.js')
  expect(parseAgyModels([
    'Fetching available models...', 'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-4-neon-low\tGemini Neon (Low)', 'gemini-4-neon-low\tGemini Neon (Low)',
    'orchestrator-neon\tOrchestrator (Neon)', 'standalone-high\tStandalone'
  ].join('\r\n'))).toEqual([
    { name: 'gemini-4-neon', levels: ['low', 'high'] },
    { name: 'orchestrator-neon', levels: [] }, { name: 'standalone-high', levels: [] }
  ])
  const adapter = createAntigravityAdapter()
  expect(adapter.manifest?.modelInput).toBe('catalog')
  expect(await adapter.listModels?.(false)).toEqual([])
})

it('keeps a resumable conversation available after temporary AGY authentication failure', async () => {
  const script = `
    const rl = require('node:readline').createInterface({ input: process.stdin })
    rl.on('line', line => {
      const { method, id } = JSON.parse(line)
      console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(method === 'initialize'
        ? { result: { protocolVersion: 1 } } : { error: { code: -32000, message: 'Authentication required' } }) }))
    })`
  const result = await createAntigravityAdapter().spawnStructured({
    sessionId: 'resume-test', workspaceId: 'w', cwd: process.cwd(), resumeExternalSessionId: 'existing',
    commandOverride: process.execPath, argsOverride: ['-e', script]
  })
  expect(result).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
})
