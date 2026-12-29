import { spawn, type ChildProcess } from 'node:child_process'
import {
  createHarborError,
  err,
  ok,
  type HostedProcessExit,
  type HostedProcessMetadata,
  type IHostedProcess,
  type IProcessHostClient,
  type Result,
  type SessionId
} from '@harbor/contracts'

export interface PipeDataChunk {
  readonly data: Uint8Array
  readonly seq?: number
}

export interface ManagedPipeProcess {
  readonly pid: number
  readonly hostedProcess?: IHostedProcess
  readonly exitPromise: Promise<void>
  waitForSpawn(): Promise<Result<void>>
  isExited(): boolean
  isDetached(): boolean
  getExitCode(): number | null
  getExitSignal(): string | null
  write(frame: string): Promise<Result<void>>
  endStdin(): Promise<Result<void>>
  terminate(killProcessGroup?: boolean): Promise<void>
  detach(): Promise<void>
  updateMeta(patch: Partial<HostedProcessMetadata>, ackSeq?: number): void
  onStdout(listener: (chunk: PipeDataChunk) => void): () => void
  onStderr(listener: (chunk: PipeDataChunk) => void): () => void
  onClose(listener: (code: number | null, signal: string | null) => void): () => void
  onError(listener: (error: Error) => void): () => void
}

export interface SpawnPipeProcessOptions {
  readonly sessionId: SessionId
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv | Readonly<Record<string, string>>
  readonly processHost?: IProcessHostClient
  readonly meta?: Partial<HostedProcessMetadata>
  readonly detachedProcessGroup?: boolean
  readonly missingCommandHint: string
  readonly launchErrorPrefix: string
}

const textEncoder = new TextEncoder()

