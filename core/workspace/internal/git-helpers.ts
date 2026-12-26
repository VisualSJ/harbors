import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHarborError, err, ok } from '@harbor/contracts'
import type { Result } from '@harbor/contracts'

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

export async function getCurrentBranch(dirPath: string): Promise<string> {
  const res = await runGit(dirPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!res.ok) {
    const sym = await runGit(dirPath, ['symbolic-ref', '--short', 'HEAD'])
    if (sym.ok && sym.stdout.trim() !== '') {
      return sym.stdout.trim()
    }
    return ''
  }
  const branch = res.stdout.trim()
  return !branch || branch === 'HEAD' ? 'detached' : branch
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
