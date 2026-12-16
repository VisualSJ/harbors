import { realpath, stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { listGitWorktrees, runGit } from './git-helpers.js'

// Resolve from the registered checkout, never from the daemon's working directory.
export async function workerDirectory(project: string, requested: string) {
  const root = await realpath(project)
  const cwd = await realpath(resolve(root, requested))
  if (!(await stat(cwd)).isDirectory()) throw Error('Expected a directory')
  if (cwd === root) return cwd
  const top = await runGit(cwd, ['rev-parse', '--show-toplevel'])
  if (top.ok) {
    const checkout = await realpath(top.stdout.trimEnd())
    const trees = await listGitWorktrees(root)
    if (trees.includes(checkout) && (cwd.startsWith(root + sep) || (trees.includes(root) && checkout !== root))) return cwd
  } else if (cwd.startsWith(root + sep) && !(await listGitWorktrees(root)).length) {
    return cwd
  }
  throw Error('Worker directory must belong to the selected project')
}
