import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { ExternalAgentSessionSummary } from '@harbor/contracts'
import { asNumber, asRecord, asString } from '../../event-normalizer/index.js'

export interface ClaudeDiscoveryLimits {
  readonly maxCandidates?: number
  readonly maxHeaderBytes?: number
  readonly maxHeaderLines?: number
  readonly chunkBytes?: number
}

export interface ClaudeUsageBaseline {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly totalCostUsd?: number
  readonly lastResultUuid?: string
}

const DEFAULT_MAX_CANDIDATES = 40
const DEFAULT_MAX_HEADER_BYTES = 256 * 1024
const DEFAULT_MAX_HEADER_LINES = 40
const DEFAULT_CHUNK_BYTES = 16 * 1024
const MAX_BASELINE_TAIL_BYTES = 256 * 1024
const SAFE_CLAUDE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/

interface ResolvedClaudeDiscoveryLimits {
  readonly maxCandidates: number
  readonly maxHeaderBytes: number
  readonly maxHeaderLines: number
  readonly chunkBytes: number
}

function resolveLimits(limits?: ClaudeDiscoveryLimits): ResolvedClaudeDiscoveryLimits {
  const clamp = (v: number | undefined, fallback: number): number =>
    v !== undefined && Number.isFinite(v) ? Math.max(1, Math.floor(v)) : fallback
  return {
    maxCandidates: clamp(limits?.maxCandidates, DEFAULT_MAX_CANDIDATES),
    maxHeaderBytes: clamp(limits?.maxHeaderBytes, DEFAULT_MAX_HEADER_BYTES),
    maxHeaderLines: clamp(limits?.maxHeaderLines, DEFAULT_MAX_HEADER_LINES),
    chunkBytes: clamp(limits?.chunkBytes, DEFAULT_CHUNK_BYTES)
  }
}

export function resolveClaudeProjectsRoot(
  claudeConfigDirOverride?: string,
  env?: Readonly<Record<string, string | undefined>>
): string {
  const base =
    claudeConfigDirOverride?.trim() ||
    env?.CLAUDE_CONFIG_DIR?.trim() ||
    process.env.CLAUDE_CONFIG_DIR?.trim() ||
    path.join(homedir(), '.claude')
  return path.join(base, 'projects')
}

export function slugifyClaudeProjectPath(targetCwd: string): string {
  return path.resolve(targetCwd).replace(/[^a-zA-Z0-9]/g, '-')
}

function sanitizeUserPromptSnippet(raw: string): string | undefined {
  const stripped = raw
    .replace(/<(?:ide_opened_file|ide_selection|system-reminder|command-message|command-name|command-args)>[\s\S]*?<\/(?:ide_opened_file|ide_selection|system-reminder|command-message|command-name|command-args)>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.length > 0 ? stripped.slice(0, 72) : undefined
}

function extractClaudePromptText(rec: Record<string, unknown>): string | undefined {
  const directTitle = asString(rec.customTitle) ?? asString(rec.custom_title) ?? asString(rec.summary)
  if (directTitle && directTitle.trim().length > 0) {
    return directTitle.trim().replace(/\s+/g, ' ').slice(0, 72)
  }
  const type = asString(rec.type)
  const msg = asRecord(rec.message)
  const role = asString(msg?.role) ?? (type === 'user' ? 'user' : undefined)
  if (role !== 'user') return undefined
  if (rec.isMeta === true) return undefined

  const content = msg?.content ?? rec.content
  if (typeof content === 'string') {
    return sanitizeUserPromptSnippet(content)
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        const cleaned = sanitizeUserPromptSnippet(part)
        if (cleaned) return cleaned
        continue
      }
      const partRec = asRecord(part)
      if (!partRec || partRec.type === 'tool_result') continue
      const text = asString(partRec.text)
      if (text) {
        const cleaned = sanitizeUserPromptSnippet(text)
        if (cleaned) return cleaned
      }
    }
  }
  return undefined
}

interface ParsedClaudeSessionHeader {
  readonly sessionId: string
  readonly cwd: string
  readonly title?: string
}

