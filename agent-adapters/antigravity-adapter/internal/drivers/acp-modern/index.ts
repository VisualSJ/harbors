import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createHarborError,
  err,
  ok,
  type ExternalAgentSessionSummary,
  type IStructuredAgentSession,
  type Result,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { createAcpRpcTransport, performAcpHandshake } from '../../acp-client.js'
import { resolveAntigravityBinary } from '../../binary.js'
import {
  listAntigravitySessionsViaAcp,
  listCachedAntigravitySessions,
  type ListAntigravitySessionsOptions
} from '../../external-discovery.js'
import { ANTIGRAVITY_EFFORT_LEVELS } from '../../models.js'
import { attachAntigravityProcess, spawnAntigravityProcess } from '../../process.js'
import { createAntigravitySession } from '../../session.js'

export { ANTIGRAVITY_EFFORT_LEVELS }

export function buildModernAntigravityArgs(
  options: StructuredAgentSpawnOptions
): readonly string[] {
  if (options.argsOverride !== undefined) {
    return options.argsOverride
  }
  const args = ['acp']
  if (options.replyOnly) {
    return args
  }
  if (options.safetyMode === 'bypass') {
    args.push('--dangerously-skip-permissions')
  }
  if (options.attachmentDir) {
    args.push('--add-dir', options.attachmentDir)
  }
  return args
}

function resolveSummariesDbPath(env?: Readonly<Record<string, string>>): string {
  const explicitAppData = env?.AGY_APP_DATA_DIR?.trim() || process.env.AGY_APP_DATA_DIR?.trim()
  if (explicitAppData) {
    return path.join(path.resolve(explicitAppData), 'conversation_summaries.db')
  }
  const home = env?.HOME?.trim() || process.env.HOME?.trim() || homedir()
  const geminiDir = env?.AGY_GEMINI_DIR?.trim() || '.gemini'
  return path.join(home, geminiDir, 'antigravity-cli', 'conversation_summaries.db')
}

function matchesWorkspaceUris(rawUrisJson: string, normalizedTargetCwd: string): boolean {
  if (!rawUrisJson) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(rawUrisJson)
  } catch {
    return false
  }
  if (!Array.isArray(parsed)) return false
  for (const item of parsed) {
    if (typeof item !== 'string' || !item.trim()) continue
    try {
      if (item.startsWith('file://')) {
        const fsPath = path.resolve(fileURLToPath(item))
        if (fsPath === normalizedTargetCwd) return true
      } else if (path.resolve(item) === normalizedTargetCwd) {
        return true
      }
    } catch {
      // ignore invalid URI
    }
  }
  return false
}

