import { randomUUID } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink
} from 'node:fs/promises'
import { constants as osConstants } from 'node:os'
import { join, resolve } from 'node:path'
import {
  escapeLogControlChars,
  redactAuditValue,
  sanitizeLogLine,
  SECURITY_AUDIT_ACTION_CLASSES,
  SECURITY_AUDIT_OUTCOMES,
  type SecurityAuditActionClass,
  type SecurityAuditEvent,
  type SecurityAuditEventInput,
  type SecurityAuditOutcome,
  type SecurityAuditPort,
  type SecurityAuditRecordResult,
  type SecurityAuditStatus
} from '@harbor/contracts'

export const SECURITY_AUDIT_FILENAME = 'security-audit.jsonl'
export const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024
export const DEFAULT_AUDIT_MAX_BACKUPS = 5
export const DEFAULT_AUDIT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000

const FORBIDDEN_SHARED_DIRS = new Set(['/', '/tmp', '/private/tmp', '/var/tmp'])
const ACTION_CLASS_SET: ReadonlySet<string> = new Set(SECURITY_AUDIT_ACTION_CLASSES)
const OUTCOME_SET: ReadonlySet<string> = new Set(SECURITY_AUDIT_OUTCOMES)

export interface SecurityAuditFileHandle {
  write(data: Uint8Array, offset?: number, length?: number): Promise<{ bytesWritten: number }>
  stat(): Promise<Stats>
  chmod(mode: number): Promise<void>
  close(): Promise<void>
}

export interface SecurityAuditFs {
  mkdir(path: string, options: { recursive: boolean; mode: number }): Promise<string | undefined>
  lstat(path: string): Promise<Stats>
  realpath(path: string): Promise<string>
  chmod(path: string, mode: number): Promise<void>
  open(path: string, flags: number, mode: number): Promise<SecurityAuditFileHandle>
  readdir(path: string): Promise<string[]>
  rename(oldPath: string, newPath: string): Promise<void>
  unlink(path: string): Promise<void>
}

const defaultFs: SecurityAuditFs = {
  mkdir: (p, opts) => mkdir(p, opts),
  lstat: (p) => lstat(p),
  realpath: (p) => realpath(p),
  chmod: (p, mode) => chmod(p, mode),
  open: async (p, flags, mode) => {
    const handle = await open(p, flags, mode)
    return {
      write: (data, offset, length) => handle.write(data, offset, length),
      stat: () => handle.stat(),
      chmod: (m) => handle.chmod(m),
      close: () => handle.close()
    }
  },
  readdir: (p) => readdir(p),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  unlink: (p) => unlink(p)
}

export interface SecurityAuditLoggerOptions {
  readonly logsDir: string
  readonly filename?: string
  readonly maxBytes?: number
  readonly maxBackups?: number
  readonly maxAgeMs?: number
  readonly fs?: SecurityAuditFs
  readonly writer?: (line: string, filePath: string) => Promise<void>
  readonly clock?: () => number
  readonly expectedUid?: number
  readonly onWarning?: (message: string) => void
}

function defaultWarn(message: string): void {
  process.stderr.write(`${sanitizeLogLine(message)}\n`)
}

function normalizeActionClass(value: string): SecurityAuditActionClass {
  // Fail-closed: treat unknown classes as privilege_increase.
  return ACTION_CLASS_SET.has(value) ? (value as SecurityAuditActionClass) : 'privilege_increase'
}

function normalizeOutcome(value: string): SecurityAuditOutcome {
  return OUTCOME_SET.has(value) ? (value as SecurityAuditOutcome) : 'failed'
}

