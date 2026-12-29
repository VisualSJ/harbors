import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import {
  createHarborError,
  err,
  ok,
  type HostedProcessChunk,
  type HostedProcessExit,
  type HostedProcessInfo,
  type HostedProcessMetadata,
  type HostedProcessSpawnOptions,
  type HostedProcessStream,
  type Result,
  type SessionId
} from '@harbor/contracts'
import { spawnPtyProcess, type SpawnedPtyProcess } from '@harbor/pty'
import { ProcessOutputRingBuffer, splitPipeSegments } from './ring-buffer.js'

const DEFAULT_EXITED_RETENTION_MS = 5 * 60 * 1000
const textEncoder = new TextEncoder()

interface HostedRecord {
  readonly sessionId: SessionId
  readonly pid: number
  fgPgid: number
  readonly kind: 'pipe' | 'pty'
  readonly startedAtMs: number
  cols?: number
  rows?: number
  running: boolean
  exit: HostedProcessExit | null
  attached: boolean
  meta: HostedProcessMetadata
  readonly ring: ProcessOutputRingBuffer
  cleanupTimer?: ReturnType<typeof setTimeout>
  readonly writeBytes: (bytes: Uint8Array) => Result<void>
  readonly endStdinFn: () => Result<void>
  readonly resizeFn: (cols: number, rows: number) => void
  readonly setPaused?: (paused: boolean) => void
  readonly killFn: (signal?: string) => void
}

export interface ProcessManagerListeners {
  readonly onOutput?: (sessionId: SessionId, chunk: HostedProcessChunk) => void
  readonly onExit?: (sessionId: SessionId, exit: HostedProcessExit) => void
  readonly onFgChange?: (sessionId: SessionId, fgPgid: number) => void
}

export interface ProcessManager {
  list(): readonly HostedProcessInfo[]
  getInfo(sessionId: SessionId): HostedProcessInfo | undefined
  spawn(options: HostedProcessSpawnOptions, attachImmediately?: boolean): Promise<Result<HostedProcessInfo>>
  attach(
    sessionId: SessionId,
    afterSeq?: number
  ): Result<{ readonly info: HostedProcessInfo; readonly replay: readonly HostedProcessChunk[] }>
  detach(sessionId: SessionId): Result<void>
  write(sessionId: SessionId, data: Uint8Array | string): Result<void>
  endStdin(sessionId: SessionId): Result<void>
  resize(sessionId: SessionId, cols: number, rows: number): Result<void>
  updateMeta(
    sessionId: SessionId,
    patch: Partial<HostedProcessMetadata>,
    ackSeq?: number
  ): Result<HostedProcessInfo>
  kill(sessionId: SessionId, signal?: string): Result<void>
  pausePipe(sessionId: SessionId): void
  resumePipes(): void
  prepareHandover(): void
  terminateAll(): Promise<void>
  dispose(): Promise<void>
}

export interface ProcessManagerOptions {
  readonly exitedRetentionMs?: number
  readonly maxBufferBytes?: number
  readonly listeners?: ProcessManagerListeners
}

function toInfo(record: HostedRecord): HostedProcessInfo {
  return {
    sessionId: record.sessionId,
    pid: record.pid,
    fgPgid: record.fgPgid,
    kind: record.kind,
    running: record.running,
    exit: record.exit,
    headSeq: record.ring.headSeq,
    tailSeq: record.ring.tailSeq,
    cols: record.cols,
    rows: record.rows,
    meta: record.meta,
    startedAtMs: record.startedAtMs
  }
}

function mergeMeta(
  current: HostedProcessMetadata,
  patch: Partial<HostedProcessMetadata>,
  ackSeq?: number
): HostedProcessMetadata {
  const nextCustom =
    current.custom || patch.custom
      ? { ...(current.custom ?? {}), ...(patch.custom ?? {}) }
      : undefined
  return {
    ...current,
    ...patch,
    kind: patch.kind ?? current.kind,
    ...(nextCustom ? { custom: nextCustom } : {}),
    ...(ackSeq !== undefined ? { ackSeq } : patch.ackSeq !== undefined ? { ackSeq: patch.ackSeq } : {})
  }
}