export function wrapHostedPipeProcess(hosted: IHostedProcess, host?: IProcessHostClient): ManagedPipeProcess {
  const { pid, startedAtMs } = hosted.info
  const sameProcess = () => hosted.info.pid === pid && hosted.info.startedAtMs === startedAtMs
  let exited = false
  let detached = false
  let exitCode: number | null = hosted.info.exit?.exitCode ?? null
  let exitSignal: string | null = hosted.info.exit?.signal ?? null
  let exitPromiseResolve!: () => void
  const exitPromise = new Promise<void>((resolve) => {
    exitPromiseResolve = resolve
  })

  const stdoutListeners = new Set<(chunk: PipeDataChunk) => void>()
  const stderrListeners = new Set<(chunk: PipeDataChunk) => void>()
  const closeListeners = new Set<(code: number | null, signal: string | null) => void>()
  const errorListeners = new Set<(error: Error) => void>()

  const pendingStdout: PipeDataChunk[] = []
  const pendingStderr: PipeDataChunk[] = []
  let drainingStdout = false
  let drainingStderr = false
  let earlyExit: HostedProcessExit | null = null

  let metaQueue: Promise<unknown> = Promise.resolve()

  const flushCloseIfReady = (): void => {
    if (!earlyExit || detached || exited) return
    if (closeListeners.size === 0 || pendingStdout.length > 0 || drainingStdout || pendingStderr.length > 0 || drainingStderr) {
      return
    }
    const exit = earlyExit
    earlyExit = null
    exited = true
    exitCode = exit.exitCode
    exitSignal = exit.signal
    for (const fn of closeListeners) fn(exit.exitCode, exit.signal)
    exitPromiseResolve()
  }

  const unsubData = hosted.onData((chunk) => {
    if (detached) return
    const payload: PipeDataChunk = { data: chunk.data, seq: chunk.seq }
    if (chunk.stream === 'stderr') {
      if (stderrListeners.size === 0 || drainingStderr) {
        pendingStderr.push(payload)
        return
      }
      for (const fn of stderrListeners) fn(payload)
    } else {
      if (stdoutListeners.size === 0 || drainingStdout) {
        pendingStdout.push(payload)
        return
      }
      for (const fn of stdoutListeners) fn(payload)
    }
  })

  const finalize = (exit: HostedProcessExit): void => {
    if (exited || detached) return
    if (
      closeListeners.size === 0 ||
      pendingStdout.length > 0 ||
      drainingStdout ||
      pendingStderr.length > 0 ||
      drainingStderr
    ) {
      earlyExit = exit
      return
    }
    exited = true
    exitCode = exit.exitCode
    exitSignal = exit.signal
    for (const fn of closeListeners) fn(exit.exitCode, exit.signal)
    exitPromiseResolve()
  }

  const unsubExit = hosted.onExit(finalize)

  return {
    pid: hosted.info.pid,
    hostedProcess: hosted,
    exitPromise,
    async waitForSpawn(): Promise<Result<void>> {
      return ok(undefined)
    },
    isExited: () => exited,
    isDetached: () => detached,
    getExitCode: () => exitCode,
    getExitSignal: () => exitSignal,
    async write(frame: string): Promise<Result<void>> {
      if (detached || exited) {
        return err(createHarborError('CONFLICT', 'Process stdin is not writable'))
      }
      return hosted.write(textEncoder.encode(frame))
    },
    async endStdin(): Promise<Result<void>> {
      if (detached || exited) return err(createHarborError('CONFLICT', 'Process stdin is not writable'))
      return hosted.endStdin()
    },
    async terminate(): Promise<void> {
      if (exited || detached) return
      if (!sameProcess()) throw Error('Hosted process replaced before termination')
      // A stalled control RPC must not prevent escalation or the exit deadline.
      void hosted.endStdin().catch(() => {})
      void hosted.kill('SIGTERM').catch(() => {})
      const killTimer = setTimeout(() => {
        if (!exited && !detached && sameProcess()) {
          void hosted.kill('SIGKILL').catch(() => {})
        }
      }, 2000)
      killTimer.unref()
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([exitPromise, new Promise<void>(resolve => { timeout = setTimeout(resolve, 4000) })])
        if (exited || detached) return
        // An exit frame can be lost during handover. Only accept proof for this exact process.
        const list = await host?.list()
        const info = list?.ok && list.value.find(p => p.sessionId === hosted.sessionId &&
          p.pid === pid && p.startedAtMs === startedAtMs)
        if (info && !info.running && info.exit && sameProcess() && !detached && !exited) {
          // The missing exit frame also left the client handle marked active.
          await hosted.detach()
          finalize(info.exit)
        }
        if (!exited && !detached) throw Error('Process exit unconfirmed. Check the session before retrying.')
      } finally {
        clearTimeout(timeout)
        clearTimeout(killTimer)
      }
    },
    async detach(): Promise<void> {
      if (detached) return
      detached = true
      unsubData()
      unsubExit()
      stdoutListeners.clear()
      stderrListeners.clear()
      closeListeners.clear()
      errorListeners.clear()
      await metaQueue.catch(() => {})
      await hosted.detach()
    },
    updateMeta(patch: Partial<HostedProcessMetadata>, ackSeq?: number): void {
      if (detached || exited) return
      metaQueue = metaQueue
        .then(() => hosted.updateMeta(patch, ackSeq))
        .catch(() => {})
    },
    onStdout(listener) {
      stdoutListeners.add(listener)
      if (pendingStdout.length > 0 && !drainingStdout) {
        drainingStdout = true
        queueMicrotask(() => {
          try {
            while (pendingStdout.length > 0 && stdoutListeners.size > 0) {
              for (const c of pendingStdout.splice(0)) {
                for (const fn of stdoutListeners) fn(c)
              }
            }
          } finally {
            drainingStdout = false
          }
          flushCloseIfReady()
        })
      }
      return () => stdoutListeners.delete(listener)
    },
    onStderr(listener) {
      stderrListeners.add(listener)
      if (pendingStderr.length > 0 && !drainingStderr) {
        drainingStderr = true
        queueMicrotask(() => {
          try {
            while (pendingStderr.length > 0 && stderrListeners.size > 0) {
              for (const c of pendingStderr.splice(0)) {
                for (const fn of stderrListeners) fn(c)
              }
            }
          } finally {
            drainingStderr = false
          }
          flushCloseIfReady()
        })
      }
      return () => stderrListeners.delete(listener)
    },
    onClose(listener) {
      closeListeners.add(listener)
      queueMicrotask(() => {
        flushCloseIfReady()
      })
      return () => closeListeners.delete(listener)
    },
    onError(listener) {
      errorListeners.add(listener)
      return () => errorListeners.delete(listener)
    }
  }
}

function normalizeStringEnv(
  env?: NodeJS.ProcessEnv | Readonly<Record<string, string>>
): Readonly<Record<string, string>> | undefined {
  if (!env) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v
  }
  return out
}

