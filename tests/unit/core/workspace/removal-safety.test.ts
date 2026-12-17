import { describe, expect, it } from 'vitest'
import {
  assertSafeWorktreeRemoval,
  isDangerousWorktreeRemovalPath
} from '../../../../core/workspace/index.js'

const HOME = '/Users/alice'
const REPO = '/Users/alice/projects/harbors'
const VALID_WT = '/Users/alice/.harbor/worktrees/harbors/feat-1'

describe('worktree removal safety guards', () => {
  it('blocks empty path, root, home directory, repo root, and parent of repo', () => {
    expect(isDangerousWorktreeRemovalPath('', REPO, HOME)).toBe(true)
    expect(isDangerousWorktreeRemovalPath('   ', REPO, HOME)).toBe(true)
    expect(isDangerousWorktreeRemovalPath('/', REPO, HOME)).toBe(true)
    expect(isDangerousWorktreeRemovalPath(HOME, REPO, HOME)).toBe(true)
    expect(isDangerousWorktreeRemovalPath('/Users', REPO, HOME)).toBe(true)
    expect(isDangerousWorktreeRemovalPath(REPO, REPO, HOME)).toBe(true)
    expect(isDangerousWorktreeRemovalPath('/Users/alice/projects', REPO, HOME)).toBe(true)
    expect(isDangerousWorktreeRemovalPath(VALID_WT, REPO, HOME)).toBe(false)
  })

  it('blocks main worktree, unregistered path, and worktree containing nested registered worktrees', () => {
    const mainRes = assertSafeWorktreeRemoval({
      worktreePath: VALID_WT,
      repoPath: REPO,
      homeDir: HOME,
      isMainWorktree: true,
      registeredWorktreePaths: [REPO, VALID_WT]
    })
    expect(mainRes.ok).toBe(false)
    if (!mainRes.ok) expect(mainRes.error.code).toBe('UNSAFE_PATH')

    const unregisteredRes = assertSafeWorktreeRemoval({
      worktreePath: VALID_WT,
      repoPath: REPO,
      homeDir: HOME,
      isMainWorktree: false,
      registeredWorktreePaths: [REPO]
    })
    expect(unregisteredRes.ok).toBe(false)
    if (!unregisteredRes.ok) expect(unregisteredRes.error.code).toBe('UNSAFE_PATH')

    const nestedRes = assertSafeWorktreeRemoval({
      worktreePath: VALID_WT,
      repoPath: REPO,
      homeDir: HOME,
      isMainWorktree: false,
      registeredWorktreePaths: [REPO, VALID_WT, `${VALID_WT}/nested-wt`]
    })
    expect(nestedRes.ok).toBe(false)
    if (!nestedRes.ok) expect(nestedRes.error.code).toBe('UNSAFE_PATH')
  })

  it('allows removing a normal registered child worktree', () => {
    const res = assertSafeWorktreeRemoval({
      worktreePath: VALID_WT,
      repoPath: REPO,
      homeDir: HOME,
      isMainWorktree: false,
      registeredWorktreePaths: [
        REPO,
        VALID_WT,
        '/Users/alice/.harbor/worktrees/harbors/feat-10'
      ]
    })
    expect(res.ok).toBe(true)
  })
})
