import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { guardedCommand } from '../../agent-adapters/review-guard/index.js'
import {
  reviewChange,
  mergeChange,
  historicalDelivery
} from '../../server/bootstrap/internal/task-git.js'

it('lets a Worker deliver a worktree commit but keeps main intact until explicit approval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-review-'))
  const repo = join(dir, 'project')
  const wt = join(dir, 'feature')
  const run = (cwd: string, guard: boolean, ...args: string[]) =>
    execFileSync(
      ...guardedCommand(
        'git',
        [
          '-c',
          'user.name=test',
          '-c',
          'user.email=t@example.org',
          '-c',
          'commit.gpgSign=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args
        ],
        guard ? { HARBOR_REVIEW_ROOTS: JSON.stringify([repo]) } : undefined
      ),
      { cwd, encoding: 'utf8', stdio: 'pipe' }
    ).trim()
  try {
    run(dir, false, 'init', '-b', 'main', repo)
    writeFileSync(join(repo, 'README.md'), 'before')
    run(repo, false, 'add', '.')
    run(repo, false, 'commit', '-m', 'base')
    run(repo, true, 'worktree', 'add', '-b', 'feature', wt)
    writeFileSync(join(wt, 'README.md'), 'after')
    run(wt, true, 'commit', '-am', 'feature')
    const commit = run(wt, true, 'rev-parse', 'HEAD')
    const change = reviewChange(repo, commit)
    expect(change.preview).toBe('after')
    expect(change.diff).toContain('+after')
    if (process.platform === 'darwin') {
      expect(() => run(repo, true, 'merge', '--ff-only', commit)).toThrow()
      expect(() => run(wt, true, 'update-ref', 'refs/heads/main', commit)).toThrow()
      expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('before')
    }
    expect(() => mergeChange(repo, commit, '0'.repeat(40))).toThrow()
    writeFileSync(join(repo, 'README.md'), 'local')
    expect(() => mergeChange(repo, commit, change.base)).toThrow()
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('local')
    writeFileSync(join(repo, 'README.md'), 'before')
    mergeChange(repo, commit, change.base)
    expect(run(repo, false, 'rev-parse', 'HEAD')).toBe(commit)
    expect(historicalDelivery(repo, 'delivered ' + commit)?.change?.preview).toBe('after')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