export function createProcessManager(options: ProcessManagerOptions = {}): ProcessManager {
  const exitedRetentionMs = options.exitedRetentionMs ?? DEFAULT_EXITED_RETENTION_MS
  const records = new Map<SessionId, HostedRecord>()
  const paused = new Set<HostedRecord>()
  const resume = (record: HostedRecord): void => {
    if (paused.delete(record)) record.setPaused?.(false)
  }
  const exitWaiters = new Map<SessionId, Set<() => void>>()
  let listeners: ProcessManagerListeners = options.listeners ?? {}
  let disposed = false

  const emitExitWaiters = (sessionId: SessionId): void => {
    const waiters = exitWaiters.get(sessionId)
    if (!waiters) return
    exitWaiters.delete(sessionId)
    for (const resolve of waiters) resolve()
  }

  const pushOutput = (record: HostedRecord, stream: HostedProcessStream, raw: Uint8Array): void => {
    const chunk = record.ring.push(stream, raw)
    if (record.attached) {
      listeners.onOutput?.(record.sessionId, chunk)
    }
  }

  const markExited = (record: HostedRecord, exitCode: number | null, signal: string | null): void => {
    if (!record.running) return
    resume(record)
    record.running = false
    record.exit = {
      exitCode,
      signal,
      exitedAtMs: Date.now()
    }
    emitExitWaiters(record.sessionId)
    if (record.attached) {
      listeners.onExit?.(record.sessionId, record.exit)
    }
    if (exitedRetentionMs > 0 && !disposed) {
      record.cleanupTimer = setTimeout(() => {
        if (records.get(record.sessionId) === record && !record.running) {
          records.delete(record.sessionId)
        }
      }, exitedRetentionMs)
      record.cleanupTimer.unref?.()
    }
  }

  const spawnPipeRecord = async (spawnOpts: HostedProcessSpawnOptions): Promise<Result<HostedRecord>> => {
    let child: ChildProcessByStdio<Writable, Readable, Readable>
    try {
      child = spawn(spawnOpts.command, [...spawnOpts.args], {
        cwd: spawnOpts.cwd,
        env: spawnOpts.env ? { ...process.env, ...spawnOpts.env } : process.env,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (cause) {
      return err(
        createHarborError(
          'UNAVAILABLE',
          `Failed to spawn process ${spawnOpts.command}: ${cause instanceof Error ? cause.message : String(cause)}`
        )
      )
    }

    // Attach error/close handlers synchronously BEFORE awaiting spawn so ENOENT
    // or other async spawn failures never trigger an unhandled 'error' crash.
    const spawnRes = await new Promise<Result<void>>((resolveSpawn) => {
      const onSpawn = (): void => {
        child.off('error', onError)
        resolveSpawn(ok(undefined))
      }
      const onError = (cause: NodeJS.ErrnoException): void => {
        child.off('spawn', onSpawn)
        resolveSpawn(
          err(
            createHarborError(
              'UNAVAILABLE',
              `Failed to spawn process ${spawnOpts.command}: ${cause.message}`
            )
          )
        )
      }
      child.once('spawn', onSpawn)
      child.once('error', onError)
    })
    if (!spawnRes.ok) {
      return spawnRes
    }

    const pid = child.pid ?? 0
    if (pid <= 0) {
      return err(createHarborError('UNAVAILABLE', `Spawned process ${spawnOpts.command} without PID`))
    }

    const ring = new ProcessOutputRingBuffer(options.maxBufferBytes)
    let stdinClosedReason: string | null = null
    child.stdin.on('error', (cause) => {
      stdinClosedReason = cause.message || 'stdin error'
    })
    child.stdin.on('close', () => {
      stdinClosedReason ??= 'stdin closed'
    })

    const record: HostedRecord = {
      sessionId: spawnOpts.sessionId,
      pid,
      fgPgid: pid,
      kind: 'pipe',
      startedAtMs: Date.now(),
      running: true,
      exit: null,
      attached: true,
      meta: mergeMeta(
        {
          kind: 'pipe',
          cwd: spawnOpts.cwd,
          command: spawnOpts.command,
          args: [...spawnOpts.args]
        },
        spawnOpts.meta ?? {}
      ),
      ring,
      writeBytes(bytes) {
        if (
          stdinClosedReason !== null ||
          child.stdin.destroyed ||
          child.stdin.writableEnded ||
          !child.stdin.writable
        ) {
          return err(
            createHarborError(
              'CONFLICT',
              `Hosted process "${spawnOpts.sessionId}" stdin is not writable${stdinClosedReason ? ` (${stdinClosedReason})` : ''}`
            )
          )
        }
        try {
          child.stdin.write(bytes)
          return ok(undefined)
        } catch (cause) {
          return err(
            createHarborError(
              'INTERNAL',
              `Failed writing to hosted process "${spawnOpts.sessionId}" stdin: ${cause instanceof Error ? cause.message : String(cause)}`
            )
          )
        }
      },
      endStdinFn() {
        if (stdinClosedReason !== null && child.stdin.destroyed) {
          return err(
            createHarborError(
              'CONFLICT',
              `Hosted process "${spawnOpts.sessionId}" stdin is already closed (${stdinClosedReason})`
            )
          )
        }
        if (!child.stdin.destroyed && child.stdin.writable) {
          child.stdin.end()
        }
        return ok(undefined)
      },
      setPaused(value) {
        for (const stream of [child.stdout, child.stderr]) {
          if (value) stream.pause()
          else stream.resume()
        }
      },
      resizeFn() {},
      killFn(signal = 'SIGTERM') {
        try {
          child.kill(signal as NodeJS.Signals)
        } catch {
          // Process may have exited already
        }
      }
    }

    child.stdout.on('data', (buf: Buffer | string) => {
      const raw = typeof buf === 'string' ? textEncoder.encode(buf) : new Uint8Array(buf)
      for (const seg of splitPipeSegments(raw)) {
        pushOutput(record, 'stdout', seg)
      }
    })

    child.stderr.on('data', (buf: Buffer | string) => {
      const raw = typeof buf === 'string' ? textEncoder.encode(buf) : new Uint8Array(buf)
      for (const seg of splitPipeSegments(raw)) {
        pushOutput(record, 'stderr', seg)
      }
    })

    child.on('error', (cause) => {
      const msg = textEncoder.encode(`[process error] ${cause.message}\n`)
      pushOutput(record, 'stderr', msg)
      markExited(record, null, 'SPAWN_ERROR')
    })

    child.once('close', (code, signal) => {
      markExited(record, code, signal)
    })

    return ok(record)
  }

  const spawnPtyRecord = async (spawnOpts: HostedProcessSpawnOptions): Promise<Result<HostedRecord>> => {
    const cols = Math.max(1, Math.floor(spawnOpts.cols ?? 120))
    const rows = Math.max(1, Math.floor(spawnOpts.rows ?? 36))
    let ptyProc: SpawnedPtyProcess
    try {
      ptyProc = await spawnPtyProcess({
        command: spawnOpts.command,
        args: [...spawnOpts.args],
        cwd: spawnOpts.cwd,
        cols,
        rows,
        env: spawnOpts.env
      })
    } catch (cause) {
      return err(
        createHarborError(
          'UNAVAILABLE',
          `Failed to spawn PTY ${spawnOpts.command}: ${cause instanceof Error ? cause.message : String(cause)}`
        )
      )
    }

    const ring = new ProcessOutputRingBuffer(options.maxBufferBytes)
    const record: HostedRecord = {
      sessionId: spawnOpts.sessionId,
      pid: ptyProc.pid,
      fgPgid: ptyProc.getFgPgid(),
      kind: 'pty',
      startedAtMs: Date.now(),
      cols,
      rows,
      running: true,
      exit: null,
      attached: true,
      meta: mergeMeta(
        {
          kind: 'pty',
          cwd: spawnOpts.cwd,
          command: spawnOpts.command,
          args: [...spawnOpts.args]
        },
        spawnOpts.meta ?? {}
      ),
      ring,
      writeBytes(bytes) {
        try {
          ptyProc.write(bytes)
          return ok(undefined)
        } catch (cause) {
          return err(
            createHarborError(
              'INTERNAL',
              `Failed writing to PTY "${spawnOpts.sessionId}": ${cause instanceof Error ? cause.message : String(cause)}`
            )
          )
        }
      },
      endStdinFn() {
        return ok(undefined)
      },
      resizeFn(nextCols, nextRows) {
        record.cols = nextCols
        record.rows = nextRows
        ptyProc.resize(nextCols, nextRows)
      },
      killFn(signal = 'SIGTERM') {
        ptyProc.kill(signal)
      }
    }

    const unsubData = ptyProc.onData((chunk) => {
      const nextFg = ptyProc.getFgPgid()
      if (nextFg !== record.fgPgid) {
        record.fgPgid = nextFg
        if (record.attached) {
          listeners.onFgChange?.(record.sessionId, nextFg)
        }
      }
      pushOutput(record, 'pty', chunk)
    })

    const unsubExit = ptyProc.onExit((info) => {
      unsubData()
      unsubExit()
      markExited(record, info.exitCode, info.signal)
    })

    return ok(record)
  }

  return {
    list(): readonly HostedProcessInfo[] {
      return Array.from(records.values(), (record) => {
        if (record.kind === 'pty' && record.running) {
          // fgPgid stays updated on data; no blocking OS call needed here
        }
        return toInfo(record)
      })
    },

    getInfo(sessionId: SessionId): HostedProcessInfo | undefined {
      const record = records.get(sessionId)
      return record ? toInfo(record) : undefined
    },

    async spawn(
      spawnOpts: HostedProcessSpawnOptions,
      attachImmediately = true
    ): Promise<Result<HostedProcessInfo>> {
      if (disposed) {
        return err(createHarborError('UNAVAILABLE', 'Process host has shut down'))
      }
      const existing = records.get(spawnOpts.sessionId)
      if (existing) {
        if (existing.running) {
          return err(
            createHarborError('CONFLICT', `Hosted process already running for "${spawnOpts.sessionId}"`)
          )
        }
        if (existing.cleanupTimer) clearTimeout(existing.cleanupTimer)
        records.delete(spawnOpts.sessionId)
      }

      const spawned =
        spawnOpts.kind === 'pty'
          ? await spawnPtyRecord(spawnOpts)
          : await spawnPipeRecord(spawnOpts)
      if (!spawned.ok) return spawned

      const record = spawned.value
      record.attached = attachImmediately
      records.set(record.sessionId, record)
      return ok(toInfo(record))
    },

    attach(
      sessionId: SessionId,
      afterSeq = 0
    ): Result<{ readonly info: HostedProcessInfo; readonly replay: readonly HostedProcessChunk[] }> {
      const record = records.get(sessionId)
      if (!record) {
        return err(createHarborError('NOT_FOUND', `Hosted process "${sessionId}" not found`))
      }
      if (record.kind === 'pipe' && afterSeq < record.ring.headSeq) {
        return err(createHarborError('OUTCOME_UNKNOWN', 'Hosted output was evicted before replay', {
          afterSeq, evictedThrough: record.ring.headSeq
        }))
      }
      record.attached = true
      const replay = record.ring.since(afterSeq)
      return ok({ info: toInfo(record), replay })
    },

    detach(sessionId: SessionId): Result<void> {
      const record = records.get(sessionId)
      if (!record) {
        return err(createHarborError('NOT_FOUND', `Hosted process "${sessionId}" not found`))
      }
      record.attached = false
      resume(record)
      return ok(undefined)
    },

    write(sessionId: SessionId, data: Uint8Array | string): Result<void> {
      const record = records.get(sessionId)
      if (!record) {
        return err(createHarborError('NOT_FOUND', `Hosted process "${sessionId}" not found`))
      }
      if (!record.running) {
        return err(createHarborError('CONFLICT', `Hosted process "${sessionId}" already exited`))
      }
      const bytes = typeof data === 'string' ? textEncoder.encode(data) : data
      return record.writeBytes(bytes)
    },

    endStdin(sessionId: SessionId): Result<void> {
      const record = records.get(sessionId)
      if (!record) {
        return err(createHarborError('NOT_FOUND', `Hosted process "${sessionId}" not found`))
      }
      if (!record.running) {
        return err(createHarborError('CONFLICT', `Hosted process "${sessionId}" already exited`))
      }
      return record.endStdinFn()
    },

    resize(sessionId: SessionId, cols: number, rows: number): Result<void> {
      const record = records.get(sessionId)
      if (!record) {
        return err(createHarborError('NOT_FOUND', `Hosted process "${sessionId}" not found`))
      }
      if (!record.running) {
        return err(createHarborError('CONFLICT', `Hosted process "${sessionId}" already exited`))
      }
      record.resizeFn(Math.max(1, Math.floor(cols)), Math.max(1, Math.floor(rows)))
      return ok(undefined)
    },

    updateMeta(
      sessionId: SessionId,
      patch: Partial<HostedProcessMetadata>,
      ackSeq?: number
    ): Result<HostedProcessInfo> {
      const record = records.get(sessionId)
      if (!record) {
        return err(createHarborError('NOT_FOUND', `Hosted process "${sessionId}" not found`))
      }
      record.meta = mergeMeta(record.meta, patch, ackSeq)
      return ok(toInfo(record))
    },

    kill(sessionId: SessionId, signal = 'SIGTERM'): Result<void> {
      const record = records.get(sessionId)
      if (!record) {
        return err(createHarborError('NOT_FOUND', `Hosted process "${sessionId}" not found`))
      }
      if (record.running) {
        record.killFn(signal)
      }
      return ok(undefined)
    },

    pausePipe(sessionId) {
      const record = records.get(sessionId)
      if (!record?.attached || !record.setPaused || paused.has(record)) return
      paused.add(record)
      record.setPaused(true)
    },

    resumePipes() {
      for (const record of paused) resume(record)
    },

    prepareHandover(): void {
      for (const record of records.values()) {
        record.attached = false
        resume(record)
      }
    },

    async terminateAll(): Promise<void> {
      const active = Array.from(records.values()).filter((r) => r.running)
      if (active.length === 0) return

      await Promise.all(
        active.map(
          (record) =>
            new Promise<void>((resolveWait) => {
              if (!record.running) {
                resolveWait()
                return
              }
              let waiters = exitWaiters.get(record.sessionId)
              if (!waiters) {
                waiters = new Set()
                exitWaiters.set(record.sessionId, waiters)
              }
              const timer = setTimeout(() => {
                if (record.running) {
                  record.killFn('SIGKILL')
                }
                const forceTimer = setTimeout(() => {
                  resolveWait()
                }, 400)
                forceTimer.unref?.()
              }, 1200)
              timer.unref?.()
              waiters.add(() => {
                clearTimeout(timer)
                resolveWait()
              })
              record.killFn('SIGTERM')
            })
        )
      )
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      for (const record of records.values()) {
        if (record.cleanupTimer) clearTimeout(record.cleanupTimer)
      }
      await this.terminateAll()
      records.clear()
    }
  }
}
