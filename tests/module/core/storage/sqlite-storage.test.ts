import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEventEnvelope, BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { createSqliteStorage } from '../../../../core/storage/index.js'

describe('sqlite storage round-trip invariants', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('round-trips workspaces, sessions, and agent events with afterSeq filtering', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-storage-test-'))
    tempDirs.push(tmpDir)
    const dbPath = path.join(tmpDir, 'state.db')

    const storage = createSqliteStorage(dbPath)
    try {
      const ws: WorkspaceInfo = {
        workspaceId: 'ws_1',
        repoPath: '/tmp/repo',
        path: '/tmp/worktrees/repo/feat-1',
        name: 'feat-1',
        branch: 'harbor/feat-1',
        isMainWorktree: false,
        createdAtMs: 1000
      }
      storage.upsertWorkspace(ws)
      expect(storage.getWorkspace('ws_1')).toEqual(ws)
      expect(storage.listWorkspaces()).toEqual([ws])

      const session: SessionRecord = {
        sessionId: 'sess_1',
        workspaceId: 'ws_1',
        cwd: ws.path,
        title: 'Claude',
        sessionKind: 'agent',
        runtimeKind: 'structured',
        runtimeState: 'online',
        management: 'active',
        agentMode: 'structured',
        agentKind: 'claude',
        status: 'running',
        externalSessionId: 'claude-ext-1',
        resumable: true,
        botId: null,
        createdByBotId: 'bot_alpha',
        createdBySessionId: 'parent',
        cols: 120,
        rows: 36,
        createdAtMs: 1100,
        updatedAtMs: 1200
      }
      storage.upsertSession(session)
      expect(storage.getSession('sess_1')).toEqual(session)
      expect(storage.listSessions()).toEqual([session])

      const bot: BotRecord = {
        botId: 'bot_alpha',
        name: 'Alpha Steward',
        purpose: 'Retain repo conventions and coordinate sessions',
        agentKind: 'antigravity',
        homePath: path.join(tmpDir, 'bots/bot_alpha'),
        createdAtMs: 1050,
        updatedAtMs: 1050
      }
      storage.upsertBot?.(bot)
      expect(storage.getBot?.('bot_alpha')).toEqual(bot)
      expect(storage.listBots?.()).toEqual([bot])
      storage.deleteBot?.('bot_alpha')
      expect(storage.getBot?.('bot_alpha')).toBeUndefined()

      const events: AgentEventEnvelope[] = [
        {
          seq: 1,
          timestampMs: 1201,
          sessionId: 'sess_1',
          workspaceId: 'ws_1',
          event: {
            type: 'agent.detected',
            agentKind: 'claude',
            mode: 'structured',
            confidence: 1,
            detectedBy: 'adapter'
          }
        },
        {
          seq: 2,
          timestampMs: 1202,
          sessionId: 'sess_1',
          workspaceId: 'ws_1',
          event: {
            type: 'turn.started',
            turnId: 'turn_1',
            userPrompt: 'Fix bug'
          }
        },
        {
          seq: 3,
          timestampMs: 1203,
          sessionId: 'sess_1',
          workspaceId: 'ws_1',
          event: {
            type: 'turn.finished',
            turnId: 'turn_1',
            outcome: 'completed'
          }
        }
      ]
      for (const envelope of events) {
        storage.appendAgentEvent(envelope)
      }

      expect(storage.listAgentEvents('sess_1')).toEqual(events)
      expect(storage.listAgentEvents('sess_1', 1)).toEqual(events.slice(1))
      expect(storage.listAgentEvents('sess_1', 3)).toEqual([])

      expect(() => storage.deleteSession('sess_1')).toThrow('active session')
      expect(storage.listAgentEvents('sess_1')).toEqual(events)
      storage.upsertSession({ ...session, management: 'archived' })
      storage.deleteSession('sess_1')
      expect(storage.getSession('sess_1')).toBeUndefined()
      expect(storage.listAgentEvents('sess_1')).toEqual([])

      storage.deleteWorkspace('ws_1')
      expect(storage.getWorkspace('ws_1')).toBeUndefined()
    } finally {
      storage.close()
    }
  })

  it('migrates legacy pre-ADR-0004 sessions table smoothly via ALTER TABLE without data loss', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-storage-migrate-'))
    tempDirs.push(tmpDir)
    const dbPath = path.join(tmpDir, 'legacy.db')

    const legacyDb = new DatabaseSync(dbPath)
    legacyDb.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        agent_mode TEXT NOT NULL,
        agent_kind TEXT,
        status TEXT NOT NULL,
        cols INTEGER NOT NULL,
        rows INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      INSERT INTO sessions VALUES (
        'sess_legacy', 'ws_1', '/tmp/ws', 'Legacy Agent', 'structured', 'antigravity', 'idle', 120, 36, 1000, 1000
      );
      INSERT INTO sessions VALUES (
        'sess_pty', 'ws_1', '/tmp/ws', 'Shell', 'pty', 'claude', 'exited', 80, 24, 1000, 1000
      );
      CREATE TABLE agent_events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, timestamp_ms INTEGER NOT NULL,
        workspace_id TEXT NOT NULL, event_json TEXT NOT NULL, PRIMARY KEY (session_id, seq)
      );
      INSERT INTO agent_events VALUES (
        'sess_legacy', 8, 1001, 'ws_1', '{"type":"turn.finished","turnId":"t8","outcome":"completed"}'
      );
    `)
    legacyDb.close()

    const storage = createSqliteStorage(dbPath)
    try {
      const loaded = storage.getSession('sess_legacy')
      expect(loaded).toMatchObject({
        sessionKind: 'agent', runtimeKind: 'structured', runtimeState: 'online', management: 'active'
      })
      expect(storage.getSession('sess_pty')).toMatchObject({
        sessionKind: 'terminal', runtimeKind: 'pty', runtimeState: 'exited', management: 'active',
        agentMode: 'pty', agentKind: 'claude', cols: 80, rows: 24
      })
      expect(loaded?.externalSessionId).toBeNull()
      expect(loaded?.resumable).toBe(false)
      expect(loaded?.botId).toBeNull()
      expect(loaded?.createdByBotId).toBeNull()
      expect(loaded?.createdBySessionId).toBeNull()

      storage.upsertSession({
        ...loaded!,
        externalSessionId: 'agy-uuid-999',
        resumable: true,
        management: 'archived',
        runtimeState: 'dormant',
        status: 'dormant'
      })
    } finally {
      storage.close()
    }

    const reopened = createSqliteStorage(dbPath)
    try {
      expect(reopened.getSession('sess_legacy')).toMatchObject({
        sessionKind: 'agent', runtimeKind: 'structured', runtimeState: 'dormant', management: 'archived',
        externalSessionId: 'agy-uuid-999',
        resumable: true,
        status: 'dormant'
      })
      expect(reopened.listAgentEvents('sess_legacy')).toEqual([{
        sessionId: 'sess_legacy', workspaceId: 'ws_1', seq: 8, timestampMs: 1001,
        event: { type: 'turn.finished', turnId: 't8', outcome: 'completed' }
      }])
    } finally {
      reopened.close()
    }
  })

  const main: SessionRecord = {
    sessionId: 'main', workspaceId: 'bots', cwd: '/bots', title: 'Bot',
    sessionKind: 'agent', runtimeKind: 'structured', runtimeState: 'dormant',
    management: 'active', agentMode: 'structured', agentKind: 'claude',
    externalSessionId: 'ext', resumable: true, botId: 'bot', status: 'dormant',
    cols: 120, rows: 36, createdAtMs: 1000, updatedAtMs: 1001
  }
  const child: SessionRecord = {
    ...main, sessionId: 'child', workspaceId: 'project', createdByBotId: 'bot', botId: null,
    runtimeKind: 'pty', runtimeState: 'stopped', agentMode: 'pty', status: 'exited',
    externalSessionId: null, resumable: false
  }
  const history: AgentEventEnvelope = {
    sessionId: 'main', workspaceId: 'bots', seq: 1, timestampMs: 1000,
    event: { type: 'turn.finished', turnId: 'turn_1', outcome: 'completed' }
  }

  it('rolls back a failed upgrade and retries without losing legacy Bot and resume metadata', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-storage-upgrade-'))
    tempDirs.push(dir)
    const dbPath = path.join(dir, 'state.db')
    const legacy = new DatabaseSync(dbPath)
    try {
      legacy.exec(`
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY, workspace_id TEXT, cwd TEXT, title TEXT, agent_mode TEXT,
          agent_kind TEXT, status TEXT, external_session_id TEXT, resumable INTEGER, bot_id TEXT,
          created_by_bot_id TEXT, cols INTEGER, rows INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER
        );
        INSERT INTO sessions VALUES (
          'child', 'ws', '/tmp/ws', 'Task', 'structured', 'claude', 'dormant',
          'external-id', 1, NULL, 'bot', 80, 24, 1010, 2000
        );
        CREATE TRIGGER interrupt_upgrade BEFORE UPDATE ON sessions
          BEGIN SELECT RAISE(ABORT, 'migration failure'); END
      `)
      expect(() => createSqliteStorage(dbPath)).toThrow('migration failure')
      expect(legacy.prepare('PRAGMA table_info(sessions)').all().map(row => row.name)).not.toContain('session_kind')
      legacy.exec('DROP TRIGGER interrupt_upgrade')
    } finally {
      legacy.close()
    }
    const storage = createSqliteStorage(dbPath)
    try {
      expect(storage.getSession('child')).toMatchObject({
        sessionKind: 'agent', runtimeKind: 'structured', management: 'active', runtimeState: 'dormant',
        createdByBotId: 'bot', externalSessionId: 'external-id', resumable: true, updatedAtMs: 2000
      })
    } finally {
      storage.close()
    }
  })

  it('keeps PTY purpose stable through new probes and rejects events for another workspace', () => {
    const storage = createSqliteStorage(':memory:')
    try {
      storage.upsertSession(child)
      storage.upsertSession({ ...child, sessionKind: undefined, agentKind: 'codex' })
      expect(storage.getSession('child')).toMatchObject({
        sessionKind: 'agent', runtimeKind: 'pty', runtimeState: 'stopped', agentKind: 'codex'
      })
      storage.appendAgentEvent({ ...history, sessionId: 'child' })
      expect(storage.listAgentEvents('child')).toEqual([])
    } finally {
      storage.close()
    }
  })

  it('rolls back history on delete failure, isolates sibling sessions and drops late events', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-storage-delete-'))
    tempDirs.push(dir)
    const dbPath = path.join(dir, 'state.db')
    const storage = createSqliteStorage(dbPath)
    const fault = new DatabaseSync(dbPath)
    const sibling = { ...main, sessionId: 'sibling', botId: null }
    const siblingEvent = { ...history, sessionId: sibling.sessionId }
    try {
      storage.upsertSession(main)
      storage.upsertSession(sibling)
      storage.appendAgentEvent(history)
      storage.appendAgentEvent(siblingEvent)
      storage.upsertSession({ ...main, management: 'archived' })
      storage.appendAgentEvent({ ...history, seq: 2 })
      expect(storage.listAgentEvents('main')).toEqual([history])
      fault.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON sessions
        BEGIN SELECT RAISE(ABORT, 'delete failure'); END`)
      expect(() => storage.deleteSession('main')).toThrow('delete failure')
      expect(storage.getSession('main')?.management).toBe('archived')
      expect(storage.listAgentEvents('main')).toEqual([history])
      fault.exec('DROP TRIGGER fail_delete')
      storage.deleteSession('main')
      storage.appendAgentEvent({ ...history, seq: 3 })
      expect(storage.getSession('main')).toBeUndefined()
      expect(storage.listAgentEvents('main')).toEqual([])
      storage.deleteSession('main')
      expect(storage.getSession('sibling')).toMatchObject(sibling)
      expect(storage.listAgentEvents('sibling')).toEqual([siblingEvent])
    } finally {
      fault.close()
      storage.close()
    }
  })

  it('migrates a legacy main chat in place and preserves its history, owner and external ID', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-storage-bot-'))
    tempDirs.push(dir)
    const file = path.join(dir, 'state.db')
    const old = createSqliteStorage(file)
    const bot: BotRecord = {
      botId: 'bot', name: 'Bot', purpose: 'Testing', agentKind: 'claude',
      homePath: '/bots', createdAtMs: 1000, updatedAtMs: 1000
    }
    old.upsertSession({...main, botId:null})
    old.upsertSession(child)
    old.appendAgentEvent(history)
    old.upsertBot!(bot)
    old.close()
    const db = new DatabaseSync(file)
    db.exec(`ALTER TABLE bots ADD COLUMN main_session_id TEXT NOT NULL DEFAULT 'main';
      CREATE INDEX idx_bots_main_session_id ON bots(main_session_id)`)
    db.close()
    for (let i=0; i<2; i++) {
      const storage = createSqliteStorage(file)
      try {
        expect(storage.getBot!('bot')).toEqual(bot)
        expect(storage.getSession('main')).toMatchObject(main)
        expect(storage.listAgentEvents('main')).toEqual([history])
        expect(storage.getSession('child')).toMatchObject(child)
        storage.upsertSession({...main, management:'archived'})
        storage.upsertSession(main)
      } finally {
        storage.close()
      }
    }
  })
})

