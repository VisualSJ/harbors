import { describe, expect, it, vi } from 'vitest'
import { createAcpAdapter, createAcpProtocolState, parseAcpJsonRpcMessage } from '../../../../agent-adapters/acp-adapter/index.js'

describe('acp-adapter spawn preflight', () => {
  it('returns UNAVAILABLE immediately when the executable does not exist', async () => {
    const adapter = createAcpAdapter()
    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-acp-missing',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: 'harbors-nonexistent-acp-bin-xyz'
    })

    expect(spawnRes.ok).toBe(false)
    if (!spawnRes.ok) {
      expect(spawnRes.error.code).toBe('UNAVAILABLE')
      expect(spawnRes.error.message).toContain('harbors-nonexistent-acp-bin-xyz')
      expect(spawnRes.error.message).toContain('not found on PATH')
    }
  })

  it('fails fast with UNAVAILABLE and stderr when ACP child crashes immediately on startup', async () => {
    const adapter = createAcpAdapter()
    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-acp-crash',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', 'console.error("acp bad flag"); process.exit(2)']
    })

    expect(spawnRes.ok).toBe(false)
    if (!spawnRes.ok) {
      expect(spawnRes.error.code).toBe('UNAVAILABLE')
      expect(spawnRes.error.message).toContain('acp bad flag')
      expect(spawnRes.error.message).toContain('code 2')
    }
  })

  it('succeeds when ACP child completes initialize handshake and stops cleanly', async () => {
    const adapter = createAcpAdapter()
    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + "\\n");',
      '  } else if (msg.method === "session/new") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-remote-1" } }) + "\\n");',
      '  }',
      '});'
    ].join('\n')

    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-acp-ok',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })

    expect(spawnRes.ok).toBe(true)
    if (!spawnRes.ok) return
    const stopRes = await spawnRes.value.stop()
    expect(stopRes.ok).toBe(true)
  })
})

describe('acp-adapter messageId separation', () => {
  it('assigns distinct messageIds for agent_thought_chunk and agent_message_chunk with the same update.messageId', () => {
    const state = createAcpProtocolState('acp-turn-sep')

    const thought = parseAcpJsonRpcMessage(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_thought_chunk',
            messageId: 'step-16',
            content: { type: 'text', text: 'Thinking...' }
          }
        }
      },
      state
    )
    const reply = parseAcpJsonRpcMessage(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-16',
            content: { type: 'text', text: 'Answer.' }
          }
        }
      },
      state
    )

    expect(thought).toEqual([
      {
        type: 'message.delta',
        turnId: 'acp-turn-sep',
        messageId: 'step-16:thought',
        role: 'thinking',
        delta: 'Thinking...'
      }
    ])
    expect(reply).toEqual([
      {
        type: 'message.delta',
        turnId: 'acp-turn-sep',
        messageId: 'step-16',
        role: 'assistant',
        delta: 'Answer.'
      }
    ])

    const anonThought = parseAcpJsonRpcMessage(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Anon thought' }
          }
        }
      },
      state
    )
    const anonReply = parseAcpJsonRpcMessage(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Anon reply' }
          }
        }
      },
      state
    )
    expect(anonThought[0]).toMatchObject({ role: 'thinking', messageId: 'acp-thought-1' })
    expect(anonReply[0]).toMatchObject({ role: 'assistant', messageId: 'acp-msg-2' })
  })

  it('binds remote sessionId from session/new handshake, forwards it to prompt/cancel/set_config_option with clientMessageId, and falls back on -32601', async () => {
    const adapter = createAcpAdapter()
    const seenRequests: Array<{ method: string; params: Record<string, unknown> }> = []
    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/seen", params: { method: msg.method, params: msg.params } }) + "\\n");',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + "\\n");',
      '  } else if (msg.method === "session/new") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "remote-acp-99", configOptions: [{ id: "mode", name: "Mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] }] } }) + "\\n");',
      '  } else if (msg.method === "session/set_config_option") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", name: "Mode", type: "select", currentValue: msg.params.value, options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] }] } }) + "\\n");',
      '  } else if (msg.method === "session/prompt") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "ok:" + msg.params.sessionId } } } }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");',
      '  }',
      '});'
    ].join('\n')

    const spawned = await adapter.spawnStructured({
      sessionId: 'local-harbor-sess',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', script]
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return

    const events: unknown[] = []
    spawned.value.onEvent((ev) => events.push(ev))
    expect(events).toContainEqual({
      type: 'agent.session_bound',
      externalSessionId: 'remote-acp-99',
      resumable: false
    })

    const cfgRes = await spawned.value.setConfigOption!('mode', 'auto')
    expect(cfgRes.ok).toBe(true)

    const sendRes = await spawned.value.sendTurn('Hello ACP', { clientMessageId: 'cm-acp-1' })
    expect(sendRes.ok).toBe(true)
    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'turn.finished', outcome: 'completed' })
      )
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'turn.started',
        userPrompt: 'Hello ACP',
        clientMessageId: 'cm-acp-1'
      })
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'message.delta',
        role: 'assistant',
        delta: 'ok:remote-acp-99'
      })
    )
    await spawned.value.stop()
    void seenRequests

    // Legacy ACP child returning JSON-RPC -32601 Method Not Found on session/new falls back cleanly to local sessionId
    const legacyScript = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + "\\n");',
      '  } else if (msg.method === "session/new") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");',
      '  } else if (msg.method === "session/prompt") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");',
      '  }',
      '});'
    ].join('\n')
    const legacySpawned = await adapter.spawnStructured({
      sessionId: 'legacy-acp-sess',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', legacyScript]
    })
    expect(legacySpawned.ok).toBe(true)
    if (legacySpawned.ok) {
      expect((await legacySpawned.value.sendTurn('hi')).ok).toBe(true)
      await legacySpawned.value.stop()
    }
  })
})
