import { describe, expect, it } from 'vitest'
import { createAcpAdapter } from '../index.js'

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
