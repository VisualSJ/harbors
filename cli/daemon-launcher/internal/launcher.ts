import { spawn } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync
} from 'node:fs'
import { chmod, mkdir, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createHarborError,
  err,
  ok,
  type DaemonPidMetadata,
  type Result
} from '@harbor/contracts'
import { verifySocketDirTrust } from './socket-dir-trust.js'

export const DEFAULT_DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024
export const DEFAULT_DAEMON_LOG_MAX_BACKUPS = 5

export interface DaemonLogRotationOptions {
  readonly maxBytes?: number
  readonly maxBackups?: number
}

export function rotateLogFileIfNeeded(
  logPath: string,
  options: DaemonLogRotationOptions = {}
): { readonly rotated: boolean; readonly refused?: string } {
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_DAEMON_LOG_MAX_BYTES)
  const maxBackups = Math.max(1, options.maxBackups ?? DEFAULT_DAEMON_LOG_MAX_BACKUPS)
  let stats
  try {
    stats = lstatSync(logPath)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { rotated: false }
    }
    return { rotated: false, refused: (cause as Error).message }
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return { rotated: false, refused: 'daemon log path must be a regular file (no symlinks)' }
  }
  if (stats.size < maxBytes) {
    return { rotated: false }
  }

  const oldest = `${logPath}.${maxBackups}`
  try {
    unlinkSync(oldest)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { rotated: false, refused: (cause as Error).message }
    }
  }
  for (let i = maxBackups - 1; i >= 1; i -= 1) {
    const src = `${logPath}.${i}`
    const dst = `${logPath}.${i + 1}`
    try {
      renameSync(src, dst)
      if (process.platform !== 'win32') {
        chmodSync(dst, 0o600)
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { rotated: false, refused: (cause as Error).message }
      }
    }
  }
  const firstBackup = `${logPath}.1`
  try {
    renameSync(logPath, firstBackup)
    if (process.platform !== 'win32') {
      chmodSync(firstBackup, 0o600)
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { rotated: false, refused: (cause as Error).message }
    }
  }
  return { rotated: true }
}

export function openRotatingLogFile(
  logPath: string,
  options: DaemonLogRotationOptions = {}
): number | undefined {
  const rotation = rotateLogFileIfNeeded(logPath, options)
  if (rotation.refused) {
    return undefined
  }
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_APPEND |
    fsConstants.O_CREAT |
    (process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number'
      ? fsConstants.O_NOFOLLOW
      : 0)
  let fd: number
  try {
    fd = openSync(logPath, flags, 0o600)
  } catch {
    return undefined
  }
  if (process.platform !== 'win32') {
    try {
      fchmodSync(fd, 0o600)
    } catch {
      closeSync(fd)
      return undefined
    }
  }
  return fd
}

export interface DaemonPaths {
  readonly harborHome: string
  readonly runDir: string
  readonly dataDir: string
  readonly logsDir: string
  readonly socketPath: string
  readonly pidPath: string
  readonly tokenPath: string
  readonly daemonLogPath: string
}

export type SocketProbeState = 'alive' | 'dead' | 'indeterminate'

export interface SpawnDaemonOptions {
  readonly harborHome?: string
  readonly serverEntry?: string
  readonly env?: NodeJS.ProcessEnv
  readonly waitTimeoutMs?: number
  readonly pollIntervalMs?: number
  readonly wsHost?: string
  readonly wsPort?: number
  readonly wsAllowedOrigins?: readonly string[] | string
}

export interface DaemonLaunchInfo {
  readonly started: boolean
  readonly pid?: number
  readonly paths: DaemonPaths
  readonly metadata?: DaemonPidMetadata
}

export function resolveHarborHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HARBOR_HOME?.trim()
  if (override && override.length > 0) {
    return resolve(override)
  }
  return join(homedir(), '.harbor')
}

export function resolveDaemonPaths(
  harborHome: string = resolveHarborHome()
): DaemonPaths {
  const root = resolve(harborHome)
  const runDir = join(root, 'run')
  const dataDir = join(root, 'data')
  const logsDir = join(dataDir, 'logs')
  return {
    harborHome: root,
    runDir,
    dataDir,
    logsDir,
    socketPath: join(runDir, 'daemon.sock'),
    pidPath: join(runDir, 'daemon.pid'),
    tokenPath: join(runDir, 'daemon.token'),
    daemonLogPath: join(logsDir, 'daemon.log')
  }
}

