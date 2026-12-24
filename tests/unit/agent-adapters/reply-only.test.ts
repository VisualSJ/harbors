import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '@harbor/contracts'
import { createClaudeAdapter } from '../../../agent-adapters/claude-adapter/index.js'
import { createCodexAdapter } from '../../../agent-adapters/codex-adapter/index.js'
import { createAcpAdapter } from '../../../agent-adapters/acp-adapter/index.js'
import { createAntigravityAdapter } from '../../../agent-adapters/antigravity-adapter/index.js'

async function writeFakeCli(dir: string, name: string, scriptBody: string): Promise<string> {
  const filePath = path.join(dir, name)
  await fs.writeFile(filePath, `#!${process.execPath}\n${scriptBody}\n`, { mode: 0o755 })
  return filePath
}

async function waitForFinished(events: readonly AgentEvent[], timeoutMs = 4000): Promise<Extract<AgentEvent, { type: 'turn.finished' }>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = events.find(
      (e): e is Extract<AgentEvent, { type: 'turn.finished' }> => e.type === 'turn.finished'
    )
    if (found) return found
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for turn.finished; got events: ${events.map((e) => e.type).join(', ')}`)
}

describe('replyOnly isolation across all 4 structured adapters', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('claude-adapter passes --tools "" --strict-mcp-config --no-session-persistence and hard-denies control_request', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-replyonly-claude-'))
    tempDirs.push(dir)
    const argsFile = path.join(dir, 'args.json')
    const deniedFile = path.join(dir, 'denied.json')

    const cli = await writeFakeCli(
      dir,
      'fake-claude',
      `
      const fs = require('node:fs')
      fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)))
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }) + '\\n')
      let buf = ''
      process.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        for (const line of buf.split('\\n')) {
          if (!line.trim()) continue
          const msg = JSON.parse(line)
          if (msg.type === 'user') {
            process.stdout.write(JSON.stringify({
              type: 'control_request',
              request_id: 'req-1',
              request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /' } }
            }) + '\\n')
          } else if (msg.type === 'control_response') {
            fs.writeFileSync(${JSON.stringify(deniedFile)}, JSON.stringify(msg))
          }
        }
        buf = ''
      })
      `
    )

    const adapter = createClaudeAdapter()
    const res = await adapter.spawnStructured({
      sessionId: 'evo_claude_1',
      workspaceId: '__harbor_evolution__',
      cwd: dir,
      commandOverride: cli,
      safetyMode: 'bypass',
      replyOnly: true
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const events: AgentEvent[] = []
    res.value.onEvent((e) => events.push(e))
    await res.value.sendTurn('Extract lessons')

    const finished = await waitForFinished(events)
    const args = JSON.parse(await fs.readFile(argsFile, 'utf8')) as string[]
    expect(args).toContain('--tools')
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args).toContain('--strict-mcp-config')
    expect(args).toContain('--no-session-persistence')
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(finished.outcome).toBe('failed')
    await res.value.stop()
  })

  it('codex-adapter runs ephemeral read-only no-tools exec and terminates on tool events', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-replyonly-codex-'))
    tempDirs.push(dir)
    const argsFile = path.join(dir, 'args.json')

    const cli = await writeFakeCli(
      dir,
      'fake-codex',
      `
      const fs = require('node:fs')
      fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)))
      process.stdin.resume()
      process.stdin.on('end', () => {
        process.stdout.write(JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls' } }) + '\\n')
        setTimeout(() => process.exit(0), 200)
      })
      `
    )

    const adapter = createCodexAdapter()
    const res = await adapter.spawnStructured({
      sessionId: 'evo_codex_1',
      workspaceId: '__harbor_evolution__',
      cwd: dir,
      commandOverride: cli,
      safetyMode: 'bypass',
      replyOnly: true
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const events: AgentEvent[] = []
    res.value.onEvent((e) => events.push(e))
    await res.value.sendTurn('Extract lessons')
    const finished = await waitForFinished(events)

    const args = JSON.parse(await fs.readFile(argsFile, 'utf8')) as string[]
    expect(args).toContain('--ephemeral')
    expect(args).toContain('--skip-git-repo-check')
    expect(args).toContain('sandbox_mode="read-only"')
    expect(args).toContain('approval_policy="never"')
    expect(args).toContain('features.shell_tool=false')
    expect(args).toContain('features.plugins=false')
    expect(args).toContain('features.memories=false')
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(finished.outcome).toBe('failed')
    await res.value.stop()
  })

  it('acp-adapter hard-denies session/request_permission and terminates in replyOnly mode', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-replyonly-acp-'))
    tempDirs.push(dir)

    const cli = await writeFakeCli(
      dir,
      'fake-acp',
      `
      let buf = ''
      process.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const lines = buf.split('\\n')
        buf = lines.pop() || ''
        for (const line of lines) {
          if (!line.trim()) continue
          const msg = JSON.parse(line)
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
          } else if (msg.method === 'session/new') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-ro-1' } }) + '\\n')
          } else if (msg.method === 'session/prompt') {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: 99,
              method: 'session/request_permission',
              params: { toolCall: { title: 'Run shell' } }
            }) + '\\n')
          }
        }
      })
      `
    )

    const adapter = createAcpAdapter()
    const res = await adapter.spawnStructured({
      sessionId: 'evo_acp_1',
      workspaceId: '__harbor_evolution__',
      cwd: dir,
      commandOverride: cli,
      replyOnly: true
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const events: AgentEvent[] = []
    res.value.onEvent((e) => events.push(e))
    await res.value.sendTurn('Extract lessons')
    const finished = await waitForFinished(events)
    expect(finished.outcome).toBe('failed')
    await res.value.stop()
  })

  it('antigravity-adapter omits bypass flags and hard-denies permission requests in replyOnly mode', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-replyonly-agy-'))
    tempDirs.push(dir)
    const argsFile = path.join(dir, 'args.json')

    const cli = await writeFakeCli(
      dir,
      'fake-agy',
      `
      const fs = require('node:fs')
      fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)))
      let buf = ''
      process.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const lines = buf.split('\\n')
        buf = lines.pop() || ''
        for (const line of lines) {
          if (!line.trim()) continue
          const msg = JSON.parse(line)
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
          } else if (msg.method === 'session/new') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-s1' } }) + '\\n')
          } else if (msg.method === 'session/set_config_option') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } }) + '\\n')
          } else if (msg.method === 'session/prompt') {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: 77,
              method: 'session/request_permission',
              params: { toolCall: { title: 'Edit file' } }
            }) + '\\n')
          }
        }
      })
      `
    )

    const adapter = createAntigravityAdapter()
    const res = await adapter.spawnStructured({
      sessionId: 'evo_agy_1',
      workspaceId: '__harbor_evolution__',
      cwd: dir,
      commandOverride: cli,
      safetyMode: 'bypass',
      replyOnly: true
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const events: AgentEvent[] = []
    res.value.onEvent((e) => events.push(e))
    await res.value.sendTurn('Extract lessons')
    const finished = await waitForFinished(events)

    const args = JSON.parse(await fs.readFile(argsFile, 'utf8')) as string[]
    expect(args).toEqual(['acp'])
    expect(finished.outcome).toBe('failed')
    await res.value.stop()
  })
})
