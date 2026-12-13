import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { ok, type AgentAdapterManifest, type ExternalAgentSessionSummary, type IAgentAdapter, type Result } from '@harbor/contracts'
import { asRecord, asString } from '../../event-normalizer/index.js'
import { createExecSession, isCodexThreadId } from './exec-session.js'

const CODEX_MANIFEST: AgentAdapterManifest = {
  kind: 'codex',
  displayName: 'Codex CLI',
  description: 'OpenAI coding agent for autonomous code edits and shell commands',
  defaultCommand: 'codex',
  supportsStructured: true,
  supportsPty: true,
  supportsResume: true,
  supportsConfig: true,
  supportsInterrupt: true,
  supportsExternalDiscovery: true,
  installHint: 'npm install -g @openai/codex',
  source: 'builtin'
}

async function collectJsonlFiles(rootDir: string, maxDepth = 4): Promise<string[]> {
  const found: string[] = []
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        found.push(fullPath)
      }
    }
  }
  await walk(rootDir, 0)
  return found
}

const MAX_HEADER_BYTES = 256 * 1024
const MAX_HEADER_LINES = 30

async function readRolloutHeader(file: string, size: number): Promise<string[]> {
  const handle = await fs.open(file, 'r')
  try {
    const prefix = Buffer.allocUnsafe(Math.min(size, MAX_HEADER_BYTES))
    const lines: string[] = []
    let offset = 0
    let start = 0
    while (offset < prefix.length) {
      const length = Math.min(16 * 1024, prefix.length - offset)
      const { bytesRead } = await handle.read(prefix, offset, length, offset)
      if (!bytesRead) break
      // Decode only complete lines, so a UTF-8 character may span any number of reads.
      const chunk = prefix.subarray(offset, offset + bytesRead)
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) {
        lines.push(prefix.toString('utf8', start, offset + i))
        if (lines.length === MAX_HEADER_LINES) return lines
        start = offset + i + 1
      }
      offset += bytesRead
    }
    // A final line without LF is valid at EOF, never at the byte limit of a larger file.
    if (start < offset && offset === size) lines.push(prefix.toString('utf8', start, offset))
    return lines
  } finally {
    await handle.close()
  }
}

async function discoverCodexRolloutSessions(
  targetCwd: string,
  codexHomeOverride?: string
): Promise<readonly ExternalAgentSessionSummary[]> {
  const codexHome = codexHomeOverride?.trim() || process.env.CODEX_HOME?.trim() || path.join(homedir(), '.codex')
  const sessionsDir = path.join(codexHome, 'sessions')
  const files = await collectJsonlFiles(sessionsDir, 4)
  if (files.length === 0) return []

  const withMtime: { file: string; mtimeMs: number; size: number }[] = []
  for (const file of files) {
    try {
      const { mtimeMs, size } = await fs.stat(file)
      withMtime.push({ file, mtimeMs, size })
    } catch {
      // Skip vanished file
    }
  }
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const normalizedTarget = path.resolve(targetCwd)
  const summaries: ExternalAgentSessionSummary[] = []
  const seenIds = new Set<string>()

  for (const entry of withMtime.slice(0, 40)) {
    let lines: string[]
    try {
      lines = await readRolloutHeader(entry.file, entry.size)
    } catch {
      continue
    }
    let sessionId: string | undefined
    let sessionCwd: string | undefined
    let firstPrompt: string | undefined

    for (const line of lines) {
      if (!line.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      const rec = asRecord(parsed)
      if (!rec) continue
      const type = asString(rec.type)
      const payload = asRecord(rec.payload)
      if (type === 'session_meta' || type === 'thread.started') {
        sessionId =
          sessionId ??
          asString(payload?.id) ??
          asString(rec.thread_id) ??
          asString(rec.id)
        sessionCwd = sessionCwd ?? asString(payload?.cwd) ?? asString(rec.cwd)
      }
      if (!firstPrompt) {
        const msgText =
          asString(payload?.message) ??
          asString(rec.prompt) ??
          (type === 'response_item' && asString(payload?.role) === 'user'
            ? asString(Array.isArray(payload?.content) ? asRecord(payload.content[0])?.text : undefined)
            : undefined)
        if (msgText && msgText.trim().length > 0) {
          firstPrompt = msgText.trim().replace(/\s+/g, ' ').slice(0, 72)
        }
      }
    }

    sessionId = sessionId?.trim()
    if (!sessionId || !isCodexThreadId(sessionId) || seenIds.has(sessionId)) continue
    // Truncated or missing metadata cannot establish ownership of this project.
    if (!sessionCwd || path.resolve(sessionCwd) !== normalizedTarget) continue
    seenIds.add(sessionId)
    summaries.push({
      externalSessionId: sessionId,
      agentKind: 'codex',
      cwd: sessionCwd,
      title: firstPrompt || `Codex (${sessionId.slice(0, 8)})`,
      updatedAtMs: Math.round(entry.mtimeMs)
    })
  }

  return summaries
}

export function createCodexAdapter(): IAgentAdapter {
  return {
    kind: 'codex',
    supportsStructured: true,
    manifest: CODEX_MANIFEST,

    spawnStructured: createExecSession,

    async listExternalSessions(listOpts: {
      readonly cwd: string
      readonly env?: Readonly<Record<string, string>>
    }): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
      const codexHome = listOpts.env?.CODEX_HOME
      const sessions = await discoverCodexRolloutSessions(listOpts.cwd, codexHome)
      return ok(sessions)
    }
  }
}
