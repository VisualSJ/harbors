import { execFileSync } from 'node:child_process'
import type { TaskDelivery } from '@harbor/contracts'

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '--no-replace-objects',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      ...args
    ],
    {
      cwd,
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 512 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
    }
  )
}

function validate(cwd: string, commit: string) {
  if (
    !/^[0-9a-f]{40}$/.test(commit) ||
    git(cwd, 'symbolic-ref', 'HEAD').trim() !== 'refs/heads/main'
  )
    throw Error('仅支持在已登记的 main 工作区核对提交')
  const base = git(cwd, 'rev-parse', 'HEAD').trim()
  if (
    base === commit ||
    git(cwd, 'cat-file', '-t', commit).trim() !== 'commit' ||
    git(cwd, 'merge-base', base, commit).trim() !== base
  )
    throw Error('请在当前 main 上重新生成可快进的交付提交')
  return base
}

export function reviewChange(cwd: string, commit: string): NonNullable<TaskDelivery['change']> {
  return material(cwd, validate(cwd, commit), commit)
}

// Historical evidence is read-only. Never use a chat-provided revision as a merge target.
export function historicalDelivery(cwd: string, text: string): TaskDelivery | undefined {
  const ids = new Set(text.match(/\b[0-9a-f]{40}\b/g))
  if (ids.size !== 1 || text.length > 32000) return
  const [commit] = [...ids]
  if (!commit || git(cwd, 'merge-base', 'refs/heads/main', commit).trim() !== commit) return
  const base = git(cwd, 'rev-parse', commit + '^').trim()
  return {
    historical: true,
    commit,
    summary: '历史提交',
    artifact: text,
    evidence: [],
    verification: '请对照会话报告和实际变更核实',
    risks: '该提交已在 main 历史中',
    change: material(cwd, base, commit)
  }
}

function material(cwd: string, base: string, commit: string) {
  const diff = git(cwd, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', base, commit, '--')
  if (!diff.trim() || diff.length > 64000) throw Error('变更为空或超过预览上限，请拆分交付')
  const docs = git(cwd, 'diff', '--name-only', '-z', '--diff-filter=AM', base, commit, '--')
    .split('\0')
    .filter((name) => /\.(md|txt)$/i.test(name))
  const file = docs.find((name) => /^readme\.md$/i.test(name)) ?? docs[0]
  const preview =
    file && Number(git(cwd, 'cat-file', '-s', commit + ':' + file)) <= 48000
      ? git(cwd, 'cat-file', 'blob', commit + ':' + file)
      : undefined
  return { base, diff, file, preview }
}

export function mergeChange(cwd: string, commit: string, base: string) {
  if (validate(cwd, commit) !== base || git(cwd, 'status', '--porcelain').trim())
    throw Error('main 已变化或工作区不干净，未合入，请重新核对')
  git(cwd, 'merge', '--ff-only', '--no-autostash', '--no-edit', commit)
  if (git(cwd, 'rev-parse', 'HEAD').trim() !== commit) throw Error('合入结果异常，请检查仓库')
}
