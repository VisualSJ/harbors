import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

// The profile applies to the CLI and its descendants, including absolute-path git.
// Keep linked worktree metadata and objects writable, never the primary checkout.
export function guardedCommand(
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>
): [string, readonly string[]] {
  if (!env?.HARBOR_REVIEW_ROOTS || process.platform !== 'darwin') return [command, args]
  const roots: string[] = JSON.parse(env.HARBOR_REVIEW_ROOTS)
  const rules: string[] = []
  for (const root of new Set(roots)) {
    if (!existsSync(join(root, '.git', 'HEAD'))) continue
    const path = realpathSync(root)
    const sub = (name: string) => '(subpath ' + JSON.stringify(join(path, name)) + ')'
    const writable = ['objects', 'worktrees', 'refs/heads', 'logs/refs/heads']
      .map((name) => sub('.git/' + name))
      .join(' ')
    rules.push(
      '(deny file-write* (require-all ' +
        sub('.') +
        ' (require-not (require-any ' +
        writable +
        '))))'
    )
    for (const branch of ['main', 'master']) {
      rules.push(
        '(deny file-write* ' +
          sub('.git/refs/heads/' + branch) +
          ' ' +
          sub('.git/refs/heads/' + branch + '.lock') +
          ')'
      )
    }
  }
  if (!rules.length) return [command, args]
  return [
    '/usr/bin/sandbox-exec',
    [
      '-p',
      ['(version 1)', '(allow default)', ...rules].join('\n'),
      '/usr/bin/env',
      command,
      ...args
    ]
  ]
}
