import { createMessageQueues } from './message-queue.js'
import { createChatAttachments, type ChatAttachmentStore } from './chat-attachments.js'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createEventIndex } from './event-index.js'
import { createHistoryReader } from './history-page.js'
import type {
  DefaultScope,
  DefaultsStore,
  AgentEventEnvelope,
  AgentKind,
  AgentMode,
  AgentStatus,
  BotId,
  BotRecord,
  ISessionStorage,
  RuntimeState,
  SessionId,
  SessionRecord,
  WorkspaceId,
  WorkspaceInfo
} from '@harbor/contracts'

type SqlRow = Record<string, unknown>

function transaction(db: DatabaseSync, write: () => void): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    write()
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function migrateSessions(db: DatabaseSync): void {
  const columns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(col => col.name))
  function add(name: string, definition: string, backfill?: string) {
    if (columns.has(name)) return
    db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${definition}`)
    if (backfill) db.exec(`UPDATE sessions SET ${name} = ${backfill}`)
  }

  add('attachment_flags', 'INTEGER')
  add('external_session_id', 'TEXT')
  add('keep_alive','INTEGER NOT NULL DEFAULT 0')
  add('resumable', 'INTEGER NOT NULL DEFAULT 0')
  add('bot_id', 'TEXT')
  add('launch_json', 'TEXT')
  const wsColumns = db.prepare('PRAGMA table_info(workspaces)').all()
  if (!wsColumns.some(c => c.name === 'icon')) db.exec('ALTER TABLE workspaces ADD COLUMN icon TEXT')
  const botColumns = db.prepare('PRAGMA table_info(bots)').all()
  for (const column of ['safety_mode', 'worker_safety_mode', 'icon']) {
    if (!botColumns.some(c => c.name === column)) db.exec(`ALTER TABLE bots ADD COLUMN ${column} TEXT`)
  }
  if (db.prepare('PRAGMA table_info(bots)').all().some(col => col.name === 'main_session_id')) {
    // Preserve the original session row, including its history and external thread.
    db.exec(`UPDATE sessions SET bot_id = (SELECT bot_id FROM bots WHERE main_session_id = session_id)
      WHERE bot_id IS NULL AND session_id IN (SELECT main_session_id FROM bots);
      DROP INDEX IF EXISTS idx_bots_main_session_id;
      ALTER TABLE bots DROP COLUMN main_session_id;`)
  }
  add('created_by_bot_id', 'TEXT')
  add('created_by_session_id', 'TEXT')
  add('side_of_session_id', 'TEXT')
  // Historical PTY detection cannot tell an intended agent from a shell running a CLI.
  add('session_kind', "TEXT NOT NULL DEFAULT 'terminal'",
    "CASE WHEN agent_mode = 'structured' THEN 'agent' ELSE 'terminal' END")
  add('runtime_kind', "TEXT NOT NULL DEFAULT 'pty'",
    "CASE WHEN agent_mode = 'structured' THEN 'structured' ELSE 'pty' END")
  add('management', "TEXT NOT NULL DEFAULT 'active'")
  add('runtime_state', "TEXT NOT NULL DEFAULT 'online'", `
    CASE status WHEN 'dormant' THEN 'dormant' WHEN 'exited' THEN 'exited'
      WHEN 'error' THEN 'failed' ELSE 'online' END
  `)
}

function legacyRuntimeState(status: AgentStatus): RuntimeState {
  if (status === 'exited' || status === 'dormant') return status
  return status === 'error' ? 'failed' : 'online'
}

function toWorkspaceInfo(row: SqlRow): WorkspaceInfo {
  return {
    workspaceId: String(row.workspace_id),
    repoPath: String(row.repo_path),
    path: String(row.path),
    name: String(row.name),
    branch: String(row.branch),
    isMainWorktree: Number(row.is_main_worktree) !== 0,
    ...(row.icon != null ? { icon: String(row.icon) } : {}),
    createdAtMs: Number(row.created_at_ms)
  }
}

function toSessionRecord(row: SqlRow): SessionRecord {
  const launch = typeof row.launch_json === 'string'
    ? (JSON.parse(row.launch_json) as SessionRecord['launch'])
    : undefined
  return {
    sessionId: String(row.session_id),
    workspaceId: String(row.workspace_id),
    cwd: String(row.cwd),
    title: String(row.title),
    ...(launch && { launch }),
    ...(launch?.delegatedFrom && { delegatedFrom: launch.delegatedFrom }),
    sessionKind: row.session_kind as SessionRecord['sessionKind'],
    runtimeKind: row.runtime_kind as SessionRecord['runtimeKind'],
    management: row.management as SessionRecord['management'],
    runtimeState: row.runtime_state as SessionRecord['runtimeState'],
    agentMode: String(row.agent_mode) as AgentMode,
    ...(row.attachment_flags == null ? {} : { attachmentCapabilities: {
      images: !!(Number(row.attachment_flags) & 1), files: !!(Number(row.attachment_flags) & 2)
    } }),
    agentKind: row.agent_kind === null || row.agent_kind === undefined ? null : (String(row.agent_kind) as AgentKind),
    status: String(row.status) as AgentStatus,
    externalSessionId:
      row.external_session_id === null || row.external_session_id === undefined
        ? null
        : String(row.external_session_id),
    ...(row.keep_alive ? {keepAlive:true}:{}),
    resumable: Number(row.resumable ?? 0) !== 0,
    botId: row.bot_id === null || row.bot_id === undefined ? null : String(row.bot_id),
    createdBySessionId: row.created_by_session_id == null ? null : String(row.created_by_session_id),
    createdByBotId:
      row.created_by_bot_id === null || row.created_by_bot_id === undefined
        ? null
        : String(row.created_by_bot_id),
    ...(row.side_of_session_id ? { sideOfSessionId: String(row.side_of_session_id) } : {}),
    cols: Number(row.cols),
    rows: Number(row.rows),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms)
  }
}

function toBotRecord(row: SqlRow): BotRecord {
  return {
    botId: String(row.bot_id),
    name: String(row.name),
    purpose: String(row.purpose),
    ...(row.icon != null ? { icon: String(row.icon) } : {}),
    ...(row.safety_mode != null && { safetyMode: row.safety_mode as BotRecord['safetyMode'] }),
    agentKind: String(row.agent_kind) as AgentKind,
    homePath: String(row.home_path),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms)
  }
}

function enforcePrivateDbPermissions(dbPath: string): void {
  if (!dbPath || dbPath === ':memory:') return
  for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!existsSync(target)) continue
    try {
      chmodSync(target, 0o600)
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX modes.
    }
  }
}

export function createSqliteStorage(dbPath: string): ISessionStorage & { defaults: DefaultsStore; attachments: ChatAttachmentStore; queues: ReturnType<typeof createMessageQueues> } {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  }

  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  enforcePrivateDbPermissions(dbPath)
  db.exec(`CREATE TABLE IF NOT EXISTS run_defaults (
    scope TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(scope, id)
  )`)
  const defaults: DefaultsStore = {
    list: () => db.prepare("SELECT * FROM run_defaults WHERE scope IN ('global', 'bot')").all().map(row => {
      const parsed = JSON.parse(String(row.data)) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && 'resourceRoots' in parsed) {
        delete parsed.resourceRoots
      }
      return {
        scope: row.scope as DefaultScope, id: String(row.id),
        version: Number(row.version), values: parsed as import('@harbor/contracts').RunDefaults
      }
    }),
    save({ scope, id, version, values }) {
      const data = JSON.stringify(values)
      const result = version === 0
        ? db.prepare('INSERT OR IGNORE INTO run_defaults VALUES (?, ?, 1, ?)').run(scope, id, data)
        : db.prepare('UPDATE run_defaults SET data=?, version=version+1 WHERE scope=? AND id=? AND version=?')
          .run(data, scope, id, version)
      return result.changes === 1
    }
  }
  const forgetWorkspaceDefaults = db.prepare("DELETE FROM run_defaults WHERE id=? AND scope='workspace'")
  const forgetBotDefaults = db.prepare("DELETE FROM run_defaults WHERE id=? AND scope IN ('bot', 'worker')")

  db.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      workspace_id TEXT PRIMARY KEY,
      repo_path TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      branch TEXT NOT NULL,
      is_main_worktree INTEGER NOT NULL,
      icon TEXT,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      session_kind TEXT NOT NULL DEFAULT 'terminal',
      runtime_kind TEXT NOT NULL DEFAULT 'pty',
      management TEXT NOT NULL DEFAULT 'active',
      runtime_state TEXT NOT NULL DEFAULT 'online',
      agent_mode TEXT NOT NULL,
      agent_kind TEXT,
      status TEXT NOT NULL,
      external_session_id TEXT,
      resumable INTEGER NOT NULL DEFAULT 0,
      bot_id TEXT,
      created_by_bot_id TEXT,
      created_by_session_id TEXT,
      side_of_session_id TEXT,
      cols INTEGER NOT NULL,
      rows INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions(workspace_id);

    CREATE TABLE IF NOT EXISTS agent_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      timestamp_ms INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    );

    CREATE TABLE IF NOT EXISTS bots (
      bot_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      purpose TEXT NOT NULL,
      icon TEXT,
      agent_kind TEXT NOT NULL,
      home_path TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `)

  try {
    transaction(db, () => migrateSessions(db))
  } catch (error) {
    db.close()
    throw error
  }
  enforcePrivateDbPermissions(dbPath)

  const queues = createMessageQueues(db)
  const attachments = createChatAttachments(db, dbPath === ':memory:' ? undefined : dirname(dbPath), (session, id) =>
    queues.get(session).items.some(item => item.attachments.some(a => a.id === id)))
  const upsertWorkspaceStmt = db.prepare(`
    INSERT INTO workspaces (
      workspace_id, repo_path, path, name, branch, is_main_worktree, icon, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id) DO UPDATE SET
      repo_path = excluded.repo_path,
      path = excluded.path,
      name = excluded.name,
      branch = excluded.branch,
      is_main_worktree = excluded.is_main_worktree,
      icon = excluded.icon,
      created_at_ms = excluded.created_at_ms
  `)

  const getWorkspaceStmt = db.prepare(`
    SELECT workspace_id, repo_path, path, name, branch, is_main_worktree, icon, created_at_ms
    FROM workspaces
    WHERE workspace_id = ?
  `)

  const listWorkspacesStmt = db.prepare(`
    SELECT workspace_id, repo_path, path, name, branch, is_main_worktree, icon, created_at_ms
    FROM workspaces
    ORDER BY created_at_ms ASC, workspace_id ASC
  `)

  const deleteWorkspaceStmt = db.prepare(`
    DELETE FROM workspaces WHERE workspace_id = ?
  `)

  // A later foreground probe may change agent_mode/agent_kind, never the creation
  // purpose or runtime binding. A legacy writer must not implicitly restore an archive.
  const upsertSessionStmt = db.prepare(`
    INSERT INTO sessions (
      session_id, workspace_id, cwd, title, agent_mode, agent_kind, attachment_flags, status,
      session_kind, runtime_kind, management, runtime_state,
      external_session_id, keep_alive, resumable, launch_json, bot_id, created_by_bot_id, created_by_session_id, side_of_session_id, cols, rows, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'active'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      cwd = excluded.cwd,
      title = excluded.title,
      agent_mode = excluded.agent_mode,
      agent_kind = excluded.agent_kind,
      attachment_flags = excluded.attachment_flags,
      status = excluded.status,
      management = COALESCE(?, sessions.management),
      runtime_state = excluded.runtime_state,
      external_session_id = excluded.external_session_id,
      keep_alive = excluded.keep_alive,
      resumable = excluded.resumable,
      launch_json = excluded.launch_json,
      bot_id = excluded.bot_id,
      created_by_bot_id = excluded.created_by_bot_id,
      side_of_session_id = excluded.side_of_session_id,
      cols = excluded.cols,
      rows = excluded.rows,
      created_at_ms = excluded.created_at_ms,
      updated_at_ms = excluded.updated_at_ms
  `)

  const getSessionStmt = db.prepare(`
    SELECT session_id, workspace_id, cwd, title, agent_mode, agent_kind, attachment_flags, status,
           session_kind, runtime_kind, management, runtime_state,
           external_session_id, keep_alive, resumable, launch_json, bot_id, created_by_bot_id, created_by_session_id, side_of_session_id, cols, rows, created_at_ms, updated_at_ms
    FROM sessions
    WHERE session_id = ?
  `)

  const listSessionsStmt = db.prepare(`
    SELECT session_id, workspace_id, cwd, title, agent_mode, agent_kind, attachment_flags, status,
           session_kind, runtime_kind, management, runtime_state,
           external_session_id, keep_alive, resumable, launch_json, bot_id, created_by_bot_id, created_by_session_id, side_of_session_id, cols, rows, created_at_ms, updated_at_ms
    FROM sessions
    ORDER BY created_at_ms ASC, session_id ASC
  `)

  const upsertBotStmt = db.prepare(`
    INSERT INTO bots (
      bot_id, name, purpose, icon, safety_mode, worker_safety_mode, agent_kind, home_path, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(bot_id) DO UPDATE SET
      name = excluded.name,
      purpose = excluded.purpose,
      icon = excluded.icon,
      safety_mode = excluded.safety_mode,
      worker_safety_mode = excluded.worker_safety_mode,
      agent_kind = excluded.agent_kind,
      home_path = excluded.home_path,
      created_at_ms = excluded.created_at_ms,
      updated_at_ms = excluded.updated_at_ms
  `)

  const getBotStmt = db.prepare(`
    SELECT bot_id, name, purpose, icon, safety_mode, worker_safety_mode, agent_kind, home_path, created_at_ms, updated_at_ms
    FROM bots
    WHERE bot_id = ?
  `)

  const listBotsStmt = db.prepare(`
    SELECT bot_id, name, purpose, icon, safety_mode, worker_safety_mode, agent_kind, home_path, created_at_ms, updated_at_ms
    FROM bots
    ORDER BY created_at_ms ASC, bot_id ASC
  `)

  const deleteBotStmt = db.prepare(`
    DELETE FROM bots WHERE bot_id = ?
  `)

  const deleteSessionStmt = db.prepare(`
    DELETE FROM sessions WHERE session_id = ?
  `)

  const deleteSessionEventsStmt = db.prepare(`
    DELETE FROM agent_events WHERE session_id = ?
  `)

  const appendAgentEventStmt = db.prepare(`
    INSERT INTO agent_events (session_id, seq, timestamp_ms, workspace_id, event_json)
    SELECT session_id, ?, ?, workspace_id, ?
    FROM sessions WHERE session_id = ? AND workspace_id = ? AND management = 'active'
  `)

  const history = createHistoryReader(db)
  const index = createEventIndex(db, write => transaction(db, write))

  let closed = false

  function upsertSession(session: SessionRecord): void {
    const structured = session.agentMode === 'structured'
    const result = upsertSessionStmt.run(
      session.sessionId,
      session.workspaceId,
      session.cwd,
      session.title,
      session.agentMode,
      session.agentKind,
      session.attachmentCapabilities
        ? Number(session.attachmentCapabilities.images) + 2 * Number(session.attachmentCapabilities.files) : null,
      session.status,
      session.sessionKind ?? (structured ? 'agent' : 'terminal'),
      session.runtimeKind ?? (structured ? 'structured' : 'pty'),
      session.management ?? null,
      session.runtimeState ?? legacyRuntimeState(session.status),
      session.externalSessionId ?? null,
      session.keepAlive ? 1 : 0,
      session.resumable ? 1 : 0,
      session.launch ? JSON.stringify(session.launch) : null,
      session.botId ?? null,
      session.createdByBotId ?? null,
      session.createdBySessionId ?? null,
      session.sideOfSessionId ?? null,
      session.cols,
      session.rows,
      session.createdAtMs,
      session.updatedAtMs,
      session.management ?? null
    )
    if (result.changes !== 1) throw new Error('Session update not applied')
  }

  function append(envelope: AgentEventEnvelope, strict: boolean, session?: SessionRecord) {
    const { seq, sessionId, timestampMs, workspaceId, event } = envelope
    if (!Number.isSafeInteger(seq) || seq <= 0 || !Number.isSafeInteger(timestampMs) ||
        timestampMs < 0 || (session && (session.sessionId !== sessionId ||
          session.workspaceId !== workspaceId || session.management === 'archived'))) {
      throw new Error('Invalid agent event or session projection')
    }
    const json = JSON.stringify(event)
    transaction(db, () => {
      if (strict && seq !== history.lastAgentSeq(sessionId) + 1) throw new Error('Agent event sequence conflict')
      const result = appendAgentEventStmt.run(seq, timestampMs, json, sessionId, workspaceId)
      if (result.changes !== 1) {
        if (strict) throw new Error('Agent event not appended')
        return // Legacy append ignores a late event for a removed or archived session.
      }
      index.append(envelope)
      if (session) upsertSession(session)
    })
  }

  return {
    defaults,
    attachments, queues,
    upsertWorkspace(workspace: WorkspaceInfo): void {
      upsertWorkspaceStmt.run(
        workspace.workspaceId,
        workspace.repoPath,
        workspace.path,
        workspace.name,
        workspace.branch,
        workspace.isMainWorktree ? 1 : 0,
        workspace.icon ?? null,
        workspace.createdAtMs
      )
    },

    getWorkspace(workspaceId: WorkspaceId): WorkspaceInfo | undefined {
      const row = getWorkspaceStmt.get(workspaceId) as SqlRow | undefined
      return row ? toWorkspaceInfo(row) : undefined
    },

    listWorkspaces(): readonly WorkspaceInfo[] {
      const rows = listWorkspacesStmt.all() as SqlRow[]
      return rows.map(toWorkspaceInfo)
    },

    deleteWorkspace(workspaceId: WorkspaceId): void {
      transaction(db, () => {
        deleteWorkspaceStmt.run(workspaceId)
        forgetWorkspaceDefaults.run(workspaceId)
      })
    },

    upsertSession,

    getSession(sessionId: SessionId): SessionRecord | undefined {
      const row = getSessionStmt.get(sessionId) as SqlRow | undefined
      return row ? toSessionRecord(row) : undefined
    },

    listSessions(): readonly SessionRecord[] {
      const rows = listSessionsStmt.all() as SqlRow[]
      return rows.map(toSessionRecord)
    },

    deleteSession(sessionId: SessionId): void {
      transaction(db, () => {

        const row = getSessionStmt.get(sessionId)
        if (!row) return
        if (row.management !== 'archived' && !row.side_of_session_id) {
          throw new Error('Cannot delete an active session')
        }
        db.prepare('DELETE FROM session_queues WHERE session_id=?').run(sessionId)
        db.prepare('DELETE FROM chat_attachments WHERE session_id=?').run(sessionId)
        index.remove(sessionId)
        deleteSessionEventsStmt.run(sessionId)
        deleteSessionStmt.run(sessionId)
      })
      attachments.removeDirectory(sessionId)
    },

    appendAgentEvent(envelope) {
      append(envelope, false)
    },

    commitAgentEvent(envelope, session) {
      append(envelope, true, session)
    },

    lastAgentSeq: history.lastAgentSeq,
    listAgentEvents: history.listAgentEvents,
    readAgentHistory: history.readAgentHistory,
    latestAgentEvent(sessionId, type, throughSeq = Number.MAX_SAFE_INTEGER) {
      if (!type) return history.atOrBefore(sessionId, throughSeq)
      const tail = history.lastAgentSeq(sessionId)
      return index.find(sessionId, type, tail, Math.min(tail, throughSeq),
        seq => history.atOrBefore(sessionId, seq))
    },

    upsertBot(bot: BotRecord): void {
      upsertBotStmt.run(
        bot.botId,
        bot.name,
        bot.purpose,
        bot.icon ?? null,
        bot.safetyMode ?? null,
        null,
        bot.agentKind,
        bot.homePath,
        bot.createdAtMs,
        bot.updatedAtMs
      )
    },

    getBot(botId: BotId): BotRecord | undefined {
      const row = getBotStmt.get(botId) as SqlRow | undefined
      return row ? toBotRecord(row) : undefined
    },

    listBots(): readonly BotRecord[] {
      const rows = listBotsStmt.all() as SqlRow[]
      return rows.map(toBotRecord)
    },

    deleteBot(botId: BotId): void {
      transaction(db, () => {
        deleteBotStmt.run(botId)
        forgetBotDefaults.run(botId)
      })
    },

    close(): void {
      if (closed) return
      closed = true
      db.close()
    }
  }
}
