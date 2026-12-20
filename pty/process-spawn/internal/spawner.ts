import { spawnPipeFallbackProcess } from './pipe-fallback.js'
import { spawnPythonPtyProcess } from './python-pty-bridge.js'
import type { SpawnPtyOptions, SpawnedPtyProcess } from './types.js'

export async function spawnPtyProcess(options: SpawnPtyOptions): Promise<SpawnedPtyProcess> {
  if (options.preferFallbackPipe || process.platform === 'win32') {
    const reason = options.preferFallbackPipe
      ? 'preferFallbackPipe option enabled'
      : 'Windows platform uses pipe-fallback mode'
    console.warn(
      `[harbor/pty] Starting process in degraded pipe-fallback mode (${reason}): no TTY resize, no foreground PGID tracking, fencedWrite is fail-closed.`
    )
    return spawnPipeFallbackProcess(options, reason)
  }

  try {
    return await spawnPythonPtyProcess(options)
  } catch (error) {
    const pythonBin = options.pythonBinary ?? 'python3'
    const rawReason = error instanceof Error ? error.message : String(error)
    const reason = `Failed to start PTY via "${pythonBin}": ${rawReason}`
    console.warn(
      `[harbor/pty] ${reason}; falling back to pipe mode (degraded: no TTY resize or foreground PGID tracking; fencedWrite is fail-closed). Install Python 3 for full PTY support.`
    )
    return spawnPipeFallbackProcess(options, reason)
  }
}
