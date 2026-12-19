import { execFile } from 'node:child_process'
import { readdir, realpath } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { promisify } from 'node:util'
import type { WorkspaceMentionEntry } from '@harbor/contracts'

const execFileAsync = promisify(execFile)

const IGNORED_SEGMENTS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.worktrees',
  '.next',
  '.turbo',
  '.cache',
  'target',
  '__pycache__',
  '.venv',
  'venv'
])

const CACHE_TTL_MS = 2_500
const MAX_FALLBACK_FILES = 4_000
const MAX_FALLBACK_DEPTH = 8
const DEFAULT_LIMIT = 35
const MAX_LIMIT = 60

interface CachedWorkspaceIndex {
  readonly expiresAtMs: number
  readonly entries: readonly WorkspaceMentionEntry[]
}

const indexCache = new Map<string, CachedWorkspaceIndex>()

function isSafeRelativePosixPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\0')) return false
  const parts = rel.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false
    if (IGNORED_SEGMENTS.has(part)) return false
  }
  return true
}

function buildEntriesFromFiles(relFiles: readonly string[]): readonly WorkspaceMentionEntry[] {
  const dirs = new Set<string>()
  const files: string[] = []
  const seenFiles = new Set<string>()

  for (const raw of relFiles) {
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
    if (!isSafeRelativePosixPath(normalized)) continue
    if (seenFiles.has(normalized)) continue
    seenFiles.add(normalized)
    files.push(normalized)

    const segments = normalized.split('/')
    let acc = ''
    for (let i = 0; i < segments.length - 1; i++) {
      acc = acc ? `${acc}/${segments[i]!}` : segments[i]!
      dirs.add(`${acc}/`)
    }
  }

  const out: WorkspaceMentionEntry[] = []
  for (const dir of dirs) {
    out.push({ path: dir, kind: 'directory' })
  }
  for (const file of files) {
    out.push({ path: file, kind: 'file' })
  }
  return out
}

async function listViaGit(rootDir: string): Promise<readonly string[] | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', rootDir, 'ls-files', '-co', '--exclude-standard', '-z'],
      {
        timeout: 1_500,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true
      }
    )
    return stdout.split('\0').filter((s) => s.length > 0)
  } catch {
    return null
  }
}

async function listViaBoundedWalk(rootDir: string): Promise<readonly string[]> {
  const files: string[] = []
  const queue: Array<{ readonly abs: string; readonly rel: string; readonly depth: number }> = [
    { abs: rootDir, rel: '', depth: 0 }
  ]

  while (queue.length > 0 && files.length < MAX_FALLBACK_FILES) {
    const current = queue.shift()!
    let dirents
    try {
      dirents = await readdir(current.abs, { withFileTypes: true })
    } catch {
      continue
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of dirents) {
      if (files.length >= MAX_FALLBACK_FILES) break
      if (IGNORED_SEGMENTS.has(dirent.name)) continue
      if (dirent.isSymbolicLink()) continue
      const nextRel = current.rel ? posix.join(current.rel, dirent.name) : dirent.name
      if (!isSafeRelativePosixPath(nextRel)) continue
      if (dirent.isDirectory()) {
        if (current.depth + 1 < MAX_FALLBACK_DEPTH) {
          queue.push({ abs: join(current.abs, dirent.name), rel: nextRel, depth: current.depth + 1 })
        }
      } else if (dirent.isFile()) {
        files.push(nextRel)
      }
    }
  }
  return files
}

async function loadWorkspaceIndex(rootDir: string): Promise<readonly WorkspaceMentionEntry[]> {
  const resolvedRoot = await realpath(rootDir)
  const now = Date.now()
  const cached = indexCache.get(resolvedRoot)
  if (cached && cached.expiresAtMs > now) {
    return cached.entries
  }

  const gitFiles = await listViaGit(resolvedRoot)
  const rawFiles = gitFiles ?? (await listViaBoundedWalk(resolvedRoot))
  const entries = buildEntriesFromFiles(rawFiles)
  indexCache.set(resolvedRoot, {
    expiresAtMs: now + CACHE_TTL_MS,
    entries
  })
  return entries
}

function scoreMentionEntry(entry: WorkspaceMentionEntry, lowerQuery: string): number {
  const cleanPath = entry.kind === 'directory' ? entry.path.slice(0, -1) : entry.path
  const lowerPath = cleanPath.toLowerCase()
  const slashIdx = lowerPath.lastIndexOf('/')
  const lowerBase = slashIdx === -1 ? lowerPath : lowerPath.slice(slashIdx + 1)
  const depth = cleanPath.split('/').length

  if (!lowerQuery) {
    // Empty query: surface shallow directories & root files cleanly
    return 1000 - depth * 40 + (entry.kind === 'directory' ? 10 : 0)
  }

  if (lowerBase === lowerQuery) return 5000 - depth * 10
  if (lowerBase.startsWith(lowerQuery)) return 4000 - depth * 10 - (lowerBase.length - lowerQuery.length)
  if (lowerPath.startsWith(lowerQuery)) return 3400 - depth * 10
  const baseSubIdx = lowerBase.indexOf(lowerQuery)
  if (baseSubIdx !== -1) return 2800 - baseSubIdx * 5 - depth * 10
  const pathSubIdx = lowerPath.indexOf(lowerQuery)
  if (pathSubIdx !== -1) return 2200 - pathSubIdx * 2 - depth * 10

  // Ordered subsequence fuzzy match across path
  let qi = 0
  let consecutiveBonus = 0
  let prevMatchIdx = -2
  for (let pi = 0; pi < lowerPath.length && qi < lowerQuery.length; pi++) {
    if (lowerPath[pi] === lowerQuery[qi]) {
      if (pi === prevMatchIdx + 1) consecutiveBonus += 12
      if (pi === 0 || lowerPath[pi - 1] === '/' || lowerPath[pi - 1] === '-' || lowerPath[pi - 1] === '_') {
        consecutiveBonus += 18
      }
      prevMatchIdx = pi
      qi++
    }
  }
  if (qi === lowerQuery.length) {
    return 1000 + consecutiveBonus - depth * 8 - Math.min(200, lowerPath.length)
  }
  return -1
}

export async function searchWorkspaceFiles(
  rootDir: string,
  options?: { readonly query?: string; readonly limit?: number }
): Promise<readonly WorkspaceMentionEntry[]> {
  const entries = await loadWorkspaceIndex(rootDir)
  const rawQuery = (options?.query ?? '').trim().replace(/^@+/, '').replace(/\\/g, '/').toLowerCase()
  const cleanQuery = rawQuery.endsWith('/') && rawQuery.length > 1 ? rawQuery.slice(0, -1) : rawQuery
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(options?.limit ?? DEFAULT_LIMIT)))

  const scored: Array<{ readonly entry: WorkspaceMentionEntry; readonly score: number }> = []
  for (const entry of entries) {
    const score = scoreMentionEntry(entry, cleanQuery)
    if (score >= 0) {
      scored.push({ entry, score })
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.entry.path.localeCompare(b.entry.path)
  })

  return scored.slice(0, limit).map((item) => item.entry)
}

export function clearWorkspaceFileSearchCache(): void {
  indexCache.clear()
}
