import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'
import { createHarborError, err, ok, type RequestParams, type RequestResults, type Result } from '@harbor/contracts'

export async function listDirectories({
  path = homedir(), offset = 0
}: RequestParams<'workspace.directories'>): Promise<Result<RequestResults['workspace.directories']>> {
  if (path === '~' || path.startsWith('~/')) path = homedir() + path.slice(1)
  if (!isAbsolute(path) || path.includes('\0')) {
    return err(createHarborError('INVALID_ARGUMENT', 'Expected an absolute directory path'))
  }
  const current = resolve(path)
  const parent = dirname(current)
  try {
    const entries = await readdir(current, { withFileTypes: true })
    const names = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name).sort()
    const end = offset + 200
    return ok({
      path: current, parent: current === parent ? null : parent,
      directories: names.slice(offset, end), nextOffset: names.length > end ? end : null
    })
  } catch {
    return err(createHarborError('INVALID_ARGUMENT', 'Cannot read directory'))
  }
}
