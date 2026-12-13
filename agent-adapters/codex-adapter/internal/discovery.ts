import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { ExternalAgentSessionSummary } from '@harbor/contracts'
import { asRecord, asString } from '../../event-normalizer/index.js'
import { isCodexThreadId } from './exec-session.js'

export interface CodexDiscoveryLimits {
  readonly maxDepth?: number
  readonly maxCandidates?: number
  readonly maxHeaderBytes?: number
  readonly maxHeaderLines?: number
  readonly chunkBytes?: number
}

const DEFAULT_MAX_DEPTH = 4
const DEFAULT_MAX_CANDIDATES = 40
const DEFAULT_MAX_HEADER_BYTES = 256 * 1024
const DEFAULT_MAX_HEADER_LINES = 30
const DEFAULT_CHUNK_BYTES = 16 * 1024

interface ResolvedDiscoveryLimits {
  readonly maxDepth: number
  readonly maxCandidates: number
  readonly maxHeaderBytes: number
  readonly maxHeaderLines: number
  readonly chunkBytes: number
}

function resolveLimits(limits?: CodexDiscoveryLimits): ResolvedDiscoveryLimits {
  const clampPositive = (value: number | undefined, fallback: number): number =>
    value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback
  const maxDepth =
    limits?.maxDepth !== undefined && Number.isFinite(limits.maxDepth)
      ? Math.max(0, Math.floor(limits.maxDepth))
      : DEFAULT_MAX_DEPTH
  return {
    maxDepth,
    maxCandidates: clampPositive(limits?.maxCandidates, DEFAULT_MAX_CANDIDATES),
    maxHeaderBytes: clampPositive(limits?.maxHeaderBytes, DEFAULT_MAX_HEADER_BYTES),
    maxHeaderLines: clampPositive(limits?.maxHeaderLines, DEFAULT_MAX_HEADER_LINES),
    chunkBytes: clampPositive(limits?.chunkBytes, DEFAULT_CHUNK_BYTES)
  }
}

