import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { guardedCommand } from '../../agent-adapters/review-guard/index.js'
it('keeps registered projects read-only for Bots and allows edits in the assigned Worker workspace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-review-'))
  const repo = join(dir, 'project')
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
        { HARBOR_REVIEW_ROOTS: JSON.stringify(guard ? [repo] : []) }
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
    run(repo, false, 'switch', '-c', 'feature')
    writeFileSync(join(repo, 'README.md'), 'after')
    if (process.platform === 'darwin')
      expect(() => run(repo, true, 'commit', '-am', 'blocked')).toThrow()
    run(repo, false, 'commit', '-am', 'feature')
    expect(run(repo, false, 'show', 'HEAD:README.md')).toBe('after')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
