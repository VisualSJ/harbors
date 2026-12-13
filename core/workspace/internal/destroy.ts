import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHarborError, err, ok } from '@harbor/contracts'
import type { ISessionStorage, Result, WorkspaceInfo, WorktreeRemoveInput } from '@harbor/contracts'
import { listGitWorktrees, runGit } from './git-helpers.js'
import { assertSafeWorktreeRemoval } from './removal-safety.js'

type RemovalContext = {
  storage: ISessionStorage
  removalsDir: string
  worktreesRoot: string
}

async function missing(file: string): Promise<boolean> {
  try {
    await fs.lstat(file)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

// Reconcile metadata only. Never replay a filesystem or branch deletion from JSON.
export async function recoverWorkspaceRemovals({ storage, removalsDir }: Pick<RemovalContext, 'storage' | 'removalsDir'>): Promise<void> {
  for (const name of await fs.readdir(removalsDir)) {
    if (!/^ws_[\w-]+\.json$/.test(name)) continue
    const file = path.join(removalsDir, name)
    const id = name.slice(0, -5)
    const ws = storage.getWorkspace(id)
    if (ws) {
      const record = JSON.parse(await fs.readFile(file, 'utf8'))
      if (record.workspaceId !== id || record.path !== ws.path || record.repoPath !== ws.repoPath || ws.isMainWorktree) {
        throw new Error('Inconsistent workspace removal record: ' + name)
      }
      if (await missing(ws.path)) storage.deleteWorkspace(id)
    }
    await fs.unlink(file)
  }
}

export async function destroyWorktree(
  context: RemovalContext,
  ws: WorkspaceInfo,
  input: WorktreeRemoveInput,
  homeDir: string
): Promise<Result<void>> {
  const { storage, worktreesRoot, removalsDir } = context
  const unsafe = (message: string) => err(createHarborError('UNSAFE_PATH', message))
  const conflict = (message: string) => err(createHarborError('CONFLICT', message))
  const root = await fs.realpath(worktreesRoot)
  const target = await fs.realpath(ws.path)
  const repo = await fs.realpath(ws.repoPath)
  if (path.dirname(path.dirname(target)) !== root || path.basename(target) !== ws.name ||
      path.resolve(worktreesRoot, path.basename(path.dirname(target)), ws.name) !== ws.path ||
      !/^ws_[\w-]+$/.test(ws.workspaceId)) {
    return unsafe('Only managed worktrees can be destroyed')
  }
  const registered = await listGitWorktrees(repo)
  if (!registered.includes(target) || registered[0] === target) {
    return unsafe('Git did not confirm this linked worktree')
  }
  const otherPaths = storage.listWorkspaces().filter(w => w.workspaceId !== ws.workspaceId)
    .map(w => w.path)
  const check = assertSafeWorktreeRemoval({
    worktreePath: target, repoPath: repo, homeDir, isMainWorktree: ws.isMainWorktree,
    registeredWorktreePaths: [...registered, ...otherPaths]
  })
  if (!check.ok) return check
  const branch = await runGit(target, ['symbolic-ref', '--short', 'HEAD'])
  if (!branch.ok || branch.stdout.trim() !== ws.branch || ws.branch !== 'harbor/' + ws.name) {
    return unsafe('Worktree branch changed or is not managed by Harbors')
  }
  const status = await runGit(target, ['status', '--porcelain', '--ignored', '-uall', '--ignore-submodules=none'])
  if (!status.ok || status.stdout) return conflict('Cannot verify a clean worktree. Check modified, untracked and ignored files.')
  if (storage.listSessions().some(s => s.workspaceId === ws.workspaceId && s.management !== 'archived' && s.status !== 'exited')) {
    return conflict('Close all workspace sessions before destroying the worktree')
  }

  await fs.mkdir(removalsDir, { recursive: true })
  const record = path.join(removalsDir, ws.workspaceId + '.json')
  await fs.writeFile(record + '.tmp', JSON.stringify(ws), { mode: 0o600, flush: true })
  await fs.rename(record + '.tmp', record)
  // Let Git recheck locks and local changes. Never pass --force to worktree remove.
  const removed = await runGit(repo, ['worktree', 'remove', '--', target])
  if (!removed.ok && !(await missing(target))) {
    await fs.unlink(record)
    return conflict(removed.stderr)
  }
  storage.deleteWorkspace(ws.workspaceId)
  await fs.unlink(record)
  if (!removed.ok) return conflict('Worktree disappeared, check Git metadata: ' + removed.stderr)
  if (input.deleteBranch) {
    const deleted = await runGit(repo, ['branch', input.force ? '-D' : '-d', '--', ws.branch])
    if (!deleted.ok) return conflict('Worktree removed, branch retained: ' + deleted.stderr)
  }
  return ok(undefined)
}
