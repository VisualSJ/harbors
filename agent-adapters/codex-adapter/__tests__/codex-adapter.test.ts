import * as fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createCodexAdapter, createCodexParserState, parseCodexJsonLine } from '../index.js'

describe('codex-adapter spawn preflight', () => {
  it('returns UNAVAILABLE immediately when the executable does not exist', async () => {
    const adapter = createCodexAdapter()
    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-codex-missing',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: 'harbors-nonexistent-codex-bin-xyz'
    })

    expect(spawnRes.ok).toBe(false)
    if (!spawnRes.ok) {
      expect(spawnRes.error.code).toBe('UNAVAILABLE')
      expect(spawnRes.error.message).toContain('harbors-nonexistent-codex-bin-xyz')
      expect(spawnRes.error.message).toContain('not found on PATH')
    }
  })

  it('fails fast with UNAVAILABLE and stderr when child exits immediately with code 2', async () => {
    const adapter = createCodexAdapter()
    const spawnRes = await adapter.spawnStructured({
      sessionId: 'sess-codex-crash',
      workspaceId: 'ws-1',
      cwd: process.cwd(),
      commandOverride: process.execPath,
      argsOverride: ['-e', 'console.error("codex bad flag"); process.exit(2)']
    })

    expect(spawnRes.ok).toBe(false)
    if (!spawnRes.ok) {
      expect(spawnRes.error.code).toBe('UNAVAILABLE')
      expect(spawnRes.error.message).toContain('codex bad flag')
      expect(spawnRes.error.message).toContain('code 2')
    }
  })

  it('emits agent.session_bound on thread.started', () => {
    const state = createCodexParserState()
    const events = parseCodexJsonLine({ type: 'thread.started', thread_id: 'codex-thread-99' }, state)
    expect(events).toContainEqual({
      type: 'agent.session_bound',
      externalSessionId: 'codex-thread-99',
      resumable: true
    })
  })
})

it('discovers complete headers for the requested project in newest-first order within byte and line limits', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-codex-home-'))
  const dir = path.join(home, 'sessions', '2026', '12', '12')
  const cwd = path.join(home, 'project')
  const thread = (n: number) => '019acde0-7d05-711d-a006-' + String(n).padStart(12, '0')
  const meta = (id: string, project = cwd) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: project } })
  const write = (name: string, content: string, time: number) => {
    const file = path.join(dir, name + '.jsonl')
    fs.writeFileSync(file, content)
    fs.utimesSync(file, time, time)
    return file
  }
  const cap = 256 * 1024
  const pad = (text: string, bytes: number) => text + ' '.repeat(bytes - Buffer.byteLength(text))
  const open = fs.promises.open
  const handles = new Map<string, fs.promises.FileHandle>()
  try {
    fs.mkdirSync(dir, { recursive: true })
    write('older', meta(thread(1)) + '\n{"prompt":"old"}', 1)
    const partial = meta(thread(2)) + '\n{"prompt":"truncated"}'
    const huge = write('huge', pad(partial, cap) + 'x\n{"prompt":"beyond limit"}\n' + 'x'.repeat(cap * 4), 2)
    write('hidden', '\n'.repeat(30) + meta(thread(3)), 3)
    const prefix = pad(meta(thread(1)) + '\n{"prompt":"', 16 * 1024 - 1)
    write('recent', prefix + '中文🌐  project"}', 4)
    write('other', meta(thread(1), home), 5)
    const failed = write('failed', meta(thread(4)), 6)
    write('by-name', meta('name'), 7)
    write('unknown-project', JSON.stringify({ type: 'thread.started', thread_id: thread(5) }), 8)

    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      handles.set(String(args[0]), handle)
      if (args[0] === huge) vi.spyOn(handle, 'read')
      if (args[0] === failed) vi.spyOn(handle, 'read').mockRejectedValueOnce(new Error('fixture read failure'))
      return handle
    })
    const result = await createCodexAdapter().listExternalSessions!({ cwd, env: { CODEX_HOME: home } })
    expect(result).toMatchObject({ ok: true, value: [
      { externalSessionId: thread(1), agentKind: 'codex', cwd, title: '中文🌐 project' },
      { externalSessionId: thread(2), cwd, title: 'Codex (019acde0)' }
    ] })
    expect(handles.get(failed)?.fd).toBe(-1)
    for (const handle of handles.values()) expect(handle.fd).toBe(-1)
    const large = handles.get(huge)!
    const reads = await Promise.all(vi.mocked(large.read).mock.results.map(call => call.value))
    expect(reads.reduce((sum, r) => sum + r.bytesRead, 0)).toBe(cap)
  } finally {
    vi.restoreAllMocks()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('refuses ambiguous CLI name lookup before starting a resumed conversation', async () => {
  const result = await createCodexAdapter().spawnStructured({
    sessionId: 's', workspaceId: 'w', cwd: process.cwd(), resumeExternalSessionId: '--last'
  })
  expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
})
