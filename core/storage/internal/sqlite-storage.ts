import { createMessageQueues } from './message-queue.js'
import { createChatAttachments, type ChatAttachmentStore } from './chat-attachments.js'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createUsage } from './usage.js'
import { createEventIndex } from './event-index.js'
import { createHistoryReader } from './history-page.js'
import { normalizePermissionTier } from '@harbor/contracts'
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
  RunDefaults,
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
  if (!botColumns.some(c => c.name === 'icon')) db.exec('ALTER TABLE bots ADD COLUMN icon TEXT')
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
  migrateRunDefaultsAndBots(db)
}

function asCleanString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined
}

function asCleanNativeMode(val: unknown): { agent: string; value: string } | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined
  const rec = val as Record<string, unknown>
  const agent = asCleanString(rec.agent)
  const value = asCleanString(rec.value)
  return agent && value ? { agent, value } : undefined
}

function parseRawDefaultsJson(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function migrateRunDefaultsAndBots(db: DatabaseSync): void {
  // 1. Purge obsolete scopes and orphaned project preferences.
  db.exec("DELETE FROM run_defaults WHERE scope NOT IN ('global', 'agent', 'bot', 'workspace') OR (scope='workspace' AND id NOT IN (SELECT workspace_id FROM workspaces))")

  const botColInfo = db.prepare('PRAGMA table_info(bots)').all()
  const hasSafetyCol = botColInfo.some((c) => c.name === 'safety_mode')
  const hasWorkerSafetyCol = botColInfo.some((c) => c.name === 'worker_safety_mode')

  const botRows = (
    hasSafetyCol
      ? db.prepare('SELECT bot_id, agent_kind, safety_mode FROM bots').all()
      : db.prepare('SELECT bot_id, agent_kind FROM bots').all()
  ) as Array<{ bot_id: string; agent_kind: string; safety_mode?: string | null }>

  const botsById = new Map<string, { agentKind: string; safetyMode: string | null }>()
  for (const b of botRows) {
    botsById.set(String(b.bot_id), {
      agentKind: String(b.agent_kind),
      safetyMode: b.safety_mode == null ? null : String(b.safety_mode)
    })
  }

  const defaultRows = db
    .prepare("SELECT scope, id, version, data FROM run_defaults WHERE scope IN ('global', 'agent', 'bot')")
    .all() as Array<{ scope: string; id: string; version: number; data: string }>

  const existingAgentIds = new Set<string>(
    defaultRows.filter((r) => r.scope === 'agent').map((r) => String(r.id))
  )

  const insertAgentRowStmt = db.prepare(
    "INSERT OR IGNORE INTO run_defaults (scope, id, version, data) VALUES ('agent', ?, 1, ?)"
  )
  const updateRowStmt = db.prepare(
    'UPDATE run_defaults SET data = ? WHERE scope = ? AND id = ?'
  )
  const deleteRowStmt = db.prepare('DELETE FROM run_defaults WHERE scope = ? AND id = ?')

  // 2. Normalize existing ('agent', kind) rows (strip legacy resourceRoots / modelAgent / agent).
  for (const row of defaultRows) {
    if (row.scope !== 'agent') continue
    const kind = String(row.id)
    const raw = parseRawDefaultsJson(row.data)
    const model = asCleanString(raw.model)
    const effort = asCleanString(raw.effort)
    const native = asCleanNativeMode(raw.nativeLaunchMode)
    const validNative = native && native.agent === kind ? native : undefined
    const safety = validNative
      ? undefined
      : normalizePermissionTier(asCleanString(raw.safetyMode), kind)
    const clean: RunDefaults = {
      ...(model ? { model } : {}),
      ...(asCleanString(raw.speed) ? { speed: asCleanString(raw.speed) } : {}),
      ...(effort ? { effort } : {}),
      ...(validNative ? { nativeLaunchMode: validNative } : safety ? { safetyMode: safety } : {})
    }
    const serialized = JSON.stringify(clean)
    if (serialized !== row.data) {
      updateRowStmt.run(serialized, 'agent', kind)
    }
  }

  // 3. Migrate legacy ('global', '') plugin-bound fields into ('agent', targetKind) without data loss.
  const globalRow = defaultRows.find((r) => r.scope === 'global' && String(r.id) === '')
  if (globalRow) {
    const raw = parseRawDefaultsJson(globalRow.data)
    const rawAgent = asCleanString(raw.agent)
    const rawModelAgent = asCleanString(raw.modelAgent)
    const rawModel = asCleanString(raw.model)
    const rawEffort = asCleanString(raw.effort)
    const rawNative = asCleanNativeMode(raw.nativeLaunchMode)
    const rawSafetyStr = asCleanString(raw.safetyMode)
    const targetKind = rawModelAgent ?? rawAgent ?? rawNative?.agent

    if (targetKind) {
      if (!existingAgentIds.has(targetKind)) {
        const validNative = rawNative && rawNative.agent === targetKind ? rawNative : undefined
        const safety = validNative ? undefined : normalizePermissionTier(rawSafetyStr, targetKind)
        const migratedAgentValues: RunDefaults = {
          ...(rawModel ? { model: rawModel } : {}),
          ...(rawEffort ? { effort: rawEffort } : {}),
          ...(validNative
            ? { nativeLaunchMode: validNative }
            : safety
              ? { safetyMode: safety }
              : {})
        }
        if (Object.keys(migratedAgentValues).length > 0) {
          insertAgentRowStmt.run(targetKind, JSON.stringify(migratedAgentValues))
          existingAgentIds.add(targetKind)
        }
      }
      if (rawNative && rawNative.agent !== targetKind && !existingAgentIds.has(rawNative.agent)) {
        insertAgentRowStmt.run(
          rawNative.agent,
          JSON.stringify({ nativeLaunchMode: rawNative } satisfies RunDefaults)
        )
        existingAgentIds.add(rawNative.agent)
      }
      if (
        rawAgent &&
        rawModelAgent &&
        rawAgent !== rawModelAgent &&
        rawSafetyStr &&
        !existingAgentIds.has(rawAgent)
      ) {
        const agentSafety = normalizePermissionTier(rawSafetyStr, rawAgent)
        if (agentSafety) {
          insertAgentRowStmt.run(
            rawAgent,
            JSON.stringify({ safetyMode: agentSafety } satisfies RunDefaults)
          )
          existingAgentIds.add(rawAgent)
        }
      }
    } else if (rawSafetyStr) {
      // Legacy global row had only safetyMode without agent/modelAgent: preserve across built-in & bot engines.
      const candidateKinds = new Set<string>(['antigravity', 'codex', 'claude'])
      for (const b of botsById.values()) {
        if (b.agentKind) candidateKinds.add(b.agentKind)
      }
      for (const kind of candidateKinds) {
        if (existingAgentIds.has(kind)) continue
        const tier = normalizePermissionTier(rawSafetyStr, kind)
        if (tier) {
          insertAgentRowStmt.run(kind, JSON.stringify({ safetyMode: tier } satisfies RunDefaults))
          existingAgentIds.add(kind)
        }
      }
    }

    const cleanGlobal: RunDefaults = rawAgent ? { agent: rawAgent } : {}
    const serializedGlobal = JSON.stringify(cleanGlobal)
    if (serializedGlobal !== globalRow.data) {
      updateRowStmt.run(serializedGlobal, 'global', '')
    }
  }

  // 4. Migrate ('bot', botId) rows and merge legacy bots.safety_mode into run_defaults('bot', botId).
  const seenBotDefaultIds = new Set<string>()
  const updateBotKindStmt = db.prepare('UPDATE bots SET agent_kind = ? WHERE bot_id = ?')
  const insertBotDefaultStmt = db.prepare(
    "INSERT OR IGNORE INTO run_defaults (scope, id, version, data) VALUES ('bot', ?, 1, ?)"
  )

  for (const row of defaultRows) {
    if (row.scope !== 'bot') continue
    const botId = String(row.id)
    seenBotDefaultIds.add(botId)
    const raw = parseRawDefaultsJson(row.data)
    const botMeta = botsById.get(botId)
    const rawAgent = asCleanString(raw.agent)
    const rawModelAgent = asCleanString(raw.modelAgent)

    if (botMeta && rawAgent && rawAgent !== botMeta.agentKind) {
      updateBotKindStmt.run(rawAgent, botId)
      botMeta.agentKind = rawAgent
    }

    const effectiveKind = botMeta?.agentKind ?? rawAgent ?? rawModelAgent
    const rawModel = asCleanString(raw.model)
    const rawEffort = asCleanString(raw.effort)
    const modelMatchesKind = !rawModelAgent || !effectiveKind || rawModelAgent === effectiveKind
    const keptModel = modelMatchesKind ? rawModel : undefined
    const keptEffort = modelMatchesKind ? rawEffort : undefined

    const rawNative = asCleanNativeMode(raw.nativeLaunchMode)
    const keptNative =
      rawNative && (!effectiveKind || rawNative.agent === effectiveKind) ? rawNative : undefined

    const tierFromDefaults = normalizePermissionTier(asCleanString(raw.safetyMode), effectiveKind)
    const rawTierFromBotTable =
      botMeta?.safetyMode && botMeta.safetyMode !== 'inherit' && botMeta.safetyMode !== 'default'
        ? normalizePermissionTier(botMeta.safetyMode, effectiveKind)
        : undefined
    const tierFromBotTable =
      rawTierFromBotTable && rawTierFromBotTable !== 'default' ? rawTierFromBotTable : undefined
    const effectiveSafety = keptNative ? undefined : (tierFromDefaults ?? tierFromBotTable)

    const cleanBotValues: RunDefaults = {
      ...(!botMeta && rawAgent ? { agent: rawAgent } : {}),
      ...(keptModel ? { model: keptModel } : {}),
      ...(asCleanString(raw.speed) ? { speed: asCleanString(raw.speed) } : {}),
      ...(keptEffort ? { effort: keptEffort } : {}),
      ...(keptNative
        ? { nativeLaunchMode: keptNative }
        : effectiveSafety
          ? { safetyMode: effectiveSafety }
          : {})
    }

    if (botMeta && Number(row.version) <= 1 && Object.keys(cleanBotValues).length === 0) {
      // Drop pure redundant { agent: bot.agentKind } rows auto-created by legacy CreateBotModal.
      deleteRowStmt.run('bot', botId)
    } else {
      const serializedBot = JSON.stringify(cleanBotValues)
      if (serializedBot !== row.data) {
        updateRowStmt.run(serializedBot, 'bot', botId)
      }
    }
  }

  for (const [botId, botMeta] of botsById.entries()) {
    if (seenBotDefaultIds.has(botId)) continue
    if (!botMeta.safetyMode || botMeta.safetyMode === 'inherit' || botMeta.safetyMode === 'default') {
      continue
    }
    const migratedTier = normalizePermissionTier(botMeta.safetyMode, botMeta.agentKind)
    if (migratedTier && migratedTier !== 'default') {
      insertBotDefaultStmt.run(
        botId,
        JSON.stringify({ safetyMode: migratedTier } satisfies RunDefaults)
      )
    }
  }

  // 5. Physically drop zombie worker_safety_mode and dual-written safety_mode columns from bots.
  if (hasSafetyCol) {
    db.exec('ALTER TABLE bots DROP COLUMN safety_mode')
  }
  if (hasWorkerSafetyCol) {
    db.exec('ALTER TABLE bots DROP COLUMN worker_safety_mode')
  }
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

export function createSqliteStorage(dbPath: string): ISessionStorage & { readUsage: ReturnType<typeof createUsage>['read']; usageSummary: ReturnType<typeof createUsage>['summary']; defaults: DefaultsStore; attachments: ChatAttachmentStore; queues: ReturnType<typeof createMessageQueues> } {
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
    list: () => db.prepare("SELECT * FROM run_defaults WHERE scope IN ('global', 'agent', 'bot', 'workspace')").all().map(row => {
      const parsed = parseRawDefaultsJson(String(row.data))
      delete parsed.resourceRoots
      delete parsed.modelAgent
      return {
        scope: row.scope as DefaultScope, id: String(row.id),
        version: Number(row.version), values: parsed as RunDefaults
      }
    }),
    save({ scope, id, version, values }) {
      const cleanValues = { ...(values as Record<string, unknown>) }
      delete cleanValues.resourceRoots
      delete cleanValues.modelAgent
      const data = JSON.stringify(cleanValues)
      const result = version === 0
        ? db.prepare('INSERT OR IGNORE INTO run_defaults VALUES (?, ?, 1, ?)').run(scope, id, data)
        : db.prepare('UPDATE run_defaults SET data=?, version=version+1 WHERE scope=? AND id=? AND version=?')
          .run(data, scope, id, version)
      return result.changes === 1
    }
  }
  const forgetBotDefaults = db.prepare("DELETE FROM run_defaults WHERE id=? AND scope='bot'")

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
      bot_id, name, purpose, icon, agent_kind, home_path, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(bot_id) DO UPDATE SET
      name = excluded.name,
      purpose = excluded.purpose,
      icon = excluded.icon,
      agent_kind = excluded.agent_kind,
      home_path = excluded.home_path,
      created_at_ms = excluded.created_at_ms,
      updated_at_ms = excluded.updated_at_ms
  `)

  const getBotStmt = db.prepare(`
    SELECT bot_id, name, purpose, icon, agent_kind, home_path, created_at_ms, updated_at_ms
    FROM bots
    WHERE bot_id = ?
  `)

  const listBotsStmt = db.prepare(`
    SELECT bot_id, name, purpose, icon, agent_kind, home_path, created_at_ms, updated_at_ms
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
  const usage = createUsage(db, write => transaction(db, write))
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
      usage.append(envelope)
      if (session) upsertSession(session)
    })
  }

  return {
    defaults,
    usageSummary: usage.summary,
    readUsage: usage.read,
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
        db.prepare("DELETE FROM run_defaults WHERE scope='workspace' AND id=?").run(workspaceId)
        deleteWorkspaceStmt.run(workspaceId)
      })
    },

    upsertSession(session) {
      transaction(db, () => {
        upsertSession(session)
        usage.created(session.sessionId)
      })
    },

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
        usage.beforeDelete(sessionId)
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

    saveBotDefaults(row, expectedAgent, nextAgent, updatedAtMs) {
      let saved = false
      transaction(db, () => {
        const current = getBotStmt.get(row.id)
        if (row.scope !== 'bot' || current?.agent_kind !== expectedAgent || !defaults.save(row)) return
        if (nextAgent !== expectedAgent) {
          db.prepare('UPDATE bots SET agent_kind=?, updated_at_ms=? WHERE bot_id=?')
            .run(nextAgent, updatedAtMs, row.id)
        }
        saved = true
      })
      return saved
    },

    upsertBot(bot: BotRecord): void {
      upsertBotStmt.run(
        bot.botId,
        bot.name,
        bot.purpose,
        bot.icon ?? null,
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
      usage.close()
      db.close()
    }
  }
}
