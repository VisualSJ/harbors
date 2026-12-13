import { lstat, realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createHarborError, err, ok, type Result } from '@harbor/contracts'

const FORBIDDEN_SHARED_DIRS = new Set(['/', '/tmp', '/private/tmp', '/var/tmp'])

export async function verifySocketDirTrust(dirPath: string): Promise<Result<void>> {
  if (!dirPath || dirPath.trim().length === 0) {
    return err(createHarborError('UNSAFE_PATH', 'Socket directory path must not be empty'))
  }

  const normalized = resolve(dirPath)
  if (FORBIDDEN_SHARED_DIRS.has(normalized)) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Refusing to use shared or root directory for daemon socket: ${normalized}`
      )
    )
  }

  let linkStats
  try {
    linkStats = await lstat(normalized)
  } catch (cause) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Unable to stat socket directory ${normalized}: ${(cause as Error).message}`
      )
    )
  }

  if (linkStats.isSymbolicLink()) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Socket directory must not be a symbolic link: ${normalized}`
      )
    )
  }

  if (!linkStats.isDirectory()) {
    return err(
      createHarborError('UNSAFE_PATH', `Socket directory path is not a directory: ${normalized}`)
    )
  }

  let canonical: string
  try {
    canonical = await realpath(normalized)
  } catch (cause) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Unable to resolve socket directory ${normalized}: ${(cause as Error).message}`
      )
    )
  }

  if (FORBIDDEN_SHARED_DIRS.has(canonical)) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Refusing to use shared or root directory for daemon socket: ${canonical}`
      )
    )
  }

  if (process.platform !== 'win32') {
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (expectedUid !== undefined && linkStats.uid !== expectedUid) {
      return err(
        createHarborError(
          'UNSAFE_PATH',
          `Socket directory ${normalized} is owned by uid ${linkStats.uid}, expected ${expectedUid}`
        )
      )
    }

    const mode = linkStats.mode & 0o777
    if (mode !== 0o700) {
      return err(
        createHarborError(
          'UNSAFE_PATH',
          `Socket directory ${normalized} has mode 0o${mode.toString(8)}, required 0o700`
        )
      )
    }
  }

  return ok(undefined)
}

export async function verifySocketParentTrust(socketPath: string): Promise<Result<void>> {
  return verifySocketDirTrust(dirname(socketPath))
}
