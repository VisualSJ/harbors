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

function compare(cwd: string, commit: string, branch?: string) {
  if (!/^[0-9a-f]{40}$/.test(commit) || git(cwd, 'cat-file', '-t', commit).trim() !== 'commit')
    throw Error('请提供有效的完整提交 SHA')
  const target = branch || git(cwd, 'symbolic-ref', '--short', 'HEAD').trim()
  const ref = 'refs/heads/' + target
  git(cwd, 'check-ref-format', ref)
  const head = git(cwd, 'rev-parse', '--verify', ref).trim()
  const common = git(cwd, 'merge-base', head, commit).trim()
  const base = common === commit ? git(cwd, 'rev-parse', commit + '^').trim() : common
  if (git(cwd, 'rev-parse', base + '^{tree}') === git(cwd, 'rev-parse', commit + '^{tree}'))
    throw Error('提交没有变更')
  return { base, target, reviewOnly: base !== head }
}

export function reviewChange(cwd: string, commit: string, branch?: string) {
  const change = compare(cwd, commit, branch)
  git(cwd, 'update-ref', 'refs/harbors/deliveries/' + commit, commit)
  return change as NonNullable<TaskDelivery['change']>
}

// A report can supply evidence for display, never a revision for merge.
export function reportPreview(cwd: string, delivery: TaskDelivery, branch?: string, file?: string) {
  const text = [delivery.summary, ...delivery.reviewGuide ?? [], ...delivery.limitations ?? []].join('\n')
  const ids = new Set(text.match(/\b[0-9a-f]{40}\b/g))
  if (ids.size !== 1) return
  const [commit] = ids
  if (!commit) return
  try {
    const { base, target } = compare(cwd, commit, branch)
    return { ...delivery, commit, change: { ...material(cwd, base, commit, file), target, reviewOnly: true } }
  } catch {
    return undefined
  }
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
    summary: text.trim().slice(0, 8000) || '历史提交',
    limitations: ['该提交已在 main 历史中，请对照会话报告和实际变更核实'],
    change: material(cwd, base, commit)
  }
}

export function material(
  cwd: string,
  base: string,
  commit: string,
  selected?: string
): NonNullable<TaskDelivery['change']> {
  const files = git(cwd, 'diff', '--no-renames', '--name-only', '-z', base, commit, '--')
    .split('\0')
    .filter(Boolean)
  if (selected && !files.includes(selected)) throw Error('未知变更文件')
  const file = selected ?? files.find((f) => /^readme\.md$/i.test(f)) ?? files[0]
  if (!file) throw Error('没有变更')
  let preview: string | undefined
  if (/\.(md|txt)$/i.test(file)) {
    try {
      if (Number(git(cwd, 'cat-file', '-s', commit + ':' + file)) <= 48000)
        preview = git(cwd, 'cat-file', 'blob', commit + ':' + file)
    } catch {
      /* deleted or unavailable file */
    }
  }
  let diff: string | undefined
  if (selected || files.length === 1) {
    try {
      diff = git(
        cwd,
        '--literal-pathspecs',
        'diff',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        base,
        commit,
        '--',
        file
      )
    } catch {
      diff = undefined
    }
  }
  return { base, files, file, preview, diff }
}

export function mergeChange(cwd: string, commit: string, base: string, target = 'main') {
  const change = compare(cwd, commit, target)
  if (change.reviewOnly || change.base !== base || git(cwd, 'symbolic-ref', 'HEAD').trim() !== 'refs/heads/' + target ||
      git(cwd, 'status', '--porcelain').trim())
    throw Error(target + ' 未检出、已变化或工作区不干净，未合入，请重新核对')
  git(cwd, 'merge', '--ff-only', '--no-autostash', '--no-edit', commit)
  if (git(cwd, 'rev-parse', 'HEAD').trim() !== commit) throw Error('合入结果异常，请检查仓库')
}
