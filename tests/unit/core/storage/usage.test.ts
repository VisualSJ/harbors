import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { expect, it, onTestFinished } from 'vitest'
import type { AgentEvent, SessionRecord } from '@harbor/contracts'
import { createSqliteStorage } from '../../../../core/storage/index.js'

const session: SessionRecord = {
  sessionId: 's', workspaceId: 'ws', cwd: '/private', title: 'secret', status: 'running',
  agentMode: 'structured', agentKind: 'codex', botId: 'b', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
}
const finish: AgentEvent = {
  type: 'turn.finished', turnId: 't', outcome: 'completed',
  usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 }
}
function event(seq: number, event: AgentEvent = finish) {
  return { sessionId: 's', workspaceId: 'ws', timestampMs: 1000, seq, event }
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-usage-'))
  const file = join(dir, 'state.db')
  let store = createSqliteStorage(file)
  const raw = new DatabaseSync(file)
  onTestFinished(() => {
    store.close()
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.upsertSession(session)
  return { store, raw, reopen() {
    store.close()
    store = createSqliteStorage(file)
    return store
  } }
}
it('retains usage without content after archive, restore, deletion and restart', () => {
  const { store, raw, reopen } = setup()
  store.upsertSession({ ...session, management: 'archived' })
  store.upsertSession({ ...session, management: 'active' })
  store.commitAgentEvent(event(1))
  expect(() => store.commitAgentEvent(event(1))).toThrow()
  store.appendAgentEvent(event(2, { type: 'turn.finished', turnId: 'other', outcome: 'failed', errorMessage: 'secret' }))
  store.upsertSession({ ...session, management: 'archived' })
  store.deleteSession('s')
  store.appendAgentEvent(event(3))
  expect(raw.prepare('SELECT * FROM agent_events').all()).toEqual([])
  for (const table of ['usage_sessions', 'usage_turns']) {
    expect(JSON.stringify(raw.prepare('SELECT * FROM ' + table).all())).not.toMatch(/secret|private/)
  }
  expect(reopen().usageSummary()).toEqual({
    sessions: 1, turns: 2, unknownTurns: 1, activeDaysUtc: 1, inputTokens: 10,
    outputTokens: 5, cacheReadTokens: 3, backfilling: false, deferredSessions: 0
  })
})

function legacy() {
  const db = setup()
  db.store.upsertSession({ ...session, sessionId: 'empty', management: 'archived' })
  db.store.close()
  db.raw.exec(`DROP TABLE usage_sessions; DROP TABLE usage_turns;
    WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<260)
    INSERT INTO agent_events SELECT 's', x, 1, 'ws', CASE
      WHEN x=1 THEN '{"type":"config.updated","options":[{"id":"model","name":"Model","type":"select","currentValue":"alpha","options":[]}]}'
      WHEN x=2 OR x=260 THEN '${JSON.stringify(finish)}'
      WHEN x=129 THEN '{"type":"session.status","status":"dormant","agentSwitch":{"from":"codex","to":"claude"}}'
      ELSE '{invalid' END FROM n;`)
  return db
}
it('resumes partial batches, including concurrent appends and model switches', async () => {
  const { reopen, raw } = legacy()
  const first = reopen()
  expect(first.usageSummary()).toMatchObject({ sessions: 2, turns: 0, backfilling: true })
  await setImmediate()
  expect(first.usageSummary().turns).toBe(1)
  const next = reopen()
  next.commitAgentEvent(event(261))
  for (let i = 0; i < 5 && next.usageSummary().backfilling; i++) await setImmediate()
  expect(raw.prepare('SELECT agent_kind, model FROM usage_turns ORDER BY seq').all()).toEqual([
    { agent_kind: 'codex', model: 'alpha' }, { agent_kind: 'claude', model: null }, { agent_kind: 'claude', model: null }
  ])
  expect(reopen().usageSummary()).toMatchObject({ sessions: 2, turns: 3, inputTokens: 30, backfilling: false })
})
it('finishes pending batches before deletion and rolls back facts on failed writes', () => {
  const { reopen, raw } = legacy()
  const store = reopen()
  store.upsertSession({ ...session, management: 'archived' })
  raw.exec("CREATE TRIGGER fail BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'blocked'); END")
  expect(() => store.deleteSession('s')).toThrow('blocked')
  expect(store.usageSummary().turns).toBe(0)
  raw.exec('DROP TRIGGER fail')
  store.deleteSession('s')
  expect(reopen().usageSummary()).toMatchObject({ sessions: 2, turns: 2, inputTokens: 20 })
})
