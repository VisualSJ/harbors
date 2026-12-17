import { describe, expect, it } from 'vitest'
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
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");',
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
})