it('retains two-tier defaults across restart, ignores legacy scopes, and clears removed Bots', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-defaults-'))
  const file = path.join(dir, 'settings.db')
  let storage = createSqliteStorage(file)
  try {
    for (const scope of ['global', 'bot'] as const) {
      const row = { scope, id: scope === 'global' ? '' : 'shared', version: 0, values: { agent: 'codex' } }
      expect(storage.defaults.save(row)).toBe(true)
      expect(storage.defaults.save(row)).toBe(false)
    }
    storage.close()
    // Simulate legacy workspace/worker rows existing in SQLite from an older schema.
    const raw = new DatabaseSync(file)
    try {
      raw.prepare('INSERT INTO run_defaults(scope,id,version,data) VALUES (?,?,?,?)')
        .run('workspace', 'shared', 1, '{"agent":"claude"}')
      raw.prepare('INSERT INTO run_defaults(scope,id,version,data) VALUES (?,?,?,?)')
        .run('worker', 'shared', 1, '{"agent":"claude"}')
    } finally {
      raw.close()
    }
    storage = createSqliteStorage(file)
    expect(storage.defaults.list()).toHaveLength(2)
    expect(storage.defaults.list()).toEqual(expect.arrayContaining([
      { scope: 'global', id: '', values: { agent: 'codex' }, version: 1 },
      { scope: 'bot', id: 'shared', values: { agent: 'codex' }, version: 1 }
    ]))
    storage.deleteBot!('shared')
    expect(storage.defaults.list()).toEqual([{ scope: 'global', id: '', values: { agent: 'codex' }, version: 1 }])
  } finally {
    storage.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

it('losslessly migrates legacy single-slot global defaults, legacy Bot rows, and bots.safety_mode/worker_safety_mode columns idempotently', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-legacy-mig-'))
  const file = path.join(dir, 'legacy.db')
  try {
    // 1. Seed a schema matching pre-PR2 databases (with bots.safety_mode, bots.worker_safety_mode, single-slot global row, and redundant CreateBotModal rows)
    const seed = createSqliteStorage(file)
    seed.close()

    const raw = new DatabaseSync(file)
    try {
      raw.exec(`
        ALTER TABLE bots ADD COLUMN safety_mode TEXT NOT NULL DEFAULT 'default';
        ALTER TABLE bots ADD COLUMN worker_safety_mode TEXT NOT NULL DEFAULT 'bypass';
      `)
      const insertBot = raw.prepare(`
        INSERT INTO bots(bot_id, name, purpose, agent_kind, home_path, created_at_ms, updated_at_ms, safety_mode, worker_safety_mode)
        VALUES (?, ?, ?, ?, ?, 1000, 1000, ?, 'bypass')
      `)
      // Redundant row created by old CreateBotModal (version 1, only {"agent":"claude"}, default safety)
      insertBot.run('bot_redundant', 'Redundant', '', 'claude', '/tmp/b1', 'default')
      // Bot switched engine in old settings (agent='codex' in run_defaults while bots.agent_kind='claude', plus bots.safety_mode='bypass' and model='o3')
      insertBot.run('bot_switched', 'Switched', '', 'claude', '/tmp/b2', 'bypass')
      // Legacy 'compat' safety_mode on Antigravity -> must normalize to 'auto'
      insertBot.run('bot_compat_agy', 'Compat AGY', '', 'antigravity', '/tmp/b3', 'compat')
      // Legacy 'compat' safety_mode on Claude -> normalizes to 'default' (omitted as clean default)
      insertBot.run('bot_compat_claude', 'Compat Claude', '', 'claude', '/tmp/b4', 'compat')

      const insertDef = raw.prepare(
        'INSERT INTO run_defaults(scope, id, version, data) VALUES (?, ?, ?, ?)'
      )
      // Legacy global row had preferred agent 'claude' while modelAgent='codex' carried Codex's model/effort + safetyMode
      insertDef.run(
        'global',
        '',
        4,
        JSON.stringify({
          agent: 'claude',
          modelAgent: 'codex',
          model: 'gpt-5-codex',
          effort: 'high',
          safetyMode: 'auto'
        })
      )
      insertDef.run('bot', 'bot_redundant', 1, JSON.stringify({ agent: 'claude' }))
      insertDef.run(
        'bot',
        'bot_switched',
        2,
        JSON.stringify({ agent: 'codex', modelAgent: 'codex', model: 'o3' })
      )
      insertDef.run('workspace', 'ws_old', 1, JSON.stringify({ agent: 'codex', model: 'legacy' }))
      insertDef.run('worker', 'bot_switched', 1, JSON.stringify({ model: 'legacy-worker' }))
    } finally {
      raw.close()
    }

    // 2. Open storage twice to verify migration + 100% idempotency
    for (let pass = 0; pass < 2; pass++) {
      const migrated = createSqliteStorage(file)
      try {
        const rows = migrated.defaults.list()
        // Global row converged to preferred agent pointer only
        expect(rows.find((r) => r.scope === 'global' && r.id === '')?.values).toEqual({
          agent: 'claude'
        })
        // Codex plugin row received { model, effort, safetyMode } losslessly
        expect(rows.find((r) => r.scope === 'agent' && r.id === 'codex')?.values).toEqual({
          model: 'gpt-5-codex',
          effort: 'high',
          safetyMode: 'auto'
        })
        // Redundant empty CreateBotModal row was cleaned up so bot_redundant dynamically inherits from (agent, 'claude')
        expect(rows.find((r) => r.scope === 'bot' && r.id === 'bot_redundant')).toBeUndefined()
        // bot_switched synced bots.agent_kind to 'codex' and merged bots.safety_mode='bypass' + model='o3' without losing inherited effort
        expect(migrated.getBot?.('bot_switched')?.agentKind).toBe('codex')
        expect(rows.find((r) => r.scope === 'bot' && r.id === 'bot_switched')?.values).toEqual({
          model: 'o3',
          safetyMode: 'bypass'
        })
        // Legacy 'compat' normalized: antigravity -> 'auto', claude -> 'default' (no override row needed)
        expect(rows.find((r) => r.scope === 'bot' && r.id === 'bot_compat_agy')?.values).toEqual({
          safetyMode: 'auto'
        })
        expect(rows.find((r) => r.scope === 'bot' && r.id === 'bot_compat_claude')).toBeUndefined()
      } finally {
        migrated.close()
      }
    }

    // 3. Verify zombie columns and workspace/worker rows were physically removed from SQLite
    const verifyDb = new DatabaseSync(file)
    try {
      const cols = (
        verifyDb.prepare('PRAGMA table_info(bots)').all() as { name: string }[]
      ).map((c) => c.name)
      expect(cols).not.toContain('safety_mode')
      expect(cols).not.toContain('worker_safety_mode')

      const scopes = (
        verifyDb.prepare('SELECT DISTINCT scope FROM run_defaults').all() as { scope: string }[]
      ).map((r) => r.scope)
      expect(scopes).not.toContain('workspace')
      expect(scopes).not.toContain('worker')
    } finally {
      verifyDb.close()
    }

    // 4. Also verify legacy global row with ONLY safetyMode (no agent/modelAgent) fans out losslessly to built-in plugin kinds
    const fileSafetyOnly = path.join(dir, 'safety-only.db')
    const s1 = createSqliteStorage(fileSafetyOnly)
    s1.close()
    const raw2 = new DatabaseSync(fileSafetyOnly)
    try {
      raw2
        .prepare('INSERT INTO run_defaults(scope, id, version, data) VALUES (?, ?, ?, ?)')
        .run('global', '', 1, JSON.stringify({ safetyMode: 'accept-edits' }))
    } finally {
      raw2.close()
    }
    const s2 = createSqliteStorage(fileSafetyOnly)
    try {
      const list = s2.defaults.list()
      expect(list.find((r) => r.scope === 'global' && r.id === '')?.values).toEqual({})
      for (const kind of ['antigravity', 'codex', 'claude']) {
        expect(list.find((r) => r.scope === 'agent' && r.id === kind)?.values).toEqual({
          safetyMode: 'accept-edits'
        })
      }
    } finally {
      s2.close()
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

it('persists workspace overrides across restart and removes only the deleted project profile', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-profile-'))
  const file = path.join(dir, 'state.db')
  let storage = createSqliteStorage(file)
  try {
    storage.upsertWorkspace({ workspaceId: 'codex', path: dir, repoPath: dir, name: 'Test',
      branch: 'main', isMainWorktree: true, createdAtMs: 1 })
    const row = { scope: 'workspace' as const, id: 'codex', version: 0, values: { agent: 'codex', speed: 'fast' } }
    expect(storage.defaults.save(row)).toBe(true)
    expect(storage.defaults.save({ ...row, scope: 'agent', values: { effort: 'high' } })).toBe(true)
    storage.close()
    storage = createSqliteStorage(file)
    expect(storage.defaults.list()).toContainEqual({ ...row, version: 1 })
    storage.deleteWorkspace('codex')
    expect(storage.defaults.list()).toEqual([{ scope: 'agent', id: 'codex', version: 1, values: { effort: 'high' } }])
  } finally {
    storage.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
