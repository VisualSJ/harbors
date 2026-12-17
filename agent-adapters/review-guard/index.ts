import { existsSync, realpathSync } from 'node:fs'

// The profile applies to the CLI and its descendants, including absolute-path git.
// Bot sessions protect all projects. Workers exclude their assigned workspace.
export function guardedCommand(
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>
): [string, readonly string[]] {
  if (!env?.HARBOR_REVIEW_ROOTS || process.platform !== 'darwin') return [command, args]
  const roots: string[] = JSON.parse(env.HARBOR_REVIEW_ROOTS)
  const rules: string[] = []
  for (const root of new Set(roots)) {
    if (existsSync(root))
      rules.push('(deny file-write* (subpath ' + JSON.stringify(realpathSync(root)) + '))')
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