export async function readDaemonPid(pidPath: string): Promise<Result<DaemonPidMetadata>> {
  let raw: string
  try {
    raw = await readFile(pidPath, 'utf8')
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    return err(
      createHarborError(
        code === 'ENOENT' ? 'NOT_FOUND' : 'UNAVAILABLE',
        `Unable to read daemon pid file ${pidPath}: ${(cause as Error).message}`
      )
    )
  }

  try {
    const parsed = JSON.parse(raw) as Partial<DaemonPidMetadata>
    if (
      typeof parsed.pid !== 'number' ||
      typeof parsed.bootId !== 'string' ||
      typeof parsed.protocolVersion !== 'number' ||
      typeof parsed.socketPath !== 'string' ||
      typeof parsed.wsUrl !== 'string' ||
      typeof parsed.startedAtMs !== 'number'
    ) {
      return err(createHarborError('INVALID_ARGUMENT', `Malformed daemon pid metadata in ${pidPath}`))
    }
    return ok(parsed as DaemonPidMetadata)
  } catch (cause) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid JSON in daemon pid file ${pidPath}: ${(cause as Error).message}`
      )
    )
  }
}

export async function readDaemonToken(tokenPath: string): Promise<Result<string>> {
  try {
    const token = (await readFile(tokenPath, 'utf8')).trim()
    if (token.length === 0) {
      return err(createHarborError('UNAUTHORIZED', `Daemon token file ${tokenPath} is empty`))
    }
    return ok(token)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    return err(
      createHarborError(
        code === 'ENOENT' ? 'NOT_FOUND' : 'UNAUTHORIZED',
        `Unable to read daemon token file ${tokenPath}: ${(cause as Error).message}`
      )
    )
  }
}

export async function probeDaemonSocket(
  socketPath: string,
  timeoutMs = 1000
): Promise<SocketProbeState> {
  return new Promise<SocketProbeState>((resolveProbe) => {
    let settled = false
    const finish = (state: SocketProbeState): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolveProbe(state)
    }

    const socket = createConnection({ path: socketPath })
    const timer = setTimeout(() => finish('indeterminate'), timeoutMs)

    socket.once('connect', () => finish('alive'))
    socket.once('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ECONNREFUSED' || cause.code === 'ENOENT') {
        finish('dead')
        return
      }
      finish('indeterminate')
    })
  })
}

export function resolveServerEntry(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HARBOR_SERVER_ENTRY?.trim()
  if (override && override.length > 0) {
    return resolve(override)
  }

  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(current, 'server', 'dist', 'index.js')
    if (existsSync(candidate)) {
      return candidate
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../../server/dist/index.js')
}

// An offline deployment compatibility check, not an authorization or signature check.
// Read the exact build entry without importing it or starting the target daemon.
export async function checkBusinessCompatibility(home: string, entry?: string): Promise<Result<void>> {
  let text: string
  try { text = await readFile(join(home, 'config', 'business-v1.json'), 'utf8') }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ok(undefined)
    return err(createHarborError('UNAVAILABLE', 'Cannot read business selection'))
  }
  try {
    const state = JSON.parse(text)
    if (state?.version !== 1 || typeof state.generation !== 'string' || !state.generation ||
        typeof state.bot !== 'boolean' || typeof state.task !== 'boolean' || Object.keys(state).length !== 4)
      throw Error('Invalid selection')
    if (state.bot && state.task) return ok(undefined)
    if (entry && (await readFile(entry, 'utf8')).startsWith('/*! harbors-business-selection-v1 */'))
      return ok(undefined)
  } catch {
    return err(createHarborError('UNAVAILABLE', 'Cannot verify business selection or target host'))
  }
  return err(createHarborError('CONFLICT', 'Unsafe downgrade: legacy host ignores business selection'))
}

async function ensureSecureRuntimeDirs(paths: DaemonPaths): Promise<Result<void>> {
  if (existsSync(paths.runDir)) {
    const trust = await verifySocketDirTrust(paths.runDir)
    if (!trust.ok) return trust
  } else {
    try {
      await mkdir(paths.harborHome, { recursive: true, mode: 0o700 })
      await mkdir(paths.runDir, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') {
        await chmod(paths.runDir, 0o700)
      }
    } catch (cause) {
      return err(
        createHarborError(
          'INTERNAL',
          `Failed to prepare runtime directory ${paths.runDir}: ${(cause as Error).message}`
        )
      )
    }
    const trust = await verifySocketDirTrust(paths.runDir)
    if (!trust.ok) return trust
  }

  try {
    await mkdir(paths.logsDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(paths.logsDir, 0o700)
    }
  } catch {
    // Non-fatal: daemon can still launch with stdio ignored if log directory is unavailable
  }

  return ok(undefined)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

export async function spawnDaemon(
  options: SpawnDaemonOptions = {}
): Promise<Result<DaemonLaunchInfo>> {
  const env = options.env ?? process.env
  const paths = resolveDaemonPaths(options.harborHome ?? resolveHarborHome(env))

  const dirCheck = await ensureSecureRuntimeDirs(paths)
  if (!dirCheck.ok) return dirCheck

  const initialProbe = await probeDaemonSocket(paths.socketPath)
  if (initialProbe === 'alive') {
    const pidRes = await readDaemonPid(paths.pidPath)
    return ok({
      started: false,
      pid: pidRes.ok ? pidRes.value.pid : undefined,
      paths,
      metadata: pidRes.ok ? pidRes.value : undefined
    })
  }
  if (initialProbe === 'indeterminate') {
    return err(
      createHarborError(
        'UNAVAILABLE',
        `Cannot determine daemon liveness at ${paths.socketPath}; refusing to spawn duplicate daemon`
      )
    )
  }

  const serverEntry = options.serverEntry ?? resolveServerEntry(env)
  if (!existsSync(serverEntry)) {
    return err(
      createHarborError(
        'NOT_FOUND',
        `Daemon server entrypoint not found at ${serverEntry}. Build @harbor/server or set HARBOR_SERVER_ENTRY.`
      )
    )
  }

  const compatible = await checkBusinessCompatibility(paths.harborHome, serverEntry)
  if (!compatible.ok) return compatible

  const logFd = openRotatingLogFile(paths.daemonLogPath)

  let childPid: number | undefined
  let exited = false
  try {
    const childEnv: NodeJS.ProcessEnv = {
      ...env,
      HARBOR_HOME: paths.harborHome
    }
    if (options.wsHost !== undefined) {
      childEnv.HARBOR_WS_HOST = options.wsHost
    }
    if (options.wsPort !== undefined) {
      childEnv.HARBOR_WS_PORT = String(options.wsPort)
    }
    if (options.wsAllowedOrigins !== undefined) {
      childEnv.HARBOR_ALLOWED_ORIGINS =
        typeof options.wsAllowedOrigins === 'string'
          ? options.wsAllowedOrigins
          : options.wsAllowedOrigins.join(',')
    }

    const child = spawn(process.execPath, [serverEntry], {
      detached: true,
      stdio: logFd !== undefined ? ['ignore', logFd, logFd] : 'ignore',
      env: childEnv
    })
    childPid = child.pid
    child.once('exit', () => { exited = true })
    child.unref()
  } catch (cause) {
    if (logFd !== undefined) closeSync(logFd)
    return err(
      createHarborError('INTERNAL', `Failed to spawn daemon process: ${(cause as Error).message}`)
    )
  } finally {
    if (logFd !== undefined) {
      try {
        closeSync(logFd)
      } catch {
        // ignore close error
      }
    }
  }

  const waitTimeoutMs = options.waitTimeoutMs ?? 5000
  const pollIntervalMs = options.pollIntervalMs ?? 50
  const deadline = Date.now() + waitTimeoutMs

  while (Date.now() < deadline) {
    const state = await probeDaemonSocket(paths.socketPath, 500)
    if (state === 'alive') {
      const tokenRes = await readDaemonToken(paths.tokenPath)
      if (tokenRes.ok) {
        const pidRes = await readDaemonPid(paths.pidPath)
        return ok({
          started: true,
          pid: pidRes.ok ? pidRes.value.pid : childPid,
          paths,
          metadata: pidRes.ok ? pidRes.value : undefined
        })
      }
    }
    if (exited) {
      const port = options.wsPort ?? env.HARBOR_WS_PORT ?? 4311
      return err(createHarborError('UNAVAILABLE',
        `Daemon exited during startup. Check port ${port} and ${paths.daemonLogPath}`))
    }
    await delay(pollIntervalMs)
  }

  return err(
    createHarborError(
      'TIMEOUT',
      `Timed out after ${waitTimeoutMs}ms waiting for daemon at ${paths.socketPath}`
    )
  )
}

export async function ensureDaemonRunning(
  options: SpawnDaemonOptions = {}
): Promise<Result<DaemonLaunchInfo>> {
  return spawnDaemon(options)
}
