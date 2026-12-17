import * as fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createCodexAdapter, createCodexParserState, parseCodexJsonLine } from '../../../../agent-adapters/codex-adapter/index.js'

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

describe('codex-adapter discovery robustness and boundaries', () => {
  const thread = (n: number) => '019acde0-7d05-711d-a006-' + String(n).padStart(12, '0')

  it('exits early after the first chunk when cwd mismatches or header metadata is already complete', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-codex-early-'))
    const dir = path.join(home, 'sessions', '2026', '12', '13')
    const cwd = path.join(home, 'target-project')
    const otherCwd = path.join(home, 'other-project')
    const padding = `\n${JSON.stringify({ type: 'event_msg', payload: { blob: 'x'.repeat(300 * 1024) } })}\n`
    const open = fs.promises.open
    const handles = new Map<string, fs.promises.FileHandle>()

    try {
      fs.mkdirSync(dir, { recursive: true })
      const matchedFile = path.join(dir, 'matched.jsonl')
      fs.writeFileSync(
        matchedFile,
        JSON.stringify({ type: 'session_meta', payload: { id: thread(10), cwd } }) +
          '\n' +
          JSON.stringify({ prompt: 'Quick summary prompt' }) +
          padding
      )
      const foreignFile = path.join(dir, 'foreign.jsonl')
      fs.writeFileSync(
        foreignFile,
        JSON.stringify({ type: 'session_meta', payload: { id: thread(11), cwd: otherCwd } }) +
          padding
      )
      const emptyFile = path.join(dir, 'empty.jsonl')
      fs.writeFileSync(emptyFile, '')

      vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args)
        handles.set(String(args[0]), handle)
        vi.spyOn(handle, 'read')
        return handle
      })

      const result = await createCodexAdapter().listExternalSessions!({
        cwd,
        env: { CODEX_HOME: home }
      })
      expect(result).toMatchObject({
        ok: true,
        value: [{ externalSessionId: thread(10), cwd, title: 'Quick summary prompt' }]
      })
      expect(handles.has(emptyFile)).toBe(false)
      expect(vi.mocked(handles.get(matchedFile)!.read).mock.calls.length).toBe(1)
      expect(vi.mocked(handles.get(foreignFile)!.read).mock.calls.length).toBe(1)
    } finally {
      vi.restoreAllMocks()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('supports configurable discovery limits and parses BOM, CRLF, and multi-part user prompts', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-codex-cfg-'))
    const dir = path.join(home, 'sessions', '2026', '12', '13')
    const cwd = path.join(home, 'project')

    try {
      fs.mkdirSync(dir, { recursive: true })
      const bomCrlf = path.join(dir, 'bom-crlf.jsonl')
      fs.writeFileSync(
        bomCrlf,
        '\uFEFF' +
          JSON.stringify({ type: 'session_meta', payload: { id: thread(21), cwd } }) +
          '\r\n' +
          JSON.stringify({
            type: 'response_item',
            payload: {
              role: 'user',
              content: [
                { type: 'input_image', url: 'data:image/png;base64,AAA' },
                { type: 'input_text', text: 'Inspect   multi-part\nprompt' }
              ]
            }
          }) +
          '\r\n'
      )
      fs.utimesSync(bomCrlf, 20, 20)

      const older = path.join(dir, 'older.jsonl')
      fs.writeFileSync(
        older,
        JSON.stringify({ type: 'session_meta', payload: { id: thread(22), cwd } }) +
          '\n' +
          JSON.stringify({ prompt: 'Older prompt' }) +
          '\n'
      )
      fs.utimesSync(older, 10, 10)

      const limited = await createCodexAdapter({
        discovery: { maxCandidates: 1 }
      }).listExternalSessions!({ cwd, env: { CODEX_HOME: home } })

      expect(limited).toMatchObject({
        ok: true,
        value: [{ externalSessionId: thread(21), cwd, title: 'Inspect multi-part prompt' }]
      })

      const both = await createCodexAdapter({
        discovery: { maxCandidates: 5 }
      }).listExternalSessions!({ cwd, env: { CODEX_HOME: home } })
      expect(both.ok && both.value.map((s) => s.externalSessionId)).toEqual([
        thread(21),
        thread(22)
      ])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})
