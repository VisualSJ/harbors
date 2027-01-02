import { access, constants, opendir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'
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

// Do not fall back to the daemon cwd, a Git root, or a parent on denial.
export async function accessibleDirectory(requested: string): Promise<string | undefined> {
  if (!isAbsolute(requested) || requested.includes('\0')) return
  try {
    const cwd = await realpath(requested)
    await access(cwd, constants.R_OK | constants.X_OK)
    const directory = await opendir(cwd)
    try {
      await directory.read()
    } finally {
      await directory.close()
    }
    return cwd
  } catch {
    return undefined
  }
}
