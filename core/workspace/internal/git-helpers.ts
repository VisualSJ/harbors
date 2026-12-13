import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHarborError, err, ok } from '@harbor/contracts'
import type { Result, WorkspaceDiffFile } from '@harbor/contracts'

const execFileAsync = promisify(execFile)

export type GitCommandResult =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly stderr: string; readonly code: number | null }

export async function runGit(
  cwd: string, args: readonly string[], limits?: { maxBuffer: number; timeout: number }
): Promise<GitCommandResult> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      env: { ...process.env, LC_ALL: 'C' },
      maxBuffer: limits?.maxBuffer ?? 10 * 1024 * 1024,
      timeout: limits?.timeout
    })
    return { ok: true, stdout }
  } catch (error) {
    const e = error as { stderr?: string; message?: string; code?: number | string }
    return {
      ok: false,
      stderr: e.stderr ?? e.message ?? 'git command failed',
      code: typeof e.code === 'number' ? e.code : null
    }
  }
}

export async function isGitRepo(dirPath: string): Promise<Result<boolean>> {
  const res = await runGit(dirPath, ['rev-parse', '--is-inside-work-tree'])
  if (res.ok) return ok(res.stdout.trim() === 'true')
  if (res.code === 128 && res.stderr.startsWith('fatal: not a git repository')) return ok(false)
  return err(createHarborError('INTERNAL', res.stderr.trim() || 'Git unavailable'))
}

export async function hasGitHead(dirPath: string): Promise<boolean> {
  const res = await runGit(dirPath, ['rev-parse', '--verify', 'HEAD'])
  return res.ok
}

export async function getCurrentBranch(dirPath: string): Promise<string> {
  const res = await runGit(dirPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!res.ok) {
    const sym = await runGit(dirPath, ['symbolic-ref', '--short', 'HEAD'])
    if (sym.ok && sym.stdout.trim() !== '') {
      return sym.stdout.trim()
    }
    return 'main'
  }
  const branch = res.stdout.trim()
  return branch === '' ? 'detached' : branch
}

export async function listGitWorktrees(repoPath: string): Promise<readonly string[]> {
  const res = await runGit(repoPath, ['worktree', 'list', '--porcelain', '-z'])
  if (!res.ok) return []

  const paths: string[] = []
  for (const line of res.stdout.split('\0')) {
    if (line.startsWith('worktree ')) {
      const worktreePath = line.slice('worktree '.length)
      if (worktreePath !== '') {
        paths.push(worktreePath)
      }
    }
  }
  return paths
}

function parsePorcelainStatus(xy: string): WorkspaceDiffFile['status'] {
  if (xy === '??') return 'untracked'
  if (xy.includes('R')) return 'renamed'
  if (xy.includes('D')) return 'deleted'
  if (xy.includes('A')) return 'added'
  return 'modified'
}

const DIFF_LIMITS = { maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }
const MAX_FILE_PATCH_BYTES = 128 * 1024
const MAX_PATCH_BYTES = 1024 * 1024
const MAX_LIST_BYTES = 4 * 1024 * 1024
const MAX_PATCH_LINES = 2500
const DIFF_ARGS = [
  'diff', '-z', '--no-color', '--no-relative', '--no-ext-diff', '--no-textconv', '--submodule=short'
]

interface Counts {
  additions: number
  deletions: number
}

function addNumstat(output: string, stats: Map<string, Counts>) {
  const fields = output.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const row = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]!)
    if (!row) continue
    // In -z format a rename/copy has an empty path, then old and new NUL fields.
    let path = row[3]
    if (!path) {
      i += 2
      path = fields[i]
    }
    if (!path) continue
    const previous = stats.get(path)
    stats.set(path, {
      additions: (previous?.additions ?? 0) + (Number(row[1]) || 0),
      deletions: (previous?.deletions ?? 0) + (Number(row[2]) || 0)
    })
  }
}

