import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getGitDiff } from '../../../../core/workspace/internal/git-helpers.js'

let root: string
let repo: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo })
const write = (name: string, content: string) => writeFile(join(repo, name), content)

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'hb-git-diff-'))
  repo = join(root, 'repo')
  await mkdir(repo)
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  git('init', '-q', '-b', 'main')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function commit() {
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
}

async function diff(workspace = repo) {
  const result = await getGitDiff(workspace)
  if (!result.ok) throw new Error(result.error.message)
  return new Map(result.value.map(file => [file.path, file]))
}

it('maps staged, unstaged, deleted and renamed patches by exact Git paths without invoking diff drivers', async () => {
  const unusual = ' --literal\t中文\nname -> more.txt '
  const renamed = 'renamed -> new\tname.txt'
  const base = 'one\ntwo\nthree\nfour\nfive\n'
  await write('.gitattributes', '*.txt diff=guard\n')
  await write('a.txt', 'old\n')
  await write('removed.txt', 'bye\n')
  await write('source.txt', base)
  await write(unusual, 'first\n')
  commit()
  expect((await diff()).size).toBe(0)

  git('config', 'diff.guard.command', 'false')
  git('config', 'diff.guard.textconv', 'false')
  vi.stubEnv('GIT_EXTERNAL_DIFF', 'false')
  git('mv', '--', 'source.txt', renamed)
  await write(renamed, base + 'changed\n')
  await write('a.txt', 'staged\n')
  git('add', 'a.txt')
  await write('a.txt', 'final\ndiff --git a/fake b/fake\n')
  await unlink(join(repo, 'removed.txt'))
  await write(unusual, 'second\n')
  const files = await diff()
  expect(files.size).toBe(4)
  expect(files.get('a.txt')).toMatchObject({ status: 'modified', additions: 2, deletions: 1 })
  expect(files.get('a.txt')?.patch).toContain('-old\n+final\n+diff --git a/fake b/fake')
  expect(files.get('removed.txt')?.patch).toContain('-bye')
  expect(files.get(renamed)).toMatchObject({ status: 'renamed', additions: 1, deletions: 0 })
  expect(files.get(renamed)?.patch).toContain('+changed')
  expect(files.get(unusual)).toMatchObject({ additions: 1, deletions: 1 })
  expect(files.get(unusual)?.patch).toContain('-first\n+second')
})

it('retains initial staged plus unstaged statistics and both hunks before the first commit', async () => {
  await write('file', 'initial\n')
  git('add', 'file')
  await write('file', 'edited\n')
  const file = (await diff()).get('file')
  expect(file).toMatchObject({ status: 'added', additions: 2, deletions: 1 })
  expect(file?.patch).toContain('+initial')
  expect(file?.patch).toContain('-initial\n+edited')
})

it('never reads through symlinks or attaches adjacent text to binary, type-change or untracked entries', async () => {
  const outside = join(root, 'outside')
  await writeFile(outside, 'outside-private-data')
  await symlink('missing', join(repo, 'a-link'))
  await write('b-binary', 'abc\0old')
  await write('c-change-type', 'regular\n')
  await write('z-text', 'before\n')
  commit()
  for (const name of ['a-link', 'c-change-type']) {
    await unlink(join(repo, name))
    await symlink(outside, join(repo, name))
  }
  await write('b-binary', 'abc\0new')
  await write('z-text', 'after\n')
  await write('??\tnew\n', 'untracked-private-data')
  const files = await diff()
  for (const name of ['a-link', 'b-binary', 'c-change-type', '??\tnew\n']) {
    expect(files.has(name)).toBe(true)
    expect(files.get(name)?.patch).toBeUndefined()
  }
  expect(files.get('z-text')?.patch).toContain('-before\n+after')
  expect(JSON.stringify([...files.values()])).not.toContain('private-data')
})

it('limits a registered subdirectory to files in that workspace', async () => {
  const workspace = join(repo, 'nested')
  await mkdir(workspace)
  await write('outside', 'before\n')
  await write('nested/file', 'before\n')
  commit()
  await write('outside', 'other-project\n')
  await write('nested/file', 'inside\n')
  const files = await diff(workspace)
  expect([...files.keys()]).toEqual(['nested/file'])
  expect(files.get('nested/file')?.patch).toContain('+inside')
})

it('preserves stats while limiting per-file lines, JSON-escaped bytes, total patches and Git output', async () => {
  const names = Array.from({ length: 13 }, (_, index) => 'file-' + index)
  for (const name of [...names, 'escaped', 'long', 'huge']) await write(name, 'base\n')
  commit()
  await write('escaped', '"'.repeat(70_000) + '\n')
  await write('long', 'line\n'.repeat(3_000))
  for (const name of names) await write(name, 'x'.repeat(95_000) + '\n')
  const files = await diff()
  expect(files.get('escaped')?.patch).toBeUndefined()
  expect(files.get('long')).toMatchObject({ additions: 3_000, deletions: 1 })
  expect(files.get('long')?.patch).toBeUndefined()
  const included = names.filter(name => files.get(name)?.patch)
  expect(included.length).toBeGreaterThan(0)
  expect(included.length).toBeLessThan(names.length)
  expect(Buffer.byteLength(JSON.stringify([...files.values()]))).toBeLessThan(1024 * 1024 + 4096)

  await write('huge', 'y'.repeat(4 * 1024 * 1024) + '\n')
  const oversized = (await diff()).get('huge')
  expect(oversized).toMatchObject({ additions: 1, deletions: 1 })
  expect(oversized?.patch).toBeUndefined()
})
