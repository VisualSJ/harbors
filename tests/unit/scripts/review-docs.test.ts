import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const script = fileURLToPath(new URL('../../../scripts/review-docs.mjs', import.meta.url))

it('distinguishes local untracked documentation from a PR diff and only prints known source paths', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'review-docs-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const write = (file: string) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), 'test')
  }
  try {
    git('init', '-q')
    const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.org',
      '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture')
    commit()
    const base = git('rev-parse', 'HEAD')
    const review = (...args: string[]) => execFileSync(process.execPath,
      [script, '--base', base, ...args], { cwd, encoding: 'utf8' })
    expect(review()).toContain('未命中')
    write('frontend/feature-task/[untrusted].ts')
    write('frontend/feature-agent-chat/input.ts')
    git('add', '.')
    commit()
    write('docs/design/features/task.md')
    const result = review()
    expect(result).toContain('设计页有变更，待核对 `docs/design/features/task.md`')
    expect(result).toContain('设计页未变更，请核对或说明 `docs/design/features/agent-chat.md`')
    expect(result).not.toContain('untrusted')
    expect(result).not.toContain('features/agents.md')
    expect(review('--head', 'HEAD')).toContain('设计页未变更，请核对或说明 `docs/design/features/task.md`')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
