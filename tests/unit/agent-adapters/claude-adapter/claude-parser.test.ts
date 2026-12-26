import { describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '@harbor/contracts'
import {
  createClaudeAdapter,
  createClaudeParserState,
  parseClaudeStreamMessage
} from '../../../../agent-adapters/claude-adapter/index.js'

describe('claude-adapter stream-json parser', () => {
  it('maps assistant text/thinking, tool_use, tool_result, and result usage', () => {
    const state = createClaudeParserState('turn-1')

    const assistantEvents = parseClaudeStreamMessage(
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Checking repo state' },
            { type: 'text', text: 'Running tests now.' },
            { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'pnpm test' } }
          ]
        }
      },
      state
    )

    expect(assistantEvents).toEqual([
      {
        type: 'message.delta',
        turnId: 'turn-1',
        messageId: 'msg_1:thought',
        role: 'thinking',
        delta: 'Checking repo state'
      },
      {
        type: 'message.delta',
        turnId: 'turn-1',
        messageId: 'msg_1',
        role: 'assistant',
        delta: 'Running tests now.'
      },
      {
        type: 'tool.started',
        turnId: 'turn-1',
        toolCallId: 'toolu_1',
        toolName: 'Bash',
        input: { command: 'pnpm test' }
      }
    ])

    const toolResultEvents = parseClaudeStreamMessage(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Echoed user prompt must never become assistant message.delta' },
            { type: 'thinking', thinking: 'Echoed thinking in user frame must be ignored' },
            { type: 'tool_result', tool_use_id: 'toolu_1', content: '3 passed', is_error: false }
          ]
        }
      },
      state
    )

    expect(toolResultEvents).toHaveLength(1)
    expect(toolResultEvents[0]).toMatchObject({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolCallId: 'toolu_1',
      ok: true,
      outputSummary: '3 passed'
    })

    const resultEvents = parseClaudeStreamMessage(
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 30 }
      },
      state
    )

    expect(resultEvents).toEqual([
      {
        type: 'turn.finished',
        turnId: 'turn-1',
        outcome: 'completed',
        usage: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 30 }
      },
      {
        type: 'session.status',
        status: 'idle'
      }
    ])
  })

  it('uses distinct messageIds for stream_event thinking_delta and text_delta with the same uuid', () => {
    const state = createClaudeParserState('turn-stream')
    const thoughtDelta = parseClaudeStreamMessage(
      {
        type: 'stream_event',
        uuid: 'evt_1',
        event: {
          type: 'content_block_delta',
          delta: { type: 'thinking_delta', thinking: 'Let me think' }
        }
      },
      state
    )
    const textDelta = parseClaudeStreamMessage(
      {
        type: 'stream_event',
        uuid: 'evt_1',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'Here is the answer' }
        }
      },
      state
    )

    expect(thoughtDelta).toEqual([
      {
        type: 'message.delta',
        turnId: 'turn-stream',
        messageId: 'evt_1:thought',
        role: 'thinking',
        delta: 'Let me think'
      }
    ])
    expect(textDelta).toEqual([
      {
        type: 'message.delta',
        turnId: 'turn-stream',
        messageId: 'evt_1',
        role: 'assistant',
        delta: 'Here is the answer'
      }
    ])
  })

  it('extracts slash_commands and skills from system/init while filtering TUI commands, and forwards suggested_prompt on result', () => {
    const state = createClaudeParserState('turn-init')
    const initEvents = parseClaudeStreamMessage(
      {
        type: 'system',
        subtype: 'init',
        session_id: 'claude-sess-99',
        slash_commands: ['compact', '/review', 'exit', '/quit', 'logout', 'vim', 'terminal-setup', 'config', 'resume'],
        skills: [{ name: 'frontend-audit', description: 'Audit UI tokens' }, 'keybindings']
      },
      state
    )
    const cmdEv = initEvents.find((e) => e.type === 'commands.updated')
    expect(cmdEv).toEqual({
      type: 'commands.updated',
      commands: [
        { name: 'compact', trigger: '/', kind: 'command', source: 'protocol' },
        { name: 'review', trigger: '/', kind: 'command', source: 'protocol' },
        { name: 'frontend-audit', trigger: '/', kind: 'skill', description: 'Audit UI tokens', source: 'protocol' }
      ]
    })

    const resEvents = parseClaudeStreamMessage(
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        suggested_prompt: 'Commit and open PR'
      },
      state
    )
    expect(resEvents[0]).toMatchObject({
      type: 'turn.finished',
      outcome: 'completed',
      suggestedPrompt: 'Commit and open PR'
    })
  })
})

