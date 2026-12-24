import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createHarborError, err, ok, type Result } from '@harbor/contracts'

const FORBIDDEN_SHARED_DIRS = new Set(['/', '/tmp', '/private/tmp', '/var/tmp'])
const TOKEN_BYTES = 32

export async function ensurePrivateDir(dirPath: string): Promise<Result<void>> {
  if (!dirPath || dirPath.trim().length === 0) {
    return err(createHarborError('UNSAFE_PATH', 'Private directory path must not be empty'))
  }

  const normalized = resolve(dirPath)
  if (FORBIDDEN_SHARED_DIRS.has(normalized)) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Refusing to use shared or root directory as private runtime dir: ${normalized}`
      )
    )
  }

  try {
    await mkdir(normalized, { recursive: true, mode: 0o700 })
  } catch (cause) {
    return err(
      createHarborError(
        'INTERNAL',
        `Failed to create private directory ${normalized}: ${(cause as Error).message}`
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
        `Failed to stat private directory ${normalized}: ${(cause as Error).message}`
      )
    )
  }

  if (linkStats.isSymbolicLink()) {
    return err(
      createHarborError('UNSAFE_PATH', `Private directory must not be a symlink: ${normalized}`)
    )
  }

  if (!linkStats.isDirectory()) {
    return err(
      createHarborError('UNSAFE_PATH', `Private directory path is not a directory: ${normalized}`)
    )
  }

  let canonical: string
  try {
    canonical = await realpath(normalized)
  } catch (cause) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Failed to resolve private directory ${normalized}: ${(cause as Error).message}`
      )
    )
  }

  if (FORBIDDEN_SHARED_DIRS.has(canonical)) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Refusing to use shared or root directory as private runtime dir: ${canonical}`
      )
    )
  }

  if (process.platform !== 'win32') {
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (expectedUid !== undefined && linkStats.uid !== expectedUid) {
      return err(
        createHarborError(
          'UNSAFE_PATH',
          `Directory ${normalized} is owned by uid ${linkStats.uid}, expected ${expectedUid}`
        )
      )
    }

    try {
      await chmod(normalized, 0o700)
      const verified = await lstat(normalized)
      const mode = verified.mode & 0o777
      if (mode !== 0o700) {
        return err(
          createHarborError(
            'UNSAFE_PATH',
            `Directory ${normalized} has mode 0o${mode.toString(8)}, required 0o700`
          )
        )
      }
    } catch (cause) {
      return err(
        createHarborError(
          'UNSAFE_PATH',
          `Failed to secure directory permissions on ${normalized}: ${(cause as Error).message}`
        )
      )
    }
  }

  return ok(undefined)
}

/**
 * Read-only trust check for an existing private socket/runtime directory.
 * Rejects symlinks, shared/root directories, foreign UID owners, and modes != 0o700
 * without creating or chmodding the directory.
 */
export async function verifyPrivateDirTrust(dirPath: string): Promise<Result<void>> {
  if (!dirPath || dirPath.trim().length === 0) {
    return err(createHarborError('UNSAFE_PATH', 'Private directory path must not be empty'))
  }

  const normalized = resolve(dirPath)
  if (FORBIDDEN_SHARED_DIRS.has(normalized)) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Refusing to trust shared or root directory as private runtime dir: ${normalized}`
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
        `Unable to stat private directory ${normalized}: ${(cause as Error).message}`
      )
    )
  }

  if (linkStats.isSymbolicLink()) {
    return err(
      createHarborError('UNSAFE_PATH', `Private directory must not be a symlink: ${normalized}`)
    )
  }

  if (!linkStats.isDirectory()) {
    return err(
      createHarborError('UNSAFE_PATH', `Private directory path is not a directory: ${normalized}`)
    )
  }

  let canonical: string
  try {
    canonical = await realpath(normalized)
  } catch (cause) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Unable to resolve private directory ${normalized}: ${(cause as Error).message}`
      )
    )
  }

  if (FORBIDDEN_SHARED_DIRS.has(canonical)) {
    return err(
      createHarborError(
        'UNSAFE_PATH',
        `Refusing to trust shared or root directory as private runtime dir: ${canonical}`
      )
    )
  }

  if (process.platform !== 'win32') {
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (expectedUid !== undefined && linkStats.uid !== expectedUid) {
      return err(
        createHarborError(
          'UNSAFE_PATH',
          `Directory ${normalized} is owned by uid ${linkStats.uid}, expected ${expectedUid}`
        )
      )
    }

    const mode = linkStats.mode & 0o777
    if (mode !== 0o700) {
      return err(
        createHarborError(
          'UNSAFE_PATH',
          `Directory ${normalized} has mode 0o${mode.toString(8)}, required 0o700`
        )
      )
    }
  }

  return ok(undefined)
}

async function readExistingToken(tokenPath: string): Promise<Result<string | null>> {
  let stats
  try {
    stats = await lstat(tokenPath)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return ok(null)
    }
    return err(
      createHarborError(
        'INTERNAL',
        `Failed to stat token file ${tokenPath}: ${(cause as Error).message}`
      )
    )
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    return err(
      createHarborError('UNSAFE_PATH', `Token file must be a regular file: ${tokenPath}`)
    )
  }

  if (process.platform !== 'win32') {
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (expectedUid !== undefined && stats.uid !== expectedUid) {
      return err(
        createHarborError(
          'UNSAFE_PATH',
          `Token file ${tokenPath} is owned by uid ${stats.uid}, expected ${expectedUid}`
        )
      )
    }
    try {
      await chmod(tokenPath, 0o600)
    } catch (cause) {
      return err(
        createHarborError(
          'UNSAFE_PATH',
          `Failed to enforce 0o600 on token file ${tokenPath}: ${(cause as Error).message}`
        )
      )
    }
  }

  try {
    const raw = (await readFile(tokenPath, 'utf8')).trim()
    return ok(raw.length > 0 ? raw : null)
  } catch (cause) {
    return err(
      createHarborError(
        'INTERNAL',
        `Failed to read token file ${tokenPath}: ${(cause as Error).message}`
      )
    )
  }
}

export async function loadOrCreateToken(tokenPath: string): Promise<Result<string>> {
  if (!tokenPath || tokenPath.trim().length === 0) {
    return err(createHarborError('INVALID_ARGUMENT', 'tokenPath must not be empty'))
  }

  const resolvedPath = resolve(tokenPath)
  const parentDir = dirname(resolvedPath)

  const dirRes = await ensurePrivateDir(parentDir)
  if (!dirRes.ok) {
    return dirRes
  }

  const existing = await readExistingToken(resolvedPath)
  if (!existing.ok) {
    return existing
  }
  if (existing.value !== null) {
    return ok(existing.value)
  }

  const generated = randomBytes(TOKEN_BYTES).toString('hex')

  // Try exclusive creation first to avoid clobbering a concurrent daemon startup.
  try {
    const handle = await open(resolvedPath, 'wx', 0o600)
    try {
      await handle.writeFile(`${generated}\n`, 'utf8')
      if (process.platform !== 'win32') {
        await handle.chmod(0o600)
      }
    } finally {
      await handle.close()
    }
    return ok(generated)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') {
      return err(
        createHarborError(
          'INTERNAL',
          `Failed to create token file ${resolvedPath}: ${(cause as Error).message}`
        )
      )
    }
  }

  // File already exists (either empty file or created concurrently): re-read first.
  const retryRead = await readExistingToken(resolvedPath)
  if (!retryRead.ok) {
    return retryRead
  }
  if (retryRead.value !== null) {
    return ok(retryRead.value)
  }

  // File existed but was empty; atomically replace with a 0o600 temp file.
  const tempPath = join(parentDir, `.token-${randomBytes(6).toString('hex')}`)
  try {
    await writeFile(tempPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600)
    }
    await rename(tempPath, resolvedPath)
    if (process.platform !== 'win32') {
      await chmod(resolvedPath, 0o600)
    }
    return ok(generated)
  } catch (cause) {
    await unlink(tempPath).catch(() => {})
    return err(
      createHarborError(
        'INTERNAL',
        `Failed to replace empty token file ${resolvedPath}: ${(cause as Error).message}`
      )
    )
  }
}

export function verifyBearerToken(expected: string, candidate: string | undefined): boolean {
  if (typeof expected !== 'string' || typeof candidate !== 'string') {
    return false
  }

  const expectedBuf = Buffer.from(expected, 'utf8')
  const candidateBuf = Buffer.from(candidate, 'utf8')

  if (expectedBuf.byteLength === 0 || candidateBuf.byteLength === 0) {
    return false
  }

  if (expectedBuf.byteLength !== candidateBuf.byteLength) {
    // Perform a dummy constant-time comparison to keep timing uniform before returning false.
    timingSafeEqual(expectedBuf, expectedBuf)
    return false
  }

  return timingSafeEqual(expectedBuf, candidateBuf)
}
