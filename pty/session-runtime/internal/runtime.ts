import {
  createHarborError,
  err,
  ok,
  type ForegroundProcessSnapshot,
  type HostedProcessInfo,
  type IHostedProcess,
  type IProcessHostClient,
  type IPtyRuntime,
  type PtyCreateOptions,
  type PtyDataChunk,
  type Result,
  type SessionId,
  type TerminalExitEvent,
  type TerminalSnapshot
} from '@harbor/contracts'
import {
  BoundedFlowController,
  DEFAULT_AUTO_RESUME_TIMEOUT_MS,
  DEFAULT_MAX_BUFFERED_BYTES
} from '../../flow-control/index.js'
import {
  probeForegroundProcess,
  type ForegroundProbeInput
} from '../../foreground-probe/index.js'
import {
  spawnPtyProcess,
  type ProcessExitInfo,
  type SpawnPtyOptions,
  type SpawnedPtyProcess
} from '../../process-spawn/index.js'
import { createVtEmulator, type VtEmulator } from '../../vt-emulator/index.js'

export interface PtyRuntimeOptions {
  readonly maxBufferedBytes?: number
  readonly replayBufferMaxBytes?: number
  readonly autoResumeTimeoutMs?: number
  readonly scrollback?: number
  readonly killGraceTimeoutMs?: number
  readonly processHost?: IProcessHostClient
  readonly spawnProcess?: (options: SpawnPtyOptions) => Promise<SpawnedPtyProcess>
  readonly probeForeground?: (input: ForegroundProbeInput) => Promise<ForegroundProcessSnapshot>
}

const DEFAULT_REPLAY_BUFFER_MAX_BYTES = 2 * 1024 * 1024

interface ReplayChunk {
  readonly seq: number
  readonly data: Uint8Array
}

interface ReplayBuffer {
  readonly chunks: ReplayChunk[]
  totalBytes: number
  evictedThroughSeq: number
}

function createReplayBuffer(): ReplayBuffer {
  return { chunks: [], totalBytes: 0, evictedThroughSeq: 0 }
}

function pushReplayChunk(buffer: ReplayBuffer, seq: number, data: Uint8Array, maxBytes: number): void {
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  buffer.chunks.push({ seq, data: copy })
  buffer.totalBytes += copy.byteLength
  while (buffer.chunks.length > 0 && buffer.totalBytes > maxBytes) {
    const removed = buffer.chunks.shift()!
    buffer.totalBytes -= removed.data.byteLength
    buffer.evictedThroughSeq = removed.seq
  }
}

function readReplayDeltaBase64(buffer: ReplayBuffer, afterSeq: number, currentSeq: number): string | null {
  if (afterSeq === currentSeq) return ''
  if (afterSeq > currentSeq || afterSeq < buffer.evictedThroughSeq) return null
  const slice: Uint8Array[] = []
  let expectedSeq = afterSeq + 1
  let total = 0
  for (const chunk of buffer.chunks) {
    if (chunk.seq <= afterSeq) continue
    if (chunk.seq > currentSeq) break
    if (chunk.seq !== expectedSeq) return null
    slice.push(chunk.data)
    total += chunk.data.byteLength
    expectedSeq += 1
  }
  if (expectedSeq !== currentSeq + 1) return null
  const joined = Buffer.allocUnsafe(total)
  let offset = 0
  for (const part of slice) {
    joined.set(part, offset)
    offset += part.byteLength
  }
  return joined.toString('base64')
}

interface ActivePtySession {
  readonly sessionId: SessionId
  readonly process: SpawnedPtyProcess
  readonly hostedProcess?: IHostedProcess
  readonly emulator: VtEmulator
  readonly replay: ReplayBuffer
  readonly flowController: BoundedFlowController<PtyDataChunk>
  readonly initialCommand: string
  readonly initialArgv: readonly string[]
  readonly exitPromise: Promise<void>
  readonly resolveExit: () => void
  readonly unsubData: () => void
  readonly unsubExit: () => void
  attachedCount: number
  finalized: boolean
}

