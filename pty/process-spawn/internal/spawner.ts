import { spawnPipeFallbackProcess } from './pipe-fallback.js'
import { spawnPythonPtyProcess } from './python-pty-bridge.js'
import type { SpawnPtyOptions, SpawnedPtyProcess } from './types.js'

export async function spawnPtyProcess(options: SpawnPtyOptions): Promise<SpawnedPtyProcess> {
  if (options.preferFallbackPipe || process.platform === 'win32') {
    return spawnPipeFallbackProcess(options)
  }

  try {
    return await spawnPythonPtyProcess(options)
  } catch (error) {
    const pythonBin = options.pythonBinary ?? 'python3'
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(
      `[harbor/pty] Failed to start PTY via "${pythonBin}" (${reason}); falling back to pipe mode (no TTY resize or foreground PGID tracking). Install Python 3 for full PTY support.`
    )
    return spawnPipeFallbackProcess(options)
  }
}