async function scanClaudeTranscriptHeader(
  filePath: string,
  fileSize: number,
  fallbackSessionId: string,
  normalizedTarget: string,
  matchedByExactDirSlug: boolean,
  seenIds: ReadonlySet<string>,
  limits: ResolvedClaudeDiscoveryLimits
): Promise<ParsedClaudeSessionHeader | null> {
  if (fileSize <= 0) return null
  const maxBytes = Math.min(fileSize, limits.maxHeaderBytes)
  const handle = await fs.open(filePath, 'r')
  try {
    let sessionId: string | undefined
    let sessionCwd: string | undefined
    let title: string | undefined
    let totalBytesRead = 0
    let linesScanned = 0
    let pendingParts: Buffer[] = []
    let rejected = false
    let complete = false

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

      if (rec.isSidechain === true) {
        rejected = true
        return
      }

      const candidateSid = (asString(rec.sessionId) ?? asString(rec.session_id))?.trim()
      if (candidateSid && !sessionId) {
        if (!SAFE_CLAUDE_SESSION_ID_RE.test(candidateSid) || seenIds.has(candidateSid)) {
          rejected = true
          return
        }
        sessionId = candidateSid
      }

      const candidateCwd = asString(rec.cwd)?.trim()
      if (candidateCwd && !sessionCwd) {
        if (path.resolve(candidateCwd) !== normalizedTarget) {
          rejected = true
          return
        }
        sessionCwd = candidateCwd
      }

      if (!title) {
        title = extractClaudePromptText(rec)
      }

      if (sessionId && sessionCwd && title) {
        complete = true
      }
    }

    while (
      totalBytesRead < maxBytes &&
      linesScanned < limits.maxHeaderLines &&
      !rejected &&
      !complete
    ) {
      const toRead = Math.min(limits.chunkBytes, maxBytes - totalBytesRead)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buf, 0, toRead, totalBytesRead)
      if (!bytesRead) break
      totalBytesRead += bytesRead

      const chunk = bytesRead === toRead ? buf : buf.subarray(0, bytesRead)
      let start = 0
      for (let nl = chunk.indexOf(10, start); nl !== -1; nl = chunk.indexOf(10, start)) {
        const seg = chunk.subarray(start, nl)
        let line: string
        if (pendingParts.length > 0) {
          pendingParts.push(seg)
          line = Buffer.concat(pendingParts).toString('utf8')
          pendingParts = []
        } else {
          line = seg.toString('utf8')
        }
        processLine(line)
        start = nl + 1
        if (linesScanned >= limits.maxHeaderLines || rejected || complete) break
      }

      if (!rejected && !complete && linesScanned < limits.maxHeaderLines && start < chunk.length) {
        pendingParts.push(chunk.subarray(start))
      }
    }

    if (
      !rejected &&
      !complete &&
      linesScanned < limits.maxHeaderLines &&
      pendingParts.length > 0 &&
      totalBytesRead === fileSize
    ) {
      processLine(Buffer.concat(pendingParts).toString('utf8'))
    }

    if (rejected) return null

    const effectiveId = sessionId ?? (matchedByExactDirSlug ? fallbackSessionId : undefined)
    if (!effectiveId || !SAFE_CLAUDE_SESSION_ID_RE.test(effectiveId) || seenIds.has(effectiveId)) {
      return null
    }
    const effectiveCwd = sessionCwd ?? (matchedByExactDirSlug ? normalizedTarget : undefined)
    if (!effectiveCwd || path.resolve(effectiveCwd) !== normalizedTarget) {
      return null
    }

    return {
      sessionId: effectiveId,
      cwd: effectiveCwd,
      ...(title ? { title } : {})
    }
  } finally {
    await handle.close()
  }
}