async function collectJsonlFiles(rootDir: string, maxDepth: number): Promise<string[]> {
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

function extractUserPromptText(
  type: string | undefined,
  rec: Record<string, unknown>,
  payload: Record<string, unknown> | null
): string | undefined {
  const direct = asString(payload?.message) ?? asString(rec.prompt)
  if (direct && direct.trim().length > 0) {
    return direct
  }

  if (type === 'event_msg' && asString(payload?.type) === 'user_message') {
    const text = asString(payload?.text) ?? asString(payload?.content)
    if (text && text.trim().length > 0) {
      return text
    }
  }

  if (type === 'response_item' && asString(payload?.role) === 'user') {
    const content = payload?.content
    if (typeof content === 'string' && content.trim().length > 0) {
      return content
    }
    if (Array.isArray(content)) {
      for (const item of content) {
        if (typeof item === 'string' && item.trim().length > 0) {
          return item
        }
        const itemRec = asRecord(item)
        const text = asString(itemRec?.text) ?? asString(itemRec?.input_text)
        if (text && text.trim().length > 0) {
          return text
        }
      }
    }
  }

  return undefined
}

interface ParsedRolloutHeader {
  readonly sessionId: string
  readonly sessionCwd: string
  readonly firstPrompt?: string
}

async function scanRolloutHeader(
  file: string,
  size: number,
  normalizedTarget: string,
  seenIds: ReadonlySet<string>,
  limits: ResolvedDiscoveryLimits
): Promise<ParsedRolloutHeader | null> {
  if (size <= 0) return null

  const maxBytesToRead = Math.min(size, limits.maxHeaderBytes)
  const handle = await fs.open(file, 'r')
  try {
    let sessionId: string | undefined
    let sessionCwd: string | undefined
    let firstPrompt: string | undefined
    let totalBytesRead = 0
    let linesScanned = 0
    let pendingParts: Buffer[] = []
    let stoppedEarly: 'complete' | 'rejected' | null = null

    const processLine = (rawLine: string): void => {
      const cleaned = (linesScanned === 0 ? rawLine.replace(/^\uFEFF/, '') : rawLine).replace(
        /\r$/,
        ''
      )
      linesScanned += 1
      if (!cleaned.trim()) return

      let parsed: unknown
      try {
        parsed = JSON.parse(cleaned)
      } catch {
        return
      }
      const rec = asRecord(parsed)
      if (!rec) return
      const type = asString(rec.type)
      const payload = asRecord(rec.payload)

      if (type === 'session_meta' || type === 'thread.started') {
        sessionId =
          sessionId ??
          asString(payload?.id) ??
          asString(rec.thread_id) ??
          asString(rec.id)
        sessionCwd = sessionCwd ?? asString(payload?.cwd) ?? asString(rec.cwd)

        // Bail out immediately once header metadata proves this rollout is ineligible.
        if (sessionCwd !== undefined && path.resolve(sessionCwd) !== normalizedTarget) {
          stoppedEarly = 'rejected'
          return
        }
        if (sessionId !== undefined) {
          const trimmedId = sessionId.trim()
          if (!isCodexThreadId(trimmedId) || seenIds.has(trimmedId)) {
            stoppedEarly = 'rejected'
            return
          }
        }
      }

      if (!firstPrompt) {
        const msgText = extractUserPromptText(type, rec, payload)
        if (msgText && msgText.trim().length > 0) {
          firstPrompt = msgText.trim().replace(/\s+/g, ' ').slice(0, 72)
        }
      }

      if (sessionId && sessionCwd && firstPrompt) {
        stoppedEarly = 'complete'
      }
    }

    while (
      totalBytesRead < maxBytesToRead &&
      linesScanned < limits.maxHeaderLines &&
      stoppedEarly === null
    ) {
      const toRead = Math.min(limits.chunkBytes, maxBytesToRead - totalBytesRead)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buf, 0, toRead, totalBytesRead)
      if (!bytesRead) break
      totalBytesRead += bytesRead

      const chunk = bytesRead === toRead ? buf : buf.subarray(0, bytesRead)
      let start = 0
      for (let nl = chunk.indexOf(10, start); nl !== -1; nl = chunk.indexOf(10, start)) {
        const segment = chunk.subarray(start, nl)
        let line: string
        if (pendingParts.length > 0) {
          pendingParts.push(segment)
          line = Buffer.concat(pendingParts).toString('utf8')
          pendingParts = []
        } else {
          line = segment.toString('utf8')
        }
        processLine(line)
        start = nl + 1
        if (linesScanned >= limits.maxHeaderLines || stoppedEarly !== null) {
          break
        }
      }

      if (stoppedEarly === null && linesScanned < limits.maxHeaderLines && start < chunk.length) {
        pendingParts.push(chunk.subarray(start))
      }
    }

    // A final line without LF is valid at EOF, never at the byte limit of a larger file.
    if (
      stoppedEarly === null &&
      linesScanned < limits.maxHeaderLines &&
      pendingParts.length > 0 &&
      totalBytesRead === size
    ) {
      processLine(Buffer.concat(pendingParts).toString('utf8'))
    }

    if (stoppedEarly === 'rejected') return null

    const trimmedId = sessionId?.trim()
    if (!trimmedId || !isCodexThreadId(trimmedId) || seenIds.has(trimmedId)) return null
    // Truncated or missing metadata cannot establish ownership of this project.
    if (!sessionCwd || path.resolve(sessionCwd) !== normalizedTarget) return null

    return { sessionId: trimmedId, sessionCwd, firstPrompt }
  } finally {
    await handle.close()
  }
}

export async function discoverCodexRolloutSessions(
  targetCwd: string,
  codexHomeOverride?: string,
  limits?: CodexDiscoveryLimits
): Promise<readonly ExternalAgentSessionSummary[]> {
  const resolved = resolveLimits(limits)
  const codexHome =
    codexHomeOverride?.trim() || process.env.CODEX_HOME?.trim() || path.join(homedir(), '.codex')
  const sessionsDir = path.join(codexHome, 'sessions')
  const files = await collectJsonlFiles(sessionsDir, resolved.maxDepth)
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

  for (const entry of withMtime.slice(0, resolved.maxCandidates)) {
    let header: ParsedRolloutHeader | null
    try {
      header = await scanRolloutHeader(entry.file, entry.size, normalizedTarget, seenIds, resolved)
    } catch {
      continue
    }
    if (!header) continue

    seenIds.add(header.sessionId)
    summaries.push({
      externalSessionId: header.sessionId,
      agentKind: 'codex',
      cwd: header.sessionCwd,
      title: header.firstPrompt || `Codex (${header.sessionId.slice(0, 8)})`,
      updatedAtMs: Math.round(entry.mtimeMs)
    })
  }

  return summaries
}