// Git emits all raw records first, then the corresponding unified patches in
// order. Use NUL-delimited names, never parse quoted names out of patch headers.
function readPatches(output: string): Map<string, string> {
  const marker = '\0\0diff --git '
  const boundary = output.indexOf(marker)
  if (boundary < 0) return new Map()
  const records = output.slice(0, boundary).split('\0')
  const blocks = output.slice(boundary + marker.length).split('\ndiff --git ')
  const patches = new Map<string, string>()
  let block = 0
  for (let i = 0; i < records.length;) {
    const header = /^:([0-7]{6}) ([0-7]{6}) \S+ \S+ ([ACDMRT])\d*$/.exec(records[i++]!)
    if (!header) return new Map()
    const kind = header[3]
    if (kind === 'C' || kind === 'R') i++
    const path = records[i++]
    if (!path) return new Map()
    // Type changes (e.g. regular file to symlink) produce delete + add blocks.
    if (kind === 'T') {
      block += 2
      continue
    }
    const body = blocks[block++]
    const regular = [header[1], header[2]].every(mode => mode === '000000' || mode?.startsWith('100'))
    if (!regular || !body || !body.includes('\n@@ ') || body.includes('\0') ||
        body.includes('\ufffd') || path.includes('\ufffd')) continue
    patches.set(path, 'diff --git ' + body)
  }
  // Conflicts or unexpected Git formats must never attach text to the wrong file.
  return block === blocks.length ? patches : new Map()
}

export async function getGitDiff(workspacePath: string): Promise<Result<readonly WorkspaceDiffFile[]>> {
  // A registered workspace may be a subdirectory of a larger Git repository.
  const statusRes = await runGit(workspacePath, ['status', '--porcelain=v1', '-z', '-uall', '--', '.'], DIFF_LIMITS)
  if (!statusRes.ok) {
    return err(createHarborError('INTERNAL', 'Failed to read git status: ' + statusRes.stderr.trim().slice(0, 1024)))
  }
  if (!statusRes.stdout) return ok([])

  const stats = new Map<string, Counts>()
  const patches = new Map<string, string>()
  // Before the initial commit retain the existing staged + unstaged accounting.
  const comparisons = await hasGitHead(workspacePath) ? [['HEAD']] : [['--cached'], []]
  for (const args of comparisons) {
    const summary = await runGit(workspacePath, [...DIFF_ARGS, '--numstat', ...args, '--', '.'], DIFF_LIMITS)
    if (!summary.ok || !summary.stdout) continue
    addNumstat(summary.stdout, stats)
    // One bounded patch process per comparison, independent of file count. No
    // paths from the browser, status or filesystem are passed back to Git.
    const diff = await runGit(workspacePath, [...DIFF_ARGS, '--raw', '--patch', '--unified=3', ...args, '--', '.'], DIFF_LIMITS)
    if (!diff.ok) continue
    for (const [path, patch] of readPatches(diff.stdout)) {
      const previous = patches.get(path)
      patches.set(path, previous ? previous + '\n' + patch : patch)
    }
  }

  const files: WorkspaceDiffFile[] = []
  const entries = statusRes.stdout.split('\0')
  let listBytes = 2
  let patchBytes = 0
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const path = entry.slice(3)
    // Porcelain v1 -z orders rename/copy names destination first.
    if (xy.includes('R') || xy.includes('C')) i++
    const status = parsePorcelainStatus(xy)
    const counts = stats.get(path)
    const file = { path, status, additions: counts?.additions ?? 0, deletions: counts?.deletions ?? 0 }
    // Count JSON escapes, not UTF-16 characters. Keep room for protocol framing.
    listBytes += Buffer.byteLength(JSON.stringify(file)) + 1
    if (listBytes > MAX_LIST_BYTES) {
      return err(createHarborError('BACKPRESSURE', 'Workspace diff file list exceeds the response limit'))
    }
    const patch = status === 'untracked' ? undefined : patches.get(path)
    if (patch && patch.length <= MAX_FILE_PATCH_BYTES && patch.split('\n', MAX_PATCH_LINES + 1).length <= MAX_PATCH_LINES) {
      const extra = Buffer.byteLength(JSON.stringify({ patch }))
      if (extra <= MAX_FILE_PATCH_BYTES && patchBytes + extra <= MAX_PATCH_BYTES) {
        files.push({ ...file, patch })
        patchBytes += extra
        continue
      }
    }
    files.push(file)
  }
  return ok(files)
}