export function sanitizeAuditEvent(
  input: SecurityAuditEventInput,
  clock: () => number = Date.now
): SecurityAuditEvent {
  const nowIso = new Date(clock()).toISOString()
  const rawMeta = input.meta
  const sanitizedMeta =
    rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
      ? (redactAuditValue(rawMeta) as Readonly<Record<string, unknown>>)
      : undefined

  return {
    ts: escapeLogControlChars(input.ts || nowIso),
    eventId: escapeLogControlChars(input.eventId || `aud_${randomUUID()}`),
    actionClass: normalizeActionClass(input.actionClass),
    category: sanitizeLogLine(input.category || 'unknown'),
    action: sanitizeLogLine(input.action || 'unknown'),
    outcome: normalizeOutcome(input.outcome),
    subject: sanitizeLogLine(input.subject || 'unknown'),
    target: sanitizeLogLine(input.target || 'unknown'),
    ...(input.reason !== undefined ? { reason: sanitizeLogLine(input.reason) } : {}),
    ...(input.denialReason !== undefined
      ? { denialReason: sanitizeLogLine(input.denialReason) }
      : {}),
    ...(sanitizedMeta !== undefined ? { meta: sanitizedMeta } : {})
  }
}

function openAppendFlags(): number {
  const base = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT
  if (process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number') {
    return base | fsConstants.O_NOFOLLOW
  }
  return base
}

const AUDIT_INTERNAL_ERROR_CODES = new Set([
  'AUDIT_FORBIDDEN_DIR',
  'AUDIT_SYMLINK_REJECTED',
  'AUDIT_NOT_DIRECTORY',
  'AUDIT_NOT_REGULAR_FILE',
  'AUDIT_OWNER_MISMATCH',
  'AUDIT_MODE_INVALID',
  'AUDIT_SHORT_WRITE'
] as const)

type AuditInternalErrorCode = typeof AUDIT_INTERNAL_ERROR_CODES extends Set<infer T> ? T : never

function auditGuardError(code: AuditInternalErrorCode, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = code
  return error
}

