import { spawn } from 'node:child_process'
import { createHarborError, err } from '@harbor/contracts'
import { terminalEnvironment } from './environment.js'
import type { ProcessExitInfo, SpawnPtyOptions, SpawnedPtyProcess } from './types.js'

export async function spawnPipeFallbackProcess(
  options: SpawnPtyOptions,
  degradedReason?: string
): Promise<SpawnedPtyProcess> {
  const effectiveReason =
    degradedReason ??
    'Running in degraded pipe-fallback mode without controlling TTY or foreground PGID tracking'
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: terminalEnvironment(options.env),
    stdio: ['pipe', 'pipe', 'pipe']
  })

  await new Promise<void>((resolve, reject) => {
    const onSpawn = (): void => {
      child.off('error', onError)
      resolve()
    }
    const onError = (err: Error): void => {
      child.off('spawn', onSpawn)
      reject(err)
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })

  const pid = child.pid ?? 0
  let exited = false
  let exitInfo: ProcessExitInfo | null = null

  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const exitListeners = new Set<(info: ProcessExitInfo) => void>()
  const earlyChunks: Uint8Array[] = []

  const emitData = (chunk: Uint8Array): void => {
    if (dataListeners.size === 0) {
      earlyChunks.push(chunk)
      return
    }
    for (const listener of dataListeners) {
      try {
        listener(chunk)
      } catch {
        // Isolate subscriber failures
      }
    }
  }

  const emitExit = (info: ProcessExitInfo): void => {
    if (exited) {
      return
    }
    exited = true
    exitInfo = info
    for (const listener of exitListeners) {
      try {
        listener(info)
      } catch {
        // Isolate subscriber failures
      }
    }
  }

  const onStreamData = (buf: Buffer): void => {
    emitData(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  }

  child.stdout?.on('data', onStreamData)
  child.stderr?.on('data', onStreamData)
  child.stdin?.on('error', () => {})

  child.on('exit', (code, signal) => {
    emitExit({
      exitCode: code,
      signal: signal ?? null
    })
  })

  child.on('error', () => {
    emitExit({ exitCode: null, signal: null })
  })

  return {
    pid,
    isPty: false,
    degraded: true,
    degradedReason: effectiveReason,
    write(data: Uint8Array): void {
      if (exited || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return
      }
      try {
        child.stdin.write(data)
      } catch {
        // Ignore write to closed stdin
      }
    },
    fencedWrite(_expectedFgPgid: number, _data: Uint8Array) {
      return err(
        createHarborError(
          'FENCE_MISMATCH',
          'Refusing fencedWrite in degraded pipe-fallback mode: cannot verify foreground process group (PGID)'
        )
      )
    },
    resize(_cols: number, _rows: number): void {
      // Pipe fallback has no controlling TTY to resize
    },
    kill(signal = 'SIGTERM'): void {
      if (exited) {
        return
      }
      try {
        child.kill(signal as NodeJS.Signals)
      } catch {
        // Ignore if already exited
      }
    },
    getFgPgid(): number {
      return pid
    },
    onData(listener: (chunk: Uint8Array) => void): () => void {
      dataListeners.add(listener)
      if (earlyChunks.length > 0) {
        const pending = earlyChunks.splice(0, earlyChunks.length)
        for (const chunk of pending) {
          try {
            listener(chunk)
          } catch {
            // Isolate subscriber failures
          }
        }
      }
      return () => {
        dataListeners.delete(listener)
      }
    },
    onExit(listener: (info: ProcessExitInfo) => void): () => void {
      exitListeners.add(listener)
      if (exited && exitInfo) {
        const snapshot = exitInfo
        queueMicrotask(() => {
          if (exitListeners.has(listener)) {
            try {
              listener(snapshot)
            } catch {
              // Isolate subscriber failures
            }
          }
        })
      }
      return () => {
        exitListeners.delete(listener)
      }
    }
  }
}