function wrapHostedPtyProcess(hosted: IHostedProcess): SpawnedPtyProcess {
  return {
    pid: hosted.info.pid,
    isPty: true,
    write(data: Uint8Array): void {
      void hosted.write(data)
    },
    resize(cols: number, rows: number): void {
      void hosted.resize(cols, rows)
    },
    kill(signal?: string): void {
      void hosted.kill(signal)
    },
    getFgPgid(): number {
      return hosted.getFgPgid()
    },
    onData(listener: (chunk: Uint8Array) => void): () => void {
      return hosted.onData((chunk) => listener(chunk.data))
    },
    onExit(listener: (info: ProcessExitInfo) => void): () => void {
      return hosted.onExit((exit) =>
        listener({ exitCode: exit.exitCode, signal: exit.signal })
      )
    }
  }
}

function defaultShellCommand(): string {
  if (process.platform === 'win32') {
    return process.env.COMSPEC || 'cmd.exe'
  }
  return process.env.SHELL || '/bin/sh'
}

function isValidDimension(value: number): boolean {
  return Number.isFinite(value) && value >= 1
}

function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(false)
      }
    }, timeoutMs)
    timer.unref?.()

    promise.then(
      () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(true)
        }
      },
      () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(true)
        }
      }
    )
  })
}

