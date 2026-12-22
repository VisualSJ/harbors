import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { randomHex } from '@harbor/contracts'

export interface NodeSecrets {
  readonly version: 1
  readonly lanSecret: string
  readonly upstreamSecrets: Readonly<Record<string, string>>
}

const O_NOFOLLOW =
  process.platform !== 'win32' && typeof constants.O_NOFOLLOW === 'number'
    ? constants.O_NOFOLLOW
    : 0

function checkPosixUidAndMode(targetPath: string, st: { uid: number; mode: number }, expectedDir: boolean): void {
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Insecure ownership on ${targetPath}: expected uid ${process.getuid()}, got ${st.uid}`)
  }
  if (process.platform !== 'win32' && expectedDir && (st.mode & 0o077) !== 0) {
    throw new Error(`Insecure permissions on directory ${targetPath}: expected 0700`)
  }
}

export function ensureSecurePrivateDir(dir: string): void {
  let exists = true
  try {
    lstatSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      exists = false
    } else {
      throw error
    }
  }
  if (!exists) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      try {
        chmodSync(dir, 0o700)
      } catch {
        // Ignore on filesystems without POSIX chmod
      }
    }
  }
  const st = lstatSync(dir)
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink private directory: ${dir}`)
  }
  if (!st.isDirectory()) {
    throw new Error(`Expected directory at ${dir}`)
  }
  checkPosixUidAndMode(dir, st, true)
}

export function readPrivateJsonFile<T>(filePath: string): T {
  ensureSecurePrivateDir(dirname(filePath))
  const st = lstatSync(filePath)
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink private file: ${filePath}`)
  }
  if (!st.isFile()) {
    throw new Error(`Expected regular file at ${filePath}`)
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Insecure ownership on ${filePath}: expected uid ${process.getuid()}, got ${st.uid}`)
  }
  const fd = openSync(filePath, constants.O_RDONLY | O_NOFOLLOW)
  try {
    const fst = fstatSync(fd)
    if (!fst.isFile()) {
      throw new Error(`Expected regular file descriptor at ${filePath}`)
    }
    if (typeof process.getuid === 'function' && fst.uid !== process.getuid()) {
      throw new Error(`Insecure ownership on ${filePath}`)
    }
    const content = readFileSync(fd, 'utf8')
    return JSON.parse(content) as T
  } finally {
    closeSync(fd)
  }
}

export function writePrivateJsonAtomic(filePath: string, data: unknown, mode: 'replace' | 'create' = 'replace'): void {
  const dir = dirname(filePath)
  ensureSecurePrivateDir(dir)
  try {
    const existing = lstatSync(filePath)
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink private file: ${filePath}`)
    }
    if (!existing.isFile()) {
      throw new Error(`Refusing to overwrite non-file path: ${filePath}`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }

  const tmp = `${filePath}.${process.pid}.${randomHex(8)}.tmp`
  const payload = JSON.stringify(data, null, 2) + '\n'
  const fd = openSync(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
    0o600
  )
  let renamed = false
  try {
    if (writeSync(fd, payload, undefined, 'utf8') !== Buffer.byteLength(payload)) {
      throw new Error('Incomplete private file write')
    }
    if (process.platform !== 'win32') {
      fchmodSync(fd, 0o600)
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    // Publish complete identity files without replacing a concurrent creator.
    if (mode === 'create') {
      linkSync(tmp, filePath)
      return
    }
    renameSync(tmp, filePath)
    renamed = true
    if (process.platform !== 'win32') {
      try {
        chmodSync(filePath, 0o600)
      } catch {
        // Ignore on filesystems without POSIX chmod
      }
    }
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmp)
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

export function secretsFilePath(dir: string): string {
  return join(dir, 'secrets.json')
}

export function isValidNodeSecrets(raw: unknown): raw is NodeSecrets {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  if (rec.version !== 1) return false
  if (typeof rec.lanSecret !== 'string' || rec.lanSecret.length < 24) return false
  if (!rec.upstreamSecrets || typeof rec.upstreamSecrets !== 'object' || Array.isArray(rec.upstreamSecrets)) {
    return false
  }
  for (const [k, v] of Object.entries(rec.upstreamSecrets as Record<string, unknown>)) {
    if (!k || typeof v !== 'string') return false
  }
  return true
}

export function readNodeSecrets(dir: string): NodeSecrets | null {
  const file = secretsFilePath(dir)
  try {
    lstatSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const parsed = readPrivateJsonFile<unknown>(file)
  if (!isValidNodeSecrets(parsed)) {
    throw new Error('Corrupted data/nodes/secrets.json')
  }
  return {
    version: 1,
    lanSecret: parsed.lanSecret,
    upstreamSecrets: { ...parsed.upstreamSecrets }
  }
}

export function writeNodeSecrets(dir: string, secrets: NodeSecrets): void {
  if (!isValidNodeSecrets(secrets)) {
    throw new Error('Invalid secrets payload')
  }
  writePrivateJsonAtomic(secretsFilePath(dir), {
    version: 1,
    lanSecret: secrets.lanSecret,
    upstreamSecrets: { ...secrets.upstreamSecrets }
  })
}