describe('claude-adapter structured session lifecycle', () => {
  it('spawns a real child process via commandOverride, exchanges turns & approvals, and stops cleanly', async () => {
    const adapter = createClaudeAdapter()
    expect(adapter.kind).toBe('claude')
    expect(adapter.supportsStructured).toBe(true)

    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.type === "user") {',
      '    console.log(JSON.stringify({ type: "control_request", request_id: "req-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } } }));',
      '  } else if (msg.type === "control_response") {',
      '    console.log(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Approved: " + msg.response.response.behavior }] } }));',
      '    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));',
      '  }',
      '});'
    ].join('\n')

    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-claude-test',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })

    expect(spawnRes.ok).toBe(true)
    if (!spawnRes.ok) return

    const session = spawnRes.value
    const events: AgentEvent[] = []
    let resolveApprovalSeen: (() => void) | null = null
    let resolveTurnFinished: (() => void) | null = null

    const approvalSeen = new Promise<void>((r) => {
      resolveApprovalSeen = r
    })
    const turnFinished = new Promise<void>((r) => {
      resolveTurnFinished = r
    })

    session.onEvent((event) => {
      events.push(event)
      if (event.type === 'approval.requested') {
        resolveApprovalSeen?.()
      }
      if (event.type === 'turn.finished') {
        resolveTurnFinished?.()
      }
    })

    const turnRes = await session.sendTurn('Say hello')
    expect(turnRes.ok).toBe(true)

    await approvalSeen

    const approveRes = await session.resolveApproval('req-1', 'allow')
    expect(approveRes.ok).toBe(true)

    await turnFinished

    const stopRes = await session.stop()
    expect(stopRes.ok).toBe(true)

    expect(events.some((e) => e.type === 'agent.detected' && e.agentKind === 'claude')).toBe(true)
    expect(events.some((e) => e.type === 'turn.started' && e.userPrompt === 'Say hello')).toBe(true)
    expect(events.some((e) => e.type === 'approval.requested' && e.requestId === 'req-1')).toBe(true)
    expect(events.some((e) => e.type === 'approval.resolved' && e.decision === 'allow')).toBe(true)
    expect(
      events.some((e) => e.type === 'message.delta' && e.role === 'assistant' && e.delta === 'Approved: allow')
    ).toBe(true)
    expect(
      events.some(
        (e) =>
          e.type === 'turn.finished' &&
          e.outcome === 'completed' &&
          e.usage?.inputTokens === 10 &&
          e.usage?.outputTokens === 5
      )
    ).toBe(true)
    expect(events.some((e) => e.type === 'agent.exited' && e.confirmed)).toBe(true)
  })

  it('sends only control_request interrupt when sendTurn has empty content and interrupt: true', async () => {
    const adapter = createClaudeAdapter()
    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const received = [];',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  received.push(msg);',
      '  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {',
      '    console.log(JSON.stringify({ type: "result", subtype: "interrupted", is_error: false }));',
      '  }',
      '});'
    ].join('\n')

    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-claude-interrupt',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })

    expect(spawnRes.ok).toBe(true)
    if (!spawnRes.ok) return

    const session = spawnRes.value
    const events: AgentEvent[] = []
    let resolveInterrupted: (() => void) | null = null
    const interrupted = new Promise<void>((r) => {
      resolveInterrupted = r
    })

    session.onEvent((event) => {
      events.push(event)
      if (event.type === 'turn.finished' && event.outcome === 'interrupted') {
        resolveInterrupted?.()
      }
    })

    const turnRes = await session.sendTurn('Long running task')
    expect(turnRes.ok).toBe(true)

    const interruptRes = await session.sendTurn('   ', { interrupt: true })
    expect(interruptRes.ok).toBe(true)

    await interrupted
    await session.stop()

    const startedTurns = events.filter((e) => e.type === 'turn.started')
    expect(startedTurns).toHaveLength(1)
    expect(startedTurns[0]).toMatchObject({
      type: 'turn.started',
      turnId: 'turn-1',
      userPrompt: 'Long running task'
    })
    expect(
      events.some(
        (e) => e.type === 'turn.finished' && e.turnId === 'turn-1' && e.outcome === 'interrupted'
      )
    ).toBe(true)
  })

  it('returns UNAVAILABLE immediately when the executable does not exist', async () => {
    const adapter = createClaudeAdapter()
    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-claude-missing',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: 'harbors-nonexistent-claude-bin-xyz'
    })

    expect(spawnRes.ok).toBe(false)
    if (!spawnRes.ok) {
      expect(spawnRes.error.code).toBe('UNAVAILABLE')
      expect(spawnRes.error.message).toContain('harbors-nonexistent-claude-bin-xyz')
    }
  })

  it('reports stderr and UNAVAILABLE when the child exits before startup settles', async () => {
    // Keep real spawn, stderr and close events. A busy runner may need longer than the settle window to start Node.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const result = await createClaudeAdapter().spawnStructured({
        sessionId: 'sess-claude-crash',
        workspaceId: 'ws-1',
        cwd: process.cwd(),
        commandOverride: process.execPath,
        argsOverride: ['-e', 'console.error("claude bad flag"); process.exit(2)']
      })
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'UNAVAILABLE', message: expect.stringMatching(/code 2.*claude bad flag/) }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a confirmed exit after startup when the child fails on its first input', async () => {
    const result = await createClaudeAdapter().spawnStructured({
      sessionId: 'sess-claude-late-exit',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', 'process.stdin.once("data", () => process.exit(2))']
    })
    if (!result.ok) throw new Error(result.error.message)
    const session = result.value
    const exits: AgentEvent[] = []
    const unsubscribe = session.onEvent(event => {
      if (event.type === 'agent.exited') exits.push(event)
    })
    try {
      expect((await session.sendTurn('start')).ok).toBe(true)
      await vi.waitFor(() => expect(exits).toEqual([
        { type: 'agent.exited', agentKind: 'claude', confirmed: true, exitCode: 2 }
      ]), { timeout: 3000 })
      expect(await session.sendTurn('again')).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    } finally {
      unsubscribe()
      await session.stop()
    }
  })

  it('resolves startup readiness immediately on first stdout frame without waiting for fallback timeout', async () => {
    const adapter = createClaudeAdapter({ startupFallbackTimeoutMs: 5000 })
    const script = [
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-ext-42" }));',
      'process.stdin.resume();'
    ].join('\n')

    const startMs = Date.now()
    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-claude-fast-ready',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })
    const elapsedMs = Date.now() - startMs

    expect(spawnRes.ok).toBe(true)
    if (!spawnRes.ok) return
    expect(elapsedMs).toBeLessThan(2000)

    const session = spawnRes.value
    const events: AgentEvent[] = []
    const unsub = session.onEvent((ev) => events.push(ev))
    try {
      expect(events).toContainEqual({
        type: 'agent.session_bound',
        externalSessionId: 'claude-ext-42',
        resumable: true
      })
    } finally {
      unsub()
      await session.stop()
    }
  })

  it('fails immediately on early startup exit even when fallback timeout is long', async () => {
    const adapter = createClaudeAdapter({ startupFallbackTimeoutMs: 5000 })
    const startMs = Date.now()
    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-claude-fast-crash',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', 'console.error("fatal startup error"); process.exit(3)']
    })
    const elapsedMs = Date.now() - startMs

    expect(elapsedMs).toBeLessThan(2000)
    expect(spawnRes).toMatchObject({
      ok: false,
      error: { code: 'UNAVAILABLE', message: expect.stringMatching(/code 3.*fatal startup error/) }
    })
  })

  it('preserves non-fatal startup stderr warnings when the child stays alive', async () => {
    const adapter = createClaudeAdapter({ startupFallbackTimeoutMs: 5000 })
    const script = [
      'console.error("non-fatal startup notice");',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-warn-1" }));',
      'process.stdin.resume();'
    ].join('\n')

    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-claude-stderr-warn',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })
    expect(spawnRes.ok).toBe(true)
    if (!spawnRes.ok) return

    const session = spawnRes.value
    const events: AgentEvent[] = []
    const unsub = session.onEvent((ev) => events.push(ev))
    try {
      expect(
        events.some(
          (ev) =>
            ev.type === 'message.delta' &&
            ev.role === 'system' &&
            ev.delta.includes('non-fatal startup notice')
        )
      ).toBe(true)
    } finally {
      unsub()
      await session.stop()
    }
  })

  it('maps all 5 permission tiers to Claude CLI flags and live set_permission_mode control frames', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-claude-modes-'))
    const mockBin = path.join(tmpDir, 'mock-claude')
    fs.writeFileSync(
      mockBin,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
fs.appendFileSync(${JSON.stringify(path.join(tmpDir, 'argv.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-mode-sess' }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(path.join(tmpDir, 'stdin.jsonl'))}, line + '\\n');
});
`,
      { mode: 0o755 }
    )

    try {
      const adapter = createClaudeAdapter({ startupFallbackTimeoutMs: 5000 })
      for (const tier of ['plan', 'default', 'accept-edits', 'auto', 'bypass'] as const) {
        const res = await adapter.spawnStructured({
          sessionId: `sess-claude-${tier}`,
          workspaceId: 'ws-1',
          cwd: tmpDir,
          commandOverride: mockBin,
          safetyMode: tier
        })
        expect(res.ok).toBe(true)
        if (!res.ok) continue
        if (tier === 'default') {
          const events: AgentEvent[] = []
          res.value.onEvent((e) => events.push(e))
          const cfg = events.find(
            (e): e is Extract<AgentEvent, { type: 'config.updated' }> => e.type === 'config.updated'
          )
          expect(cfg?.options[0]?.options.map((c) => c.value)).toEqual([
            'plan',
            'default',
            'accept-edits',
            'auto',
            'bypass',
            'dontAsk'
          ])
          const sw = await res.value.setConfigOption!('mode', 'bypass')
          expect(sw.ok).toBe(true)
          await vi.waitFor(() => {
            expect(fs.existsSync(path.join(tmpDir, 'stdin.jsonl'))).toBe(true)
          })
        }
        await res.value.stop()
      }

      const argvRows = fs
        .readFileSync(path.join(tmpDir, 'argv.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[])
      expect(argvRows[0]).toContain('--permission-mode')
      expect(argvRows[0]).toContain('plan')
      expect(argvRows[1]).not.toContain('--permission-mode')
      expect(argvRows[2]).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits']))
      expect(argvRows[3]).toEqual(expect.arrayContaining(['--permission-mode', 'auto']))
      expect(argvRows[4]).toEqual(
        expect.arrayContaining([
          '--permission-mode',
          'bypassPermissions',
          '--dangerously-skip-permissions'
        ])
      )

      const stdinFrames = fs
        .readFileSync(path.join(tmpDir, 'stdin.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(stdinFrames).toContainEqual({
        type: 'control_request',
        request: { subtype: 'set_permission_mode', mode: 'bypassPermissions' }
      })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