function errnoCode(cause: unknown): string | undefined {
  const code = (cause as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' ? code : undefined
}

function errorMessage(cause: unknown): string {
  // Filesystem messages may expose private paths in warnings, status and RPC errors.
  const code = errnoCode(cause)
  if (
    code &&
    (Object.hasOwn(osConstants.errno, code) ||
      AUDIT_INTERNAL_ERROR_CODES.has(code as AuditInternalErrorCode))
  ) {
    return code
  }
  return 'Audit log write failed'
}

function backupIndex(fileName: string, baseName: string): number | null {
  const prefix = `${baseName}.`
  if (!fileName.startsWith(prefix)) return null
  const suffix = fileName.slice(prefix.length)
  if (!/^\d+$/.test(suffix)) return null
  const parsed = Number.parseInt(suffix, 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function createGuardState() {
  const revokedDeviceIds = new Set<string>()
  const revokedPeerNodeIds = new Set<string>()
  const disabledSwitches = new Set<string>()
  return {
    revokedDeviceIds,
    revokedPeerNodeIds,
    disabledSwitches,
    markDeviceRevoked(deviceId: string): void {
      if (deviceId) revokedDeviceIds.add(deviceId)
    },
    isDeviceRevoked(deviceId: string): boolean {
      return Boolean(deviceId) && revokedDeviceIds.has(deviceId)
    },
    clearDeviceRevoked(deviceId: string): void {
      revokedDeviceIds.delete(deviceId)
    },
    markPeerRevoked(peerNodeId: string): void {
      if (peerNodeId) revokedPeerNodeIds.add(peerNodeId)
    },
    isPeerRevoked(peerNodeId: string): boolean {
      return Boolean(peerNodeId) && revokedPeerNodeIds.has(peerNodeId)
    },
    clearPeerRevoked(peerNodeId: string): void {
      revokedPeerNodeIds.delete(peerNodeId)
    },
    markSwitchDisabled(switchName: string): void {
      if (switchName) disabledSwitches.add(switchName)
    },
    isSwitchDisabled(switchName: string): boolean {
      return Boolean(switchName) && disabledSwitches.has(switchName)
    },
    clearSwitchDisabled(switchName: string): void {
      disabledSwitches.delete(switchName)
    }
  }
}

export interface SecurityAuditLogger extends SecurityAuditPort {
  close(): Promise<void>
}

export function createSecurityAuditLogger(options: SecurityAuditLoggerOptions): SecurityAuditLogger {
  const fs = options.fs ?? defaultFs
  const clock = options.clock ?? Date.now
  const logsDir = resolve(options.logsDir)
  const fileName = options.filename ?? SECURITY_AUDIT_FILENAME
  const filePath = join(logsDir, fileName)
  const maxBytes = Math.max(256, options.maxBytes ?? DEFAULT_AUDIT_MAX_BYTES)
  const maxBackups = Math.max(1, options.maxBackups ?? DEFAULT_AUDIT_MAX_BACKUPS)
  const maxAgeMs = Math.max(1000, options.maxAgeMs ?? DEFAULT_AUDIT_MAX_AGE_MS)
  const expectedUid =
    options.expectedUid !== undefined
      ? options.expectedUid
      : process.platform !== 'win32' && typeof process.getuid === 'function'
        ? process.getuid()
        : undefined
  const onWarning = options.onWarning ?? defaultWarn
  const guard = createGuardState()

  let securityPersistenceDegraded = false
  let lastError: string | undefined
  let lastErrorAt: string | undefined
  let failedWriteCount = 0
  let closed = false
  let writeChain: Promise<void> = Promise.resolve()

  async function ensureSecureLogsDir(): Promise<void> {
    if (FORBIDDEN_SHARED_DIRS.has(logsDir)) {
      throw auditGuardError(
        'AUDIT_FORBIDDEN_DIR',
        `Refusing to write security audit log in shared/root directory: ${logsDir}`
      )
    }
    await fs.mkdir(logsDir, { recursive: true, mode: 0o700 })
    const dirStat = await fs.lstat(logsDir)
    if (dirStat.isSymbolicLink()) {
      throw auditGuardError(
        'AUDIT_SYMLINK_REJECTED',
        `Security audit logs directory must not be a symlink: ${logsDir}`
      )
    }
    if (!dirStat.isDirectory()) {
      throw auditGuardError(
        'AUDIT_NOT_DIRECTORY',
        `Security audit logs path is not a directory: ${logsDir}`
      )
    }
    const canonical = await fs.realpath(logsDir)
    if (FORBIDDEN_SHARED_DIRS.has(canonical)) {
      throw auditGuardError(
        'AUDIT_FORBIDDEN_DIR',
        `Refusing to write security audit log in shared/root directory: ${canonical}`
      )
    }
    if (process.platform !== 'win32') {
      if (expectedUid !== undefined && dirStat.uid !== expectedUid) {
        throw auditGuardError(
          'AUDIT_OWNER_MISMATCH',
          `Security audit logs directory owned by uid ${dirStat.uid}, expected ${expectedUid}`
        )
      }
      await fs.chmod(logsDir, 0o700)
      const verified = await fs.lstat(logsDir)
      const mode = verified.mode & 0o777
      if (mode !== 0o700) {
        throw auditGuardError(
          'AUDIT_MODE_INVALID',
          `Security audit logs directory has mode 0o${mode.toString(8)}, required 0o700`
        )
      }
    }
  }

  async function verifyAuditFileIfExists(targetPath: string): Promise<number> {
    let stats: Stats
    try {
      stats = await fs.lstat(targetPath)
    } catch (cause) {
      if (errnoCode(cause) === 'ENOENT') return 0
      throw cause
    }
    if (stats.isSymbolicLink()) {
      throw auditGuardError(
        'AUDIT_SYMLINK_REJECTED',
        `Security audit log target must be a regular file (no symlinks): ${targetPath}`
      )
    }
    if (!stats.isFile()) {
      throw auditGuardError(
        'AUDIT_NOT_REGULAR_FILE',
        `Security audit log target must be a regular file (no symlinks): ${targetPath}`
      )
    }
    if (process.platform !== 'win32') {
      if (expectedUid !== undefined && stats.uid !== expectedUid) {
        throw auditGuardError(
          'AUDIT_OWNER_MISMATCH',
          `Security audit log owned by uid ${stats.uid}, expected ${expectedUid}`
        )
      }
    }
    return stats.size
  }

  async function pruneExpiredAndExcessBackups(): Promise<void> {
    let entries: string[]
    try {
      entries = await fs.readdir(logsDir)
    } catch {
      return
    }
    const nowMs = clock()
    for (const entry of entries) {
      const idx = backupIndex(entry, fileName)
      if (idx === null) continue
      const candidatePath = join(logsDir, entry)
      if (idx > maxBackups) {
        await fs.unlink(candidatePath).catch(() => {})
        continue
      }
      try {
        const stats = await fs.lstat(candidatePath)
        if (stats.isSymbolicLink() || !stats.isFile()) continue
        if (nowMs - stats.mtimeMs > maxAgeMs) {
          await fs.unlink(candidatePath).catch(() => {})
        }
      } catch {
        // Ignore vanishing backup files
      }
    }
  }

  async function rotateBackups(): Promise<void> {
    const oldestPath = join(logsDir, `${fileName}.${maxBackups}`)
    await fs.unlink(oldestPath).catch((cause) => {
      if (errnoCode(cause) !== 'ENOENT') throw cause
    })
    for (let idx = maxBackups - 1; idx >= 1; idx -= 1) {
      const src = join(logsDir, `${fileName}.${idx}`)
      const dst = join(logsDir, `${fileName}.${idx + 1}`)
      try {
        await fs.rename(src, dst)
        if (process.platform !== 'win32') {
          await fs.chmod(dst, 0o600).catch(() => {})
        }
      } catch (cause) {
        if (errnoCode(cause) !== 'ENOENT') throw cause
      }
    }
    const firstBackup = join(logsDir, `${fileName}.1`)
    try {
      await fs.rename(filePath, firstBackup)
      if (process.platform !== 'win32') {
        await fs.chmod(firstBackup, 0o600).catch(() => {})
      }
    } catch (cause) {
      if (errnoCode(cause) !== 'ENOENT') throw cause
    }
    await pruneExpiredAndExcessBackups()
  }

  async function writeLineSerialized(line: string): Promise<void> {
    if (options.writer) {
      await options.writer(line, filePath)
      return
    }
    await ensureSecureLogsDir()
    const payload = Buffer.from(line, 'utf8')
    const currentSize = await verifyAuditFileIfExists(filePath)
    if (currentSize > 0 && currentSize + payload.byteLength > maxBytes) {
      await rotateBackups()
    }
    const handle = await fs.open(filePath, openAppendFlags(), 0o600)
    try {
      const fdStats = await handle.stat()
      if (!fdStats.isFile()) {
        throw auditGuardError(
          'AUDIT_NOT_REGULAR_FILE',
          `Opened security audit target is not a regular file: ${filePath}`
        )
      }
      if (process.platform !== 'win32') {
        if (expectedUid !== undefined && fdStats.uid !== expectedUid) {
          throw auditGuardError(
            'AUDIT_OWNER_MISMATCH',
            `Security audit log owned by uid ${fdStats.uid}, expected ${expectedUid}`
          )
        }
        await handle.chmod(0o600)
      }
      let offset = 0
      while (offset < payload.byteLength) {
        const { bytesWritten } = await handle.write(payload, offset, payload.byteLength - offset)
        if (bytesWritten <= 0) {
          throw auditGuardError(
            'AUDIT_SHORT_WRITE',
            'Short write (0 bytes) while persisting security audit record'
          )
        }
        offset += bytesWritten
      }
    } finally {
      await handle.close().catch(() => {})
    }
    await pruneExpiredAndExcessBackups()
  }

  function enqueueWrite(line: string): Promise<void> {
    const task = writeChain.then(() => writeLineSerialized(line))
    // Keep the chain healthy even if an individual write fails.
    writeChain = task.catch(() => {})
    return task
  }

  function markDegraded(cause: unknown, event: SecurityAuditEvent): string {
    const msg = errorMessage(cause)
    securityPersistenceDegraded = true
    failedWriteCount += 1
    lastError = msg
    lastErrorAt = new Date(clock()).toISOString()
    const warning = `Security audit persistence degraded (${event.actionClass}/${event.action}): ${msg}`
    try {
      onWarning(warning)
    } catch {
      // Never throw from warning sink
    }
    return warning
  }

  return {
    async record(eventInput: SecurityAuditEventInput): Promise<SecurityAuditRecordResult> {
      const event = sanitizeAuditEvent(eventInput, clock)
      if (closed) {
        if (event.actionClass === 'privilege_increase') {
          return {
            ok: false,
            eventId: event.eventId,
            actionClass: event.actionClass,
            auditDegraded: true,
            error: 'Audit logger closed'
          }
        }
        return {
          ok: true,
          eventId: event.eventId,
          actionClass: event.actionClass,
          auditDegraded: false
        }
      }
      const line = `${JSON.stringify(event)}\n`
      try {
        await enqueueWrite(line)
        return {
          ok: true,
          eventId: event.eventId,
          actionClass: event.actionClass,
          auditDegraded: false
        }
      } catch (cause) {
        const warning = markDegraded(cause, event)
        if (event.actionClass === 'privilege_increase') {
          return {
            ok: false,
            eventId: event.eventId,
            actionClass: event.actionClass,
            auditDegraded: true,
            warning,
            error: lastError
          }
        }
        return {
          ok: true,
          eventId: event.eventId,
          actionClass: event.actionClass,
          auditDegraded: true,
          warning
        }
      }
    },

    getStatus(): SecurityAuditStatus {
      return {
        securityPersistenceDegraded,
        ...(lastError !== undefined ? { lastError } : {}),
        ...(lastErrorAt !== undefined ? { lastErrorAt } : {}),
        failedWriteCount,
        revokedDeviceIds: [...guard.revokedDeviceIds],
        revokedPeerNodeIds: [...guard.revokedPeerNodeIds],
        disabledSwitches: [...guard.disabledSwitches]
      }
    },

    markDeviceRevoked: guard.markDeviceRevoked,
    isDeviceRevoked: guard.isDeviceRevoked,
    clearDeviceRevoked: guard.clearDeviceRevoked,
    markPeerRevoked: guard.markPeerRevoked,
    isPeerRevoked: guard.isPeerRevoked,
    clearPeerRevoked: guard.clearPeerRevoked,
    markSwitchDisabled: guard.markSwitchDisabled,
    isSwitchDisabled: guard.isSwitchDisabled,
    clearSwitchDisabled: guard.clearSwitchDisabled,

    async close(): Promise<void> {
      closed = true
      await writeChain
    }
  }
}

export function createNoopSecurityAuditPort(): SecurityAuditPort {
  const guard = createGuardState()
  return {
    async record(eventInput: SecurityAuditEventInput): Promise<SecurityAuditRecordResult> {
      const event = sanitizeAuditEvent(eventInput)
      return {
        ok: true,
        eventId: event.eventId,
        actionClass: event.actionClass,
        auditDegraded: false
      }
    },
    getStatus(): SecurityAuditStatus {
      return {
        securityPersistenceDegraded: false,
        failedWriteCount: 0,
        revokedDeviceIds: [...guard.revokedDeviceIds],
        revokedPeerNodeIds: [...guard.revokedPeerNodeIds],
        disabledSwitches: [...guard.disabledSwitches]
      }
    },
    markDeviceRevoked: guard.markDeviceRevoked,
    isDeviceRevoked: guard.isDeviceRevoked,
    clearDeviceRevoked: guard.clearDeviceRevoked,
    markPeerRevoked: guard.markPeerRevoked,
    isPeerRevoked: guard.isPeerRevoked,
    clearPeerRevoked: guard.clearPeerRevoked,
    markSwitchDisabled: guard.markSwitchDisabled,
    isSwitchDisabled: guard.isSwitchDisabled,
    clearSwitchDisabled: guard.clearSwitchDisabled
  }
}