export async function discoverClaudeExternalSessions(
  targetCwd: string,
  options?: {
    readonly claudeConfigDir?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly limits?: ClaudeDiscoveryLimits
  }
): Promise<readonly ExternalAgentSessionSummary[]> {
  const limits = resolveLimits(options?.limits)
  const projectsRoot = resolveClaudeProjectsRoot(options?.claudeConfigDir, options?.env)
  const normalizedTarget = path.resolve(targetCwd)
  const targetSlug = slugifyClaudeProjectPath(normalizedTarget)

  let projectDirs: import('node:fs').Dirent[]
  try {
    const rootLst = await fs.lstat(projectsRoot)
    if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) return []
    projectDirs = await fs.readdir(projectsRoot, { withFileTypes: true })
  } catch {
    return []
  }

  const orderedDirs = [...projectDirs]
    .filter((d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.'))
    .sort((a, b) => {
      const aMatch = a.name === targetSlug ? 0 : 1
      const bMatch = b.name === targetSlug ? 0 : 1
      return aMatch - bMatch || a.name.localeCompare(b.name)
    })

  const candidates: Array<{
    readonly filePath: string
    readonly stem: string
    readonly exactSlug: boolean
    readonly mtimeMs: number
    readonly size: number
  }> = []

  for (const dirEntry of orderedDirs) {
    const dirAbs = path.join(projectsRoot, dirEntry.name)
    let files: import('node:fs').Dirent[]
    try {
      const dirLst = await fs.lstat(dirAbs)
      if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) continue
      files = await fs.readdir(dirAbs, { withFileTypes: true })
    } catch {
      continue
    }
    const exactSlug = dirEntry.name === targetSlug
    for (const fileEntry of files) {
      if (!fileEntry.isFile() || fileEntry.isSymbolicLink()) continue
      if (!fileEntry.name.endsWith('.jsonl')) continue
      if (fileEntry.name.startsWith('agent-')) continue
      const stem = fileEntry.name.slice(0, -'.jsonl'.length)
      if (!SAFE_CLAUDE_SESSION_ID_RE.test(stem)) continue
      const fileAbs = path.join(dirAbs, fileEntry.name)
      try {
        const st = await fs.lstat(fileAbs)
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) continue
        candidates.push({
          filePath: fileAbs,
          stem,
          exactSlug,
          mtimeMs: st.mtimeMs,
          size: st.size
        })
      } catch {
        // ignore vanished file
      }
    }
  }

  if (candidates.length === 0) return []

  candidates.sort((a, b) => {
    if (a.exactSlug !== b.exactSlug) return a.exactSlug ? -1 : 1
    return b.mtimeMs - a.mtimeMs
  })

  const summaries: ExternalAgentSessionSummary[] = []
  const seenIds = new Set<string>()

  for (const candidate of candidates.slice(0, limits.maxCandidates)) {
    try {
      const header = await scanClaudeTranscriptHeader(
        candidate.filePath,
        candidate.size,
        candidate.stem,
        normalizedTarget,
        candidate.exactSlug,
        seenIds,
        limits
      )
      if (!header) continue
      seenIds.add(header.sessionId)
      summaries.push({
        externalSessionId: header.sessionId,
        agentKind: 'claude',
        cwd: header.cwd,
        title: header.title || `Claude (${header.sessionId.slice(0, 8)})`,
        updatedAtMs: Math.round(candidate.mtimeMs)
      })
    } catch {
      // ignore corrupted file
    }
  }

  summaries.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
  return summaries
}

export async function readClaudeSessionUsageBaseline(
  externalSessionId: string,
  targetCwd: string,
  options?: {
    readonly claudeConfigDir?: string
    readonly env?: Readonly<Record<string, string | undefined>>
  }
): Promise<ClaudeUsageBaseline | undefined> {
  const trimmedId = externalSessionId.trim()
  if (!SAFE_CLAUDE_SESSION_ID_RE.test(trimmedId)) return undefined

  const projectsRoot = resolveClaudeProjectsRoot(options?.claudeConfigDir, options?.env)
  const targetSlug = slugifyClaudeProjectPath(targetCwd)
  const candidatePaths: string[] = [path.join(projectsRoot, targetSlug, `${trimmedId}.jsonl`)]

  try {
    const dirs = await fs.readdir(projectsRoot, { withFileTypes: true })
    for (const d of dirs) {
      if (d.isDirectory() && !d.isSymbolicLink() && d.name !== targetSlug) {
        candidatePaths.push(path.join(projectsRoot, d.name, `${trimmedId}.jsonl`))
      }
    }
  } catch {
    return undefined
  }

  for (const candidatePath of candidatePaths) {
    try {
      const st = await fs.lstat(candidatePath)
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) continue
      const readLen = Math.min(st.size, MAX_BASELINE_TAIL_BYTES)
      const offset = Math.max(0, st.size - readLen)
      const handle = await fs.open(candidatePath, 'r')
      let tailText = ''
      try {
        const buf = Buffer.allocUnsafe(readLen)
        const { bytesRead } = await handle.read(buf, 0, readLen, offset)
        tailText = buf.subarray(0, bytesRead).toString('utf8')
      } finally {
        await handle.close()
      }

      const lines = tailText.split(/\r?\n/)
      if (offset > 0 && lines.length > 1) {
        lines.shift()
      }
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]?.trim()
        if (!line) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        const rec = asRecord(parsed)
        if (!rec || asString(rec.type) !== 'result') continue
        const usageRec = asRecord(rec.usage)
        const inputTokens = asNumber(usageRec?.input_tokens)
        const outputTokens = asNumber(usageRec?.output_tokens)
        if (inputTokens === undefined || outputTokens === undefined) continue
        const cacheReadTokens = asNumber(usageRec?.cache_read_input_tokens) ?? 0
        const totalCostUsd = asNumber(rec.total_cost_usd) ?? asNumber(rec.totalCostUsd)
        const lastResultUuid = asString(rec.uuid)
        return {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
          ...(lastResultUuid ? { lastResultUuid } : {})
        }
      }
    } catch {
      continue
    }
  }

  return undefined
}