export async function spawnPipeProcess(
  options: SpawnPipeProcessOptions
): Promise<Result<ManagedPipeProcess>> {
  if (options.processHost) {
    const spawned = await options.processHost.spawn({
      sessionId: options.sessionId,
      kind: 'pipe',
      command: options.command,
      args: [...options.args],
      cwd: options.cwd,
      env: normalizeStringEnv(options.env),
      meta: options.meta
    })
    if (!spawned.ok) return spawned
    return ok(wrapHostedPipeProcess(spawned.value, options.processHost))
  }

  let child: ChildProcess
  try {
    child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv | undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: options.detachedProcessGroup
    })
  } catch (spawnErr) {
    const message = spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
    const full = options.launchErrorPrefix ? `${options.launchErrorPrefix}${message}` : message
    return err(createHarborError('UNAVAILABLE', full))
  }

  child.stdin?.on('error', () => {})

  let exited = false
  let detached = false
  let exitCode: number | null = null
  let exitSignal: string | null = null
  let exitPromiseResolve: (() => void) | null = null
  const exitPromise = new Promise<void>((resolve) => {
    exitPromiseResolve = resolve
  })

  const stdoutListeners = new Set<(chunk: PipeDataChunk) => void>()
  const stderrListeners = new Set<(chunk: PipeDataChunk) => void>()
  const closeListeners = new Set<(code: number | null, signal: string | null) => void>()
  const errorListeners = new Set<(error: Error) => void>()

  child.stdout?.on('data', (chunk: Buffer) => {
    const payload: PipeDataChunk = { data: chunk }
    for (const fn of stdoutListeners) fn(payload)
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    const payload: PipeDataChunk = { data: chunk }
    for (const fn of stderrListeners) fn(payload)
  })

  child.once('close', (code, signal) => {
    if (exited) return
    exited = true
    exitCode = code
    exitSignal = signal
    for (const fn of closeListeners) fn(code, signal)
    exitPromiseResolve?.()
  })

  const spawnPromise = new Promise<Result<void>>((resolve) => {
    const onSpawn = (): void => {
      child.off('error', onError)
      resolve(ok(undefined))
    }
    const onError = (spawnErr: NodeJS.ErrnoException): void => {
      child.off('spawn', onSpawn)
      const hint = spawnErr.code === 'ENOENT' ? options.missingCommandHint : spawnErr.message
      const message = options.launchErrorPrefix ? `${options.launchErrorPrefix}${hint}` : hint
      for (const fn of errorListeners) fn(spawnErr)
      resolve(err(createHarborError('UNAVAILABLE', message)))
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })

  return ok({
    pid: child.pid ?? 0,
    exitPromise,
    waitForSpawn: () => spawnPromise,
    isExited: () => exited,
    isDetached: () => detached,
    getExitCode: () => exitCode,
    getExitSignal: () => exitSignal,
    write(frame: string): Promise<Result<void>> {
      return new Promise((resolve) => {
        if (child.stdin === null || child.stdin.destroyed || !child.stdin.writable) {
          resolve(err(createHarborError('CONFLICT', 'Process stdin is not writable')))
          return
        }
        child.stdin.write(frame, 'utf8', (writeErr) => {
          if (writeErr) {
            resolve(
              err(
                createHarborError('INTERNAL', `Failed writing to stdin: ${writeErr.message}`)
              )
            )
            return
          }
          resolve(ok(undefined))
        })
      })
    },
    async endStdin(): Promise<Result<void>> {
      child.stdin?.end()
      return ok(undefined)
    },
    async terminate(killProcessGroup = false): Promise<void> {
      if (exited) return
      const sendSignal = (sig: NodeJS.Signals): void => {
        try {
          if (killProcessGroup && process.platform !== 'win32' && child.pid) {
            process.kill(-child.pid, sig)
          } else {
            child.kill(sig)
          }
        } catch {
          // Process may have exited already
        }
      }
      try {
        child.stdin?.end()
      } catch {
        // Ignore
      }
      sendSignal('SIGTERM')
      const killTimer = setTimeout(() => {
        if (!exited) sendSignal('SIGKILL')
      }, 2000)
      killTimer.unref()
      await exitPromise
      clearTimeout(killTimer)
    },
    async detach(): Promise<void> {
      detached = true
    },
    updateMeta(): void {
      // Local process has no sidecar metadata store
    },
    onStdout(listener) {
      stdoutListeners.add(listener)
      return () => stdoutListeners.delete(listener)
    },
    onStderr(listener) {
      stderrListeners.add(listener)
      return () => stderrListeners.delete(listener)
    },
    onClose(listener) {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
    onError(listener) {
      errorListeners.add(listener)
      return () => errorListeners.delete(listener)
    }
  })
}

export function formatExitSuffix(code: number | null, signal: string | null): string {
  if (code !== null) {
    return `code ${code}`
  }
  if (signal !== null) {
    return `signal ${signal}`
  }
  return 'unknown exit'
}

export interface BoundedOutputCollector {
  push(chunk: Uint8Array): void
  toString(): string
  toTrimmedString(): string
}

export function createBoundedOutputCollector(maxBytes: number): BoundedOutputCollector {
  let totalBytes = 0
  const chunks: Buffer[] = []
  return {
    push(chunk: Uint8Array): void {
      if (totalBytes >= maxBytes || chunk.byteLength === 0) return
      const remaining = maxBytes - totalBytes
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
      totalBytes += slice.byteLength
      chunks.push(Buffer.isBuffer(slice) ? slice : Buffer.from(slice))
    },
    toString(): string {
      return chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')
    },
    toTrimmedString(): string {
      return (chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')).trim()
    }
  }
}