export function createPtyRuntime(options: PtyRuntimeOptions = {}): IPtyRuntime {
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES
  const replayBufferMaxBytes = Math.max(0, options.replayBufferMaxBytes ?? DEFAULT_REPLAY_BUFFER_MAX_BYTES)
  const autoResumeTimeoutMs = options.autoResumeTimeoutMs ?? DEFAULT_AUTO_RESUME_TIMEOUT_MS
  const scrollback = options.scrollback ?? 5000
  const killGraceTimeoutMs = Math.max(50, options.killGraceTimeoutMs ?? 1500)
  const spawnFn = options.spawnProcess ?? spawnPtyProcess
  const probeFn = options.probeForeground ?? probeForegroundProcess

  const sessions = new Map<SessionId, ActivePtySession>()
  const creatingSessions = new Set<SessionId>()
  const dataListeners = new Set<(chunk: PtyDataChunk) => void>()
  const exitListeners = new Set<(event: TerminalExitEvent) => void>()
  let disposed = false

  const emitData = (chunk: PtyDataChunk): void => {
    for (const listener of dataListeners) {
      try {
        listener(chunk)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  const emitExit = (event: TerminalExitEvent): void => {
    for (const listener of exitListeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  const finalizeSession = (session: ActivePtySession, exitInfo: ProcessExitInfo): void => {
    if (session.finalized) {
      return
    }
    session.finalized = true
    session.unsubData()
    session.unsubExit()
    if (session.flowController.isPaused) {
      session.flowController.resume()
    }
    session.flowController.dispose()
    session.emulator.dispose()
    session.replay.chunks.length = 0
    session.replay.totalBytes = 0
    sessions.delete(session.sessionId)
    session.resolveExit()
    emitExit({
      sessionId: session.sessionId,
      exitCode: exitInfo.exitCode,
      signal: exitInfo.signal
    })
  }

  const buildSnapshot = async (session: ActivePtySession): Promise<TerminalSnapshot> => {
    const vt = await session.emulator.snapshot()
    return {
      sessionId: session.sessionId,
      mode: 'snapshot',
      snapshotAnsi: vt.snapshotAnsi,
      seq: vt.seq,
      cols: vt.cols,
      rows: vt.rows,
      fgPgid: session.process.getFgPgid(),
      title: vt.title,
      cwd: vt.cwd
    }
  }

  return {
    async create(createOpts: PtyCreateOptions): Promise<Result<TerminalSnapshot>> {
      if (disposed) {
        return err(createHarborError('UNAVAILABLE', 'PTY runtime has been disposed'))
      }
      if (!createOpts.sessionId || createOpts.sessionId.trim().length === 0) {
        return err(createHarborError('INVALID_ARGUMENT', 'sessionId must be a non-empty string'))
      }
      if (!isValidDimension(createOpts.cols) || !isValidDimension(createOpts.rows)) {
        return err(
          createHarborError('INVALID_ARGUMENT', 'cols and rows must be positive numbers', {
            cols: createOpts.cols,
            rows: createOpts.rows
          })
        )
      }
      if (sessions.has(createOpts.sessionId) || creatingSessions.has(createOpts.sessionId)) {
        return err(
          createHarborError('CONFLICT', `PTY session "${createOpts.sessionId}" already exists`)
        )
      }

      const cols = Math.floor(createOpts.cols)
      const rows = Math.floor(createOpts.rows)
      const command = createOpts.command ?? defaultShellCommand()
      const args = createOpts.args ? [...createOpts.args] : []

      creatingSessions.add(createOpts.sessionId)
      let proc: SpawnedPtyProcess
      let hostedProcess: IHostedProcess | undefined
      try {
        if (options.processHost && !options.spawnProcess) {
          const spawned = await options.processHost.spawn({
            sessionId: createOpts.sessionId,
            kind: 'pty',
            command,
            args,
            cwd: createOpts.cwd,
            cols,
            rows,
            env: createOpts.env,
            meta: {
              kind: 'pty',
              cwd: createOpts.cwd,
              command,
              args
            }
          })
          if (!spawned.ok) {
            return spawned
          }
          hostedProcess = spawned.value
          proc = wrapHostedPtyProcess(hostedProcess)
        } else {
          proc = await spawnFn({
            command,
            args,
            cwd: createOpts.cwd,
            cols,
            rows,
            env: createOpts.env
          })
        }
      } catch (error) {
        creatingSessions.delete(createOpts.sessionId)
        const message = error instanceof Error ? error.message : String(error)
        return err(createHarborError('INTERNAL', `Failed to spawn PTY process: ${message}`))
      } finally {
        creatingSessions.delete(createOpts.sessionId)
      }

      if (disposed) {
        proc.kill('SIGKILL')
        return err(createHarborError('UNAVAILABLE', 'PTY runtime was disposed during session creation'))
      }

      const emulator = createVtEmulator({
        cols,
        rows,
        cwd: createOpts.cwd,
        scrollback
      })

      const flowController = new BoundedFlowController<PtyDataChunk>({
        maxBufferedBytes,
        autoResumeTimeoutMs,
        getByteLength: (chunk) => chunk.data.byteLength,
        onDeliver: emitData
      })

      let resolveExit!: () => void
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve
      })

      const session: ActivePtySession = {
        sessionId: createOpts.sessionId,
        process: proc,
        hostedProcess,
        emulator,
        replay: createReplayBuffer(),
        flowController,
        initialCommand: command,
        initialArgv: [command, ...args],
        exitPromise,
        resolveExit,
        unsubData: () => {},
        unsubExit: () => {},
        attachedCount: 0,
        finalized: false
      }

      sessions.set(createOpts.sessionId, session)

      const unsubData = proc.onData((data) => {
        if (session.finalized) {
          return
        }
        const seq = session.emulator.write(data)
        pushReplayChunk(session.replay, seq, data, replayBufferMaxBytes)
        const fgPgid = session.process.getFgPgid()
        session.flowController.push({
          sessionId: session.sessionId,
          seq,
          fgPgid,
          data
        })
      })

      const unsubExit = proc.onExit((exitInfo) => {
        finalizeSession(session, exitInfo)
      })

      Object.assign(session, { unsubData, unsubExit })

      const snapshot = await buildSnapshot(session)
      return ok(snapshot)
    },

    async attach(
      sessionId: SessionId,
      cols?: number,
      rows?: number,
      afterSeq?: number
    ): Promise<Result<TerminalSnapshot>> {
      const session = sessions.get(sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `PTY session "${sessionId}" not found`))
      }

      if (cols !== undefined || rows !== undefined) {
        if (
          cols === undefined ||
          rows === undefined ||
          !isValidDimension(cols) ||
          !isValidDimension(rows)
        ) {
          return err(
            createHarborError('INVALID_ARGUMENT', 'Both cols and rows must be positive numbers')
          )
        }
        const safeCols = Math.floor(cols)
        const safeRows = Math.floor(rows)
        session.process.resize(safeCols, safeRows)
        session.emulator.resize(safeCols, safeRows)
      }

      session.attachedCount += 1
      if (afterSeq !== undefined && Number.isSafeInteger(afterSeq) && afterSeq >= 0) {
        const currentSeq = session.emulator.seq
        const deltaBase64 = readReplayDeltaBase64(session.replay, afterSeq, currentSeq)
        if (deltaBase64 !== null) {
          return ok({
            sessionId: session.sessionId,
            mode: 'delta',
            snapshotAnsi: '',
            deltaBase64,
            seq: currentSeq,
            cols: session.emulator.cols,
            rows: session.emulator.rows,
            fgPgid: session.process.getFgPgid(),
            title: session.emulator.title,
            cwd: session.emulator.cwd
          })
        }
      }
      const snapshot = await buildSnapshot(session)
      return ok(snapshot)
    },

    async attachHosted(info: HostedProcessInfo): Promise<Result<TerminalSnapshot>> {
      if (disposed) {
        return err(createHarborError('UNAVAILABLE', 'PTY runtime has been disposed'))
      }
      if (!options.processHost) {
        return err(createHarborError('UNAVAILABLE', 'PTY runtime has no processHost configured'))
      }
      if (sessions.has(info.sessionId)) {
        return this.attach(info.sessionId)
      }

      const attached = await options.processHost.attach(info.sessionId, 0)
      if (!attached.ok) return attached
      const hostedProcess = attached.value
      const proc = wrapHostedPtyProcess(hostedProcess)

      const cols = Math.max(1, Math.floor(info.cols ?? 120))
      const rows = Math.max(1, Math.floor(info.rows ?? 36))
      const cwd = info.meta.cwd ?? process.cwd()
      const command = info.meta.command ?? defaultShellCommand()
      const args = info.meta.args ? [...info.meta.args] : []

      const emulator = createVtEmulator({
        cols,
        rows,
        cwd,
        scrollback
      })

      const flowController = new BoundedFlowController<PtyDataChunk>({
        maxBufferedBytes,
        autoResumeTimeoutMs,
        getByteLength: (chunk) => chunk.data.byteLength,
        onDeliver: emitData
      })

      let resolveExit!: () => void
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve
      })

      const session: ActivePtySession = {
        sessionId: info.sessionId,
        process: proc,
        hostedProcess,
        emulator,
        replay: createReplayBuffer(),
        flowController,
        initialCommand: command,
        initialArgv: [command, ...args],
        exitPromise,
        resolveExit,
        unsubData: () => {},
        unsubExit: () => {},
        attachedCount: 0,
        finalized: false
      }
      sessions.set(info.sessionId, session)

      const unsubData = proc.onData((data) => {
        if (session.finalized) return
        const seq = session.emulator.write(data)
        pushReplayChunk(session.replay, seq, data, replayBufferMaxBytes)
        const fgPgid = session.process.getFgPgid()
        session.flowController.push({
          sessionId: session.sessionId,
          seq,
          fgPgid,
          data
        })
      })
      const unsubExit = proc.onExit((exitInfo) => {
        finalizeSession(session, exitInfo)
      })
      Object.assign(session, { unsubData, unsubExit })

      // Allow queued replay chunks scheduled on microtask queue by attach() to populate VT emulator.
      await Promise.resolve()
      if (hostedProcess.info.headSeq > 0) {
        const notice = new TextEncoder().encode('\r\n[Harbors: earlier terminal output was truncated]\r\n')
        const noticeSeq = emulator.write(notice)
        pushReplayChunk(session.replay, noticeSeq, notice, replayBufferMaxBytes)
      }
      const snapshot = await buildSnapshot(session)
      return ok(snapshot)
    },

    detach(sessionId: SessionId): void {
      const session = sessions.get(sessionId)
      if (!session) {
        return
      }
      session.attachedCount = Math.max(0, session.attachedCount - 1)
    },

    write(sessionId: SessionId, data: Uint8Array): Result<void> {
      const session = sessions.get(sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `PTY session "${sessionId}" not found`))
      }
      try {
        session.process.write(data)
        return ok(undefined)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return err(createHarborError('INTERNAL', `Failed to write to PTY: ${message}`))
      }
    },

    fencedWrite(sessionId: SessionId, expectedFgPgid: number, data: Uint8Array): Result<void> {
      const session = sessions.get(sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `PTY session "${sessionId}" not found`))
      }
      if (session.process.degraded || !session.process.isPty) {
        if (session.process.fencedWrite) {
          const check = session.process.fencedWrite(expectedFgPgid, data)
          if (!check.ok) {
            return err(createHarborError('FENCE_MISMATCH', check.error.message))
          }
        }
        return err(
          createHarborError(
            'FENCE_MISMATCH',
            `Refusing fencedWrite for session "${sessionId}" in degraded pipe-fallback mode: cannot verify foreground process group (PGID)`
          )
        )
      }
      const actualFgPgid = session.process.getFgPgid()
      if (actualFgPgid !== expectedFgPgid) {
        return err(
          createHarborError(
            'FENCE_MISMATCH',
            `Foreground PGID mismatch for session "${sessionId}": expected ${expectedFgPgid}, got ${actualFgPgid}`,
            { sessionId, expectedFgPgid, actualFgPgid }
          )
        )
      }
      try {
        session.process.write(data)
        return ok(undefined)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return err(createHarborError('INTERNAL', `Failed to write to PTY: ${message}`))
      }
    },

    resize(sessionId: SessionId, cols: number, rows: number): Result<void> {
      const session = sessions.get(sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `PTY session "${sessionId}" not found`))
      }
      if (!isValidDimension(cols) || !isValidDimension(rows)) {
        return err(
          createHarborError('INVALID_ARGUMENT', 'cols and rows must be positive numbers', {
            cols,
            rows
          })
        )
      }
      const safeCols = Math.floor(cols)
      const safeRows = Math.floor(rows)
      session.process.resize(safeCols, safeRows)
      session.emulator.resize(safeCols, safeRows)
      return ok(undefined)
    },

    pause(sessionId: SessionId): Result<void> {
      const session = sessions.get(sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `PTY session "${sessionId}" not found`))
      }
      session.flowController.pause()
      return ok(undefined)
    },

    resume(sessionId: SessionId): Result<void> {
      const session = sessions.get(sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `PTY session "${sessionId}" not found`))
      }
      session.flowController.resume()
      return ok(undefined)
    },

    async kill(sessionId: SessionId, signal = 'SIGTERM'): Promise<Result<void>> {
      const session = sessions.get(sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `PTY session "${sessionId}" not found`))
      }

      session.process.kill(signal)
      const exited = await waitWithTimeout(session.exitPromise, killGraceTimeoutMs)
      if (!exited && !session.finalized) {
        if (signal !== 'SIGKILL') {
          session.process.kill('SIGKILL')
          await waitWithTimeout(session.exitPromise, 500)
        }
        if (!session.finalized) {
          finalizeSession(session, { exitCode: null, signal: 'SIGKILL' })
        }
      }

      return ok(undefined)
    },

    async inspectForeground(sessionId: SessionId): Promise<Result<ForegroundProcessSnapshot>> {
      const session = sessions.get(sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `PTY session "${sessionId}" not found`))
      }

      const snapshot = await probeFn({
        pid: session.process.pid,
        fgPgid: session.process.getFgPgid(),
        cwd: session.emulator.cwd,
        fallbackProcessName: session.initialCommand,
        fallbackArgv: session.initialArgv
      })
      return ok(snapshot)
    },

    listSessionIds(): readonly SessionId[] {
      return Array.from(sessions.keys())
    },

    onData(listener: (chunk: PtyDataChunk) => void): () => void {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },

    onExit(listener: (event: TerminalExitEvent) => void): () => void {
      exitListeners.add(listener)
      return () => {
        exitListeners.delete(listener)
      }
    },

    async dispose(disposeOpts?: { readonly preserveHosted?: boolean }): Promise<void> {
      if (disposed) {
        return
      }
      disposed = true
      const preserveHosted = disposeOpts?.preserveHosted === true
      const activeIds = Array.from(sessions.keys())
      await Promise.allSettled(
        activeIds.map(async (sessionId) => {
          const session = sessions.get(sessionId)
          if (!session) {
            return
          }
          if (preserveHosted && session.hostedProcess) {
            session.finalized = true
            session.unsubData()
            session.unsubExit()
            session.flowController.dispose()
            session.emulator.dispose()
            sessions.delete(session.sessionId)
            session.resolveExit()
            await session.hostedProcess.detach()
            return
          }
          session.process.kill('SIGTERM')
          const exited = await waitWithTimeout(session.exitPromise, killGraceTimeoutMs)
          if (!exited && !session.finalized) {
            session.process.kill('SIGKILL')
            await waitWithTimeout(session.exitPromise, 500)
          }
          if (!session.finalized) {
            finalizeSession(session, { exitCode: null, signal: 'SIGKILL' })
          }
        })
      )
      dataListeners.clear()
      exitListeners.clear()
    }
  }
}
