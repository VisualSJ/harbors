import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { guardedCommand } from '../../agent-adapters/review-guard/index.js'
import {
  reviewChange,
  reportPreview,
  material,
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
    const bot = guardedCommand('git', ['update-ref', 'refs/heads/bot-edit', 'HEAD'], {
      HARBOR_BOT_ID: 'owner', HARBOR_REVIEW_ROOTS: JSON.stringify([repo])
    })
    if (process.platform === 'darwin')
      expect(() => execFileSync(...bot, {cwd:repo, stdio:'pipe'})).toThrow()
    run(repo, true, 'worktree', 'add', '-b', 'feature', wt)
    writeFileSync(join(wt, 'README.md'), 'after')
    run(wt, true, 'commit', '-am', 'feature')
    const commit = run(wt, true, 'rev-parse', 'HEAD')
    const target = 'integration/0.0.2'
    run(repo, false, 'switch', '-c', target)
    const previewOnly = reportPreview(repo, {summary: 'Commit SHA ' + commit, limitations: [commit]})
    expect(previewOnly?.change).toMatchObject({target, reviewOnly: true, preview: 'after'})
    expect(reportPreview(repo, {summary: commit + ' ' + 'a'.repeat(40)})).toBeUndefined()
    expect(() => run(repo, false, 'rev-parse', '--verify', 'refs/harbors/deliveries/' + commit)).toThrow()
    const branchChange = reviewChange(repo, commit)
    expect(branchChange.target).toBe(target)
    expect(() => mergeChange(repo, commit, branchChange.base, 'main')).toThrow()
    expect(() => reviewChange(repo, commit, 'main~1')).toThrow()
    if (process.platform === 'darwin')
      expect(() => run(wt, true, 'update-ref', 'refs/heads/' + target, commit)).toThrow()
    mergeChange(repo, commit, branchChange.base, target)
    expect(reviewChange(repo, commit, target).reviewOnly).toBe(true)
    run(repo, false, 'switch', 'main')
    const change = reviewChange(repo, commit)
    expect(change.diff).toBeUndefined()
    const preview = material(repo, change.base, commit)
    expect(preview.preview).toBe('after')
    expect(preview.diff).toContain('+after')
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
    for (let i = 0; i < 500; i++) writeFileSync(join(wt, 'item-' + i), String(i) + 'x'.repeat(800))
    run(wt, false, 'add', '.')
    run(wt, false, 'commit', '-m', 'large')
    const large = run(wt, false, 'rev-parse', 'HEAD')
    const snapshot = reviewChange(repo, large)
    const initial = material(repo, snapshot.base, large)
    expect(initial.files).toHaveLength(500)
    expect(initial.diff).toBeUndefined()
    expect(material(repo, snapshot.base, large, 'item-260').diff).toContain('+260')
    expect(() => material(repo, snapshot.base, large, 'README.md')).toThrow()
    expect(run(repo, false, 'rev-parse', 'refs/harbors/deliveries/' + large)).toBe(large)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
