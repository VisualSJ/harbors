import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runAgentCommand } from '../../cli/cmd-agent/index.js'
import { createSqliteStorage } from '../../core/storage/index.js'
import { startHarborDaemon } from '../../server/index.js'

it('streams CLI events across pages, preserving --after, --limit and cross-session order', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-events-'))
  try {
    await mkdir(join(harborHome, 'data'))
    const db = createSqliteStorage(join(harborHome, 'data', 'state.db'))
    try {
      for (const [offset, sessionId] of ['one', 'two'].entries()) {
        db.upsertSession({
          sessionId, workspaceId: 'test', cwd: harborHome, title: sessionId,
          agentMode: 'structured', agentKind: 'mock', status: 'exited', cols: 80, rows: 24,
          runtimeState: 'exited', createdAtMs: 1, updatedAtMs: 1
        })
        for (let seq = 1; seq <= 520; seq++) {
          db.appendAgentEvent({
            sessionId, seq, workspaceId: 'test', timestampMs: seq * 2 + offset,
            event: { type: 'session.status', status: 'exited' }
          })
        }
      }
    } finally {
      db.close()
    }
    const daemon = await startHarborDaemon({ harborHome, wsHost: '127.0.0.1', wsPort: 0 })
    try {
      for (const session of ['one', 'all']) {
        const stamps: number[] = []
        const result = await runAgentCommand({
          subcommand: 'events', positionals: [], json: true, harborHome,
          flags: { session, after: '10', limit: '509' },
          stdout: line => stamps.push(JSON.parse(line).timestampMs)
        })
        expect(result.exitCode).toBe(0)
        expect(stamps).toEqual(Array.from({ length: 509 }, (_, i) => 22 + i * (session === 'one' ? 2 : 1)))
      }
    } finally {
      await daemon.shutdown()
    }
  } finally {
    await rm(harborHome, { recursive: true, force: true })
  }
}, 15000)
