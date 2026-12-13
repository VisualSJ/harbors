import {
  createHarborError,
  err,
  ok,
  type ForegroundProcessSnapshot,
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
  readonly autoResumeTimeoutMs?: number
  readonly scrollback?: number
  readonly killGraceTimeoutMs?: number
  readonly spawnProcess?: (options: SpawnPtyOptions) => Promise<SpawnedPtyProcess>
  readonly probeForeground?: (input: ForegroundProbeInput) => Promise<ForegroundProcessSnapshot>
}

interface ActivePtySession {
  readonly sessionId: SessionId
  readonly process: SpawnedPtyProcess
  readonly emulator: VtEmulator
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
      try {
        proc = await spawnFn({
          command,
          args,
          cwd: createOpts.cwd,
          cols,
          rows,
          env: createOpts.env
        })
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
        emulator,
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
      rows?: number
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

    async dispose(): Promise<void> {
      if (disposed) {
        return
      }
      disposed = true
      const activeIds = Array.from(sessions.keys())
      await Promise.allSettled(
        activeIds.map(async (sessionId) => {
          const session = sessions.get(sessionId)
          if (!session) {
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
