import path from 'node:path'
import { createHarborError, err, ok } from '@harbor/contracts'
import type { Result } from '@harbor/contracts'

export interface SafeWorktreeRemovalCheck {
  readonly worktreePath: string
  readonly repoPath: string
  readonly homeDir: string
  readonly isMainWorktree: boolean
  readonly registeredWorktreePaths: readonly string[]
}

function isSameOrAncestor(candidateAncestor: string, candidateDescendant: string): boolean {
  const rel = path.relative(candidateAncestor, candidateDescendant)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return false
  return !path.isAbsolute(rel)
}

function isStrictlyInside(candidateChild: string, candidateParent: string): boolean {
  const rel = path.relative(candidateParent, candidateChild)
  if (rel === '') return false
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return false
  return !path.isAbsolute(rel)
}

export function isDangerousWorktreeRemovalPath(
  worktreePath: string,
  repoPath: string,
  homeDir: string
): boolean {
  if (!worktreePath || worktreePath.trim() === '') {
    return true
  }

  const resolvedTarget = path.resolve(worktreePath)

  // Block filesystem root (e.g. '/' on POSIX, 'C:\\' on Windows)
  if (path.parse(resolvedTarget).root === resolvedTarget) {
    return true
  }

  // Block user home directory and any ancestor of home directory
  if (homeDir && homeDir.trim() !== '') {
    const resolvedHome = path.resolve(homeDir)
    if (isSameOrAncestor(resolvedTarget, resolvedHome)) {
      return true
    }
  }

  // Block repository root and any ancestor of the repository root
  if (repoPath && repoPath.trim() !== '') {
    const resolvedRepo = path.resolve(repoPath)
    if (isSameOrAncestor(resolvedTarget, resolvedRepo)) {
      return true
    }
  }

  return false
}

export function assertSafeWorktreeRemoval(input: SafeWorktreeRemovalCheck): Result<void> {
  if (isDangerousWorktreeRemovalPath(input.worktreePath, input.repoPath, input.homeDir)) {
    return err(
      createHarborError('UNSAFE_PATH', 'Refusing to remove dangerous worktree path', {
        worktreePath: input.worktreePath,
        repoPath: input.repoPath
      })
    )
  }

  if (input.isMainWorktree) {
    return err(
      createHarborError('UNSAFE_PATH', 'Refusing to remove main worktree', {
        worktreePath: input.worktreePath
      })
    )
  }

  const resolvedTarget = path.resolve(input.worktreePath)
  const resolvedRegistered = input.registeredWorktreePaths
    .filter((p) => p.trim() !== '')
    .map((p) => path.resolve(p))

  if (!resolvedRegistered.includes(resolvedTarget)) {
    return err(
      createHarborError('UNSAFE_PATH', 'Refusing to remove unregistered worktree path', {
        worktreePath: input.worktreePath
      })
    )
  }

  for (const registeredPath of resolvedRegistered) {
    if (registeredPath !== resolvedTarget && isStrictlyInside(registeredPath, resolvedTarget)) {
      return err(
        createHarborError(
          'UNSAFE_PATH',
          'Refusing to remove worktree containing nested registered worktrees',
          {
            worktreePath: input.worktreePath,
            nestedWorktreePath: registeredPath
          }
        )
      )
    }
  }

  return ok(undefined)
}
