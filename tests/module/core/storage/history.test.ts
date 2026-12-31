import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import type { AgentEvent, AgentEventEnvelope, ISessionStorage, SessionRecord } from '@harbor/contracts'
import { createSqliteStorage } from '../../../../core/storage/index.js'

const session: SessionRecord = {
  sessionId: 'test', workspaceId: 'ws', cwd: '/unused', title: 'test', status: 'running',
  agentMode: 'structured', agentKind: 'generic', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
}
const idle: AgentEvent = { type: 'session.status', status: 'idle' }
function envelope(seq: number, event: AgentEvent = idle): AgentEventEnvelope {
  return { sessionId: session.sessionId, workspaceId: 'ws', timestampMs: 1234, seq, event }
}
function delta(turnId: string, text = 'chunk'): AgentEvent {
  return { type: 'message.delta', turnId, messageId: 'm', role: 'assistant', delta: text }
}

function withDatabase(run: (storage: ISessionStorage, raw: DatabaseSync, file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-history-'))
  const file = join(dir, 'test.db')
  const storage = createSqliteStorage(file)
  const raw = new DatabaseSync(file)
  try {
    storage.upsertSession(session)
    run(storage, raw, file)
  } finally {
    raw.close()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

it('lazily indexes a legacy suffix only for the queried session, retaining progress across restarts', () => {
  withDatabase((original, raw, file) => {
    original.upsertSession({ ...session, sessionId: 'other' })
    original.close()
    raw.exec(`
      DROP TABLE agent_event_types;
      DROP TABLE agent_event_suffix;
      WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 350)
      INSERT INTO agent_events SELECT 'test', x, 1234, 'ws',
        CASE WHEN x IN (5, 340) THEN '{"type":"config.updated","options":[]}'
          WHEN x = 342 THEN '{"type":"config.updated","options":[null]}'
          WHEN x = 350 THEN '{bad'
          ELSE '{"type":"session.status","status":"idle"}' END FROM n;
      INSERT INTO agent_events VALUES ('other', 1, 1, 'ws', '{"type":"config.updated","options":[]}');
    `)
    const count = () => raw.prepare('SELECT count(*) AS n FROM agent_event_types').get()!.n
    const first = createSqliteStorage(file)
    try {
      expect(first.lastAgentSeq('test')).toBe(350)
      expect(first.latestAgentEvent('test')).toBeUndefined()
      expect(first.readAgentHistory('test', { limit: 2 }).fromSeq).toBe(349)
      expect(count()).toBe(0)
      expect(first.latestAgentEvent('test', 'config.updated')?.seq).toBe(340)
      expect(count()).toBeGreaterThan(0)
      expect(count()).toBeLessThanOrEqual(128)
    } finally {
      first.close()
    }
    const reopened = createSqliteStorage(file)
    try {
      const initial = count()
      expect(reopened.latestAgentEvent('test', 'session.status')?.seq).toBe(349)
      expect(count()).toBe(initial)
      expect(reopened.latestAgentEvent('test', 'config.updated', 100)?.seq).toBe(5)
      expect(raw.prepare("SELECT * FROM agent_event_types WHERE session_id = 'other'").get()).toBeUndefined()
      reopened.commitAgentEvent(envelope(351))
      expect(reopened.latestAgentEvent('test')?.seq).toBe(351)
      expect(reopened.latestAgentEvent('test', 'session.status', 350)?.seq).toBe(349)
      expect(raw.prepare('SELECT event_json FROM agent_events WHERE seq = 350').get()?.event_json).toBe('{bad')
    } finally {
      reopened.close()
    }
  })
})

it('skips bad rows and gaps without crossing session boundaries, losing raw data or stalling a cursor', () => {
  withDatabase((storage, raw) => {
    storage.upsertSession({ ...session, sessionId: 'other' })
    storage.appendAgentEvent({ ...envelope(1), sessionId: 'other' })
    const insert = raw.prepare("INSERT INTO agent_events VALUES ('test', ?, 1234, 'ws', ?)")
    insert.run(1, JSON.stringify(idle))
    insert.run(2, '{bad')
    insert.run(3, JSON.stringify({ type: 'message.delta', delta: 12 }))
    insert.run(10, JSON.stringify(delta('huge', '文'.repeat(700_000))))
    insert.run(11, JSON.stringify(idle))
    const page = storage.readAgentHistory('test', {})
    expect(page).toMatchObject({
      fromSeq: 1, toSeq: 11, throughSeq: 11, hasOlder: false, hasNewer: false,
      events: [envelope(1), envelope(11)],
      gaps: [
        { fromSeq: 2, toSeq: 3, reason: 'invalid' },
        { fromSeq: 4, toSeq: 9, reason: 'missing' },
        { fromSeq: 10, toSeq: 10, reason: 'oversized' }
      ]
    })
    const onlyGap = storage.readAgentHistory('test', { afterSeq: 3, limit: 1 })
    expect(onlyGap).toMatchObject({ events: [], fromSeq: 4, toSeq: 9, hasNewer: true })
    const oversized = storage.readAgentHistory('test', { afterSeq: onlyGap.toSeq, maxBytes: 16_000_000, limit: 1 })
    expect(oversized).toMatchObject({ gaps: [{ reason: 'oversized' }], fromSeq: 10, toSeq: 10 })
    expect(storage.readAgentHistory('test', { afterSeq: oversized.toSeq }).events).toEqual([envelope(11)])
    expect(storage.readAgentHistory('test', { beforeSeq: 10, limit: 1 })).toMatchObject({ fromSeq: 4, toSeq: 9 })
    expect(storage.listAgentEvents('test')).toEqual(page.events)
    expect(storage.readAgentHistory('other', {}).events).toEqual([{ ...envelope(1), sessionId: 'other' }])
    expect(raw.prepare('SELECT octet_length(event_json) AS n FROM agent_events WHERE seq = 10').get()?.n)
      .toBeGreaterThan(2 * 1024 * 1024)
  })
})

it('keeps turns together where possible and splits oversized turns in either direction under one snapshot', () => {
  withDatabase(storage => {
    let seq = 0
    function turn(turnId: string, chunks: number) {
      storage.commitAgentEvent(envelope(++seq, { type: 'turn.started', turnId }))
      for (let i = 0; i < chunks; i++) storage.commitAgentEvent(envelope(++seq, delta(turnId)))
      storage.commitAgentEvent(envelope(++seq, { type: 'turn.finished', turnId, outcome: 'completed' }))
    }
    turn('a', 1)
    turn('b', 5)
    turn('c', 1)
    const read = storage.readAgentHistory
    expect(storage.latestAgentEvent('test', 'turn.started')?.seq).toBe(11)
    const newest = read('test', { limit: 4 })
    expect(newest).toMatchObject({ fromSeq: 11, toSeq: 13, partialStart: false, partialEnd: false })
    turn('d', 1)
    const opts = { throughSeq: newest.throughSeq, limit: 4 }
    const middle = read('test', { ...opts, beforeSeq: newest.fromSeq })
    expect(middle).toMatchObject({ fromSeq: 7, toSeq: 10, partialStart: true, partialEnd: false })
    const early = read('test', { ...opts, beforeSeq: middle.fromSeq })
    expect(early).toMatchObject({ fromSeq: 4, toSeq: 6, partialStart: false, partialEnd: true })
    expect(read('test', { ...opts, afterSeq: 0 })).toMatchObject({ fromSeq: 1, toSeq: 3 })
    expect(read('test', { ...opts, afterSeq: 3 })).toMatchObject({ fromSeq: 4, toSeq: 7, partialEnd: true })
    expect(read('test', { ...opts, afterSeq: 7 })).toMatchObject({ fromSeq: 8, toSeq: 10, partialStart: true })
    expect(read('test', { ...opts, afterSeq: 10 })).toMatchObject({ toSeq: 13, hasNewer: false })
    expect(read('test', { ...opts, afterSeq: 13 })).toMatchObject({ fromSeq: 0, toSeq: 0, events: [] })
    expect(read('test', { afterSeq: 13 }).events.map(e => e.seq)).toEqual([14, 15, 16])
  })
})

it('applies default and hard page limits, including UTF-8 bytes and invalid bounds', () => {
  withDatabase((storage, raw) => {
    raw.exec(`
      WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 512)
      INSERT INTO agent_events SELECT 'test', x, 1234, 'ws', '{"type":"session.status","status":"idle"}' FROM n
    `)
    const read = storage.readAgentHistory
    expect(read('test', {}).events).toHaveLength(160)
    expect(read('test', { limit: 5000 }).events).toHaveLength(500)
    expect(() => read('test', { afterSeq: 0, beforeSeq: 3 })).toThrow()
    expect(() => read('test', { maxBytes: -1 })).toThrow()
    for (let i = 513; i <= 516; i++) storage.appendAgentEvent(envelope(i, delta('turn', '文'.repeat(80_000))))
    const page = read('test', {})
    expect(page.events).toHaveLength(2)
    expect(Buffer.byteLength(JSON.stringify(page.events))).toBeLessThanOrEqual(512 * 1024)
    expect(read('test', { maxBytes: 100, limit: 1 })).toMatchObject({
      events: [], gaps: [{ reason: 'oversized' }], toSeq: 516
    })
  })
})

it('rolls back the event, index and session on write failure, then reuses the uncommitted sequence', () => {
  withDatabase((storage, raw) => {
    const commit = storage.commitAgentEvent
    const updated: SessionRecord = { ...session, status: 'idle' }
    raw.exec("CREATE TRIGGER failed BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'write failure'); END")
    expect(() => commit(envelope(1), updated)).toThrow('write failure')
    expect(storage.getSession('test')?.status).toBe('running')
    expect(storage.lastAgentSeq('test')).toBe(0)
    expect(raw.prepare('SELECT * FROM agent_event_types').get()).toBeUndefined()
    expect(raw.prepare('SELECT * FROM agent_event_suffix').get()).toBeUndefined()
    raw.exec('DROP TRIGGER failed; CREATE TRIGGER skipped BEFORE INSERT ON agent_events BEGIN SELECT RAISE(IGNORE); END')
    expect(() => commit(envelope(1), updated)).toThrow()
    expect(storage.getSession('test')?.status).toBe('running')
    raw.exec('DROP TRIGGER skipped')
    expect(() => commit({ ...envelope(1), workspaceId: 'other' })).toThrow()
    expect(() => commit(envelope(2))).toThrow()
    commit(envelope(1), updated)
    expect(storage.getSession('test')?.status).toBe('idle')
    expect(() => commit(envelope(1))).toThrow()
    storage.upsertSession({ ...updated, management: 'archived' })
    expect(() => commit(envelope(2), updated)).toThrow()
    expect(storage.readAgentHistory('test', {}).events).toEqual([envelope(1)])
    storage.deleteSession('test')
    expect(() => commit(envelope(1), updated)).toThrow()
    expect(storage.getSession('test')).toBeUndefined()
    expect(raw.prepare('SELECT * FROM agent_event_types').get()).toBeUndefined()
    expect(raw.prepare('SELECT * FROM agent_event_suffix').get()).toBeUndefined()
  })
})

it('binds session, byte budget and sequence bounds across paged and single-row history reads', () => {
  withDatabase(storage => {
    for (let seq = 1; seq <= 4; seq++) storage.appendAgentEvent(envelope(seq))
    const expected = [envelope(2), envelope(3)]
    expect(storage.readAgentHistory('test', { afterSeq: 1, throughSeq: 3, maxBytes: 1024 }).events)
      .toEqual(expected)
    expect(storage.readAgentHistory('test', { beforeSeq: 4, limit: 2 }).events).toEqual(expected)
    expect(storage.latestAgentEvent('test', undefined, 2)).toEqual(envelope(2))
    expect(storage.latestAgentEvent("test", "turn.finished")).toBeUndefined()
    expect(storage.listAgentEvents('test', 3)).toEqual([envelope(4)])
    expect(storage.readAgentHistory('test', { afterSeq: 2, throughSeq: 3, maxBytes: 1 }).gaps)
      .toEqual([{ fromSeq: 3, toSeq: 3, reason: 'oversized' }])
  })
})

it('retains dynamic command choices and reports malformed command records as gaps', () => {
  withDatabase(storage => {
    const commands = envelope(1, { type: 'commands.updated', commands: [
      { name: 'review', trigger: '/', kind: 'command', source: 'protocol' }
    ] })
    storage.appendAgentEvent(commands)
    storage.appendAgentEvent(envelope(2, { type: 'commands.updated', commands: [{}] } as unknown as AgentEvent))
    expect(storage.latestAgentEvent('test', 'commands.updated', 1)).toEqual(commands)
    expect(storage.readAgentHistory('test', {})).toMatchObject({
      events: [commands], gaps: [{ fromSeq: 2, toSeq: 2 }]
    })
  })
})

it('recovers commands and config around legacy events and unknown or transient rows', () => {
  withDatabase((storage, raw) => {
    const insert = raw.prepare("INSERT INTO agent_events VALUES ('test', ?, 1234, 'ws', ?)")
    const rows = [
      { type: 'turn.started', turnId: 'legacy' },
      { type: 'approval.requested', requestId: 'r', action: 'read', title: 'Read', detail: {} },
      { type: 'commands.updated', commands: [{ name: 'help', trigger: '/', kind: 'command' }] },
      { type: 'future.event' },
      { type: 'config.updated', options: [{ id: 'm', name: 'Model', type: 'select', currentValue: 'a', options: [] }] },
      { type: 'quota.updated', snapshot: {} }
    ]
    rows.forEach((row, i) => insert.run(i + 1, JSON.stringify(row)))
    expect(storage.latestAgentEvent('test', 'commands.updated')?.event).toEqual(rows[2])
    expect(storage.latestAgentEvent('test', 'config.updated')?.event).toEqual(rows[4])
    expect(storage.latestAgentEvent('test', 'config.updated', 4)).toBeUndefined()
    const page = storage.readAgentHistory('test', { limit: 10 })
    expect(page.events.map(item => item.seq)).toEqual([1, 2, 3, 5])
    expect(page.gaps).toHaveLength(2)
  })
})

it('salvages oversized turn.started prompts within maxBytes without breaking strict validation or tiny-budget gap contracts', () => {
  withDatabase((storage, raw) => {
    const insert = raw.prepare("INSERT INTO agent_events VALUES ('test', ?, 1234, 'ws', ?)")
    const validAtt = {
      id: 'att_valid_1',
      name: 'shot.png',
      mimeType: 'image/png',
      size: 2048,
      kind: 'image'
    }
    insert.run(
      1,
      JSON.stringify({
        type: 'turn.started',
        turnId: 't-normal',
        clientMessageId: 'cm-1',
        userPrompt: '第一轮消息',
        attachments: [validAtt]
      })
    )
    // Oversized >512 KiB prompt containing UTF-16 surrogate pairs (emoji + CJK) + valid attachment
    insert.run(
      2,
      JSON.stringify({
        type: 'turn.started',
        turnId: 't-huge-prompt',
        clientMessageId: 'cm-huge',
        userPrompt: '🚀文'.repeat(160_000),
        attachments: [validAtt]
      })
    )

    // Default 512 KiB tail read salvages row 2 to fit within 512 KiB (hasOlder: true for row 1)
    const newestPage = storage.readAgentHistory('test', {})
    expect(newestPage.gaps).toEqual([])
    expect(newestPage.hasOlder).toBe(true)
    expect(newestPage.events).toHaveLength(1)
    const hugeEvent = newestPage.events[0]?.event
    expect(hugeEvent?.type).toBe('turn.started')
    if (hugeEvent?.type === 'turn.started') {
      expect(hugeEvent.clientMessageId).toBe('cm-huge')
      expect(hugeEvent.attachments).toEqual([validAtt])
      expect(hugeEvent.userPrompt?.endsWith('…[内容过长已截断]')).toBe(true)
      expect(hugeEvent.userPrompt?.startsWith('🚀文')).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(newestPage.events[0]))).toBeLessThanOrEqual(512 * 1024)
    }

    const olderPage = storage.readAgentHistory('test', { beforeSeq: newestPage.fromSeq })
    expect(olderPage.gaps).toEqual([])
    expect(olderPage.events).toHaveLength(1)
    expect(olderPage.events[0]?.event).toEqual({
      type: 'turn.started',
      turnId: 't-normal',
      clientMessageId: 'cm-1',
      userPrompt: '第一轮消息',
      attachments: [validAtt]
    })

    // With full 2 MiB budget, row 2 is returned intact without truncation!
    const fullBudgetPage = storage.readAgentHistory('test', {
      afterSeq: 1,
      limit: 1,
      maxBytes: 2 * 1024 * 1024
    })
    expect(fullBudgetPage.gaps).toEqual([])
    expect(
      fullBudgetPage.events[0]?.event.type === 'turn.started' &&
        fullBudgetPage.events[0].event.userPrompt?.length
    ).toBe('🚀文'.length * 160_000)

    // Tiny impossible budget (maxBytes: 80) still reports oversized gap per storage contract
    expect(storage.readAgentHistory('test', { afterSeq: 1, limit: 1, maxBytes: 80 })).toMatchObject({
      events: [],
      gaps: [{ fromSeq: 2, toSeq: 2, reason: 'oversized' }]
    })
  })
})
