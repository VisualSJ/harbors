import { execFileSync } from 'node:child_process'

export const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {
  encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
})

export function reviewDiff(command, args = process.argv.slice(2)) {
  let baseArg = 'main'
  let headArg
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]
    const value = args[i + 1]
    if (!value || (flag !== '--base' && flag !== '--head')) {
      throw Error('Usage: pnpm ' + command + ' [--base <ref>] [--head <ref>]')
    }
    if (flag === '--base') baseArg = value
    else headArg = value
  }
  const ref = git('rev-parse', '--verify', '--end-of-options', baseArg + '^{commit}').trim()
  const head = headArg
    ? git('rev-parse', '--verify', '--end-of-options', headArg + '^{commit}').trim()
    : undefined
  const base = git('merge-base', ref, head ?? 'HEAD').trim()
  const range = head ? [base, head] : [base]
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames']
  const changes = git(...diff, '--name-status', '-z', ...range, '--').split('\0')
  return { base, changes, diff, range }
}
