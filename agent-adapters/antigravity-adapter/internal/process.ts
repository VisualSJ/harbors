import { guardedCommand } from '../../review-guard/index.js'
import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { createHarborError, err, ok, type Result } from '@harbor/contracts'

export interface ManagedAntigravityProcess {
  readonly child: ChildProcess
  readonly exitPromise: Promise<void>
  waitForSpawn(): Promise<Result<void>>
  isExited(): boolean
  getExitCode(): number | null
  getExitSignal(): NodeJS.Signals | null
  onClose(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void
  terminate(): Promise<void>
}

export function buildEnhancedEnv(
  overrideEnv?: Readonly<Record<string, string>>
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = overrideEnv
    ? { ...process.env, ...overrideEnv }
    : { ...process.env }

  const existing = (merged.PATH ?? '')
    .split(path.delimiter)
    .filter((entry) => entry.trim().length > 0)
  const extraDirs = [
    path.join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  const seen = new Set(existing.map((entry) => path.resolve(entry)))
  for (const dir of extraDirs) {
    const resolved = path.resolve(dir)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      existing.push(dir)
    }
  }
  merged.PATH = existing.join(path.delimiter)
  return merged
}

export function writeFrame(child: ChildProcess, frame: string): Promise<Result<void>> {
  return new Promise((resolve) => {
    if (child.stdin === null || child.stdin.destroyed || !child.stdin.writable) {
      resolve(err(createHarborError('CONFLICT', 'Antigravity process stdin is not writable')))
      return
    }
    child.stdin.write(frame, 'utf8', (writeErr) => {
      if (writeErr) {
        resolve(
          err(
            createHarborError(
              'INTERNAL',
              `Failed writing to Antigravity stdin: ${writeErr.message}`
            )
          )
        )
        return
      }
      resolve(ok(undefined))
    })
  })
}

export async function terminateChild(
  child: ChildProcess,
  exitPromise: Promise<void>,
  isExited: () => boolean
): Promise<void> {
  if (isExited()) {
    return
  }
  try {
    child.stdin?.end()
    child.kill('SIGTERM')
  } catch {
    // Process may already be terminating.
  }
  const killTimer = setTimeout(() => {
    if (!isExited()) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore kill race.
      }
    }
  }, 2000)
  killTimer.unref()
  await exitPromise
  clearTimeout(killTimer)
}

export function formatExitSuffix(code: number | null, signal: NodeJS.Signals | null): string {
  if (code !== null) {
    return `code ${code}`
  }
  if (signal !== null) {
    return `signal ${signal}`
  }
  return 'unknown exit'
}

export function spawnAntigravityProcess(options: {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly missingCommandHint: string
  readonly launchErrorPrefix: string
}): Result<ManagedAntigravityProcess> {
  let child: ChildProcess
  try {
    child = spawn(...guardedCommand(options.command, options.args, options.env), {
      cwd: options.cwd,
      env: buildEnhancedEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe']
    })
  } catch (spawnErr) {
    const message = spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
    return err(
      createHarborError('UNAVAILABLE', `Failed to spawn Antigravity CLI: ${message}`)
    )
  }

  // Prevent unhandled EPIPE errors if the child exits immediately while writing.
  child.stdin?.on('error', () => {})

  let exited = false
  let exitCode: number | null = null
  let exitSignal: NodeJS.Signals | null = null
  let exitPromiseResolve: (() => void) | null = null
  const exitPromise = new Promise<void>((resolve) => {
    exitPromiseResolve = resolve
  })
  const closeListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []

  child.once('close', (code, signal) => {
    if (exited) {
      return
    }
    exited = true
    exitCode = code
    exitSignal = signal
    for (const listener of closeListeners) {
      listener(code, signal)
    }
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
      resolve(err(createHarborError('UNAVAILABLE', message)))
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })

  return ok({
    child,
    exitPromise,
    waitForSpawn: () => spawnPromise,
    isExited: () => exited,
    getExitCode: () => exitCode,
    getExitSignal: () => exitSignal,
    onClose(listener) {
      closeListeners.push(listener)
    },
    terminate: () => terminateChild(child, exitPromise, () => exited)
  })
}