export async function tryReadLocalAntigravitySummariesDb(
  targetCwd: string,
  env?: Readonly<Record<string, string>>,
  maxRows = 250
): Promise<readonly ExternalAgentSessionSummary[] | null> {
  const dbPath = resolveSummariesDbPath(env)
  try {
    if (!existsSync(dbPath)) return null
    const lst = lstatSync(dbPath)
    if (lst.isSymbolicLink() || !lst.isFile()) return null
  } catch {
    return null
  }

  try {
    const sqlite = await import('node:sqlite')
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris
             FROM conversation_summaries
            WHERE killed = 0 AND non_top_level = 0
            ORDER BY last_modified_time DESC
            LIMIT ?`
        )
        .all(maxRows) as Array<{
        conversation_id?: unknown
        title?: unknown
        preview?: unknown
        last_modified_time?: unknown
        workspace_uris?: unknown
      }>

      const normalizedTarget = path.resolve(targetCwd)
      const summaries: ExternalAgentSessionSummary[] = []
      for (const row of rows) {
        const sid =
          typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
        if (!sid) continue
        const urisRaw = typeof row.workspace_uris === 'string' ? row.workspace_uris : ''
        if (!matchesWorkspaceUris(urisRaw, normalizedTarget)) continue
        const rawTitle =
          (typeof row.title === 'string' && row.title.trim()) ||
          (typeof row.preview === 'string' && row.preview.trim()) ||
          ''
        const cleanTitle =
          rawTitle.replace(/\s+/g, ' ').slice(0, 80) || `Antigravity (${sid.slice(0, 8)})`
        const modRaw =
          typeof row.last_modified_time === 'string' ? row.last_modified_time : ''
        const parsedTs = modRaw ? Date.parse(modRaw) : Number.NaN
        summaries.push({
          externalSessionId: sid,
          agentKind: 'antigravity',
          cwd: normalizedTarget,
          title: cleanTitle,
          ...(Number.isFinite(parsedTs) ? { updatedAtMs: parsedTs } : {})
        })
      }
      summaries.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
      return summaries
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

export async function listModernAntigravityExternalSessions(
  listOpts: ListAntigravitySessionsOptions
): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
  return listCachedAntigravitySessions(listOpts, async (opts) => {
    // Fast zero-subprocess SQLite summary index read for default `agy >=1.6.0` installations
    if (!opts.commandOverride) {
      const fastSummaries = await tryReadLocalAntigravitySummariesDb(opts.cwd, opts.env)
      if (fastSummaries !== null) {
        return ok(fastSummaries)
      }
    }
    return listAntigravitySessionsViaAcp(opts)
  })
}

export async function spawnModernAntigravitySession(
  options: StructuredAgentSpawnOptions,
  resolvedBinary?: string | null
): Promise<Result<IStructuredAgentSession>> {
  const command =
    resolvedBinary ??
    (await resolveAntigravityBinary({
      commandOverride: options.commandOverride,
      env: options.env
    })) ??
    options.commandOverride ??
    'agy'
  const args = buildModernAntigravityArgs(options)
  const spawned = await spawnAntigravityProcess({
    sessionId: options.sessionId,
    command,
    args,
    cwd: options.cwd,
    env: options.env,
    processHost: options.processHost,
    meta: {
      kind: 'pipe',
      agentKind: 'antigravity',
      workspaceId: options.workspaceId,
      cwd: options.cwd,
      command,
      args,
      custom: { driver: 'acp-modern' }
    },
    missingCommandHint: `Executable "${options.commandOverride ?? 'agy'}" was not found on PATH. Install Antigravity CLI (agy) or specify a command override.`,
    launchErrorPrefix: 'Failed to launch Antigravity CLI: '
  })
  if (!spawned.ok) {
    return spawned
  }

  const proc = spawned.value
  const transport = createAcpRpcTransport(proc)
  const spawnReady = await proc.waitForSpawn()
  if (!spawnReady.ok) {
    return spawnReady
  }
  const handshake = await performAcpHandshake(proc, transport, options)
  if (!handshake.ok) {
    return handshake
  }

  return createAntigravitySession(proc, transport, handshake.value, options, args, {
    driverId: 'acp-modern'
  })
}

export async function attachModernAntigravitySession(
  options: StructuredAgentAttachOptions
): Promise<Result<IStructuredAgentSession>> {
  const acpSessionId = options.hostedProcess.meta.externalSessionId
  if (!acpSessionId) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Cannot reattach Antigravity session "${options.hostedProcess.sessionId}": missing externalSessionId metadata`
      )
    )
  }

  const attached = await options.processHost.attach(
    options.hostedProcess.sessionId,
    options.hostedProcess.meta.ackSeq ?? 0
  )
  if (!attached.ok) {
    return attached
  }

  const proc = attachAntigravityProcess(attached.value, options.processHost)
  const transport = createAcpRpcTransport(proc, { startInRuntimePhase: true })
  return createAntigravitySession(
    proc,
    transport,
    { acpSessionId, sessionNewResult: null },
    {
      sessionId: options.hostedProcess.sessionId,
      acpSessionId,
      sessionNewResult: null,
      reattachFrom: attached.value.info
    },
    undefined,
    { driverId: 'acp-modern' }
  )
}
