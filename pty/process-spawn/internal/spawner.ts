import { spawnPipeFallbackProcess } from './pipe-fallback.js'
import { spawnPythonPtyProcess } from './python-pty-bridge.js'
import type { SpawnPtyOptions, SpawnedPtyProcess } from './types.js'

export async function spawnPtyProcess(options: SpawnPtyOptions): Promise<SpawnedPtyProcess> {
  if (options.preferFallbackPipe || process.platform === 'win32') {
    return spawnPipeFallbackProcess(options)
  }

  try {
    return await spawnPythonPtyProcess(options)
  } catch {
    return spawnPipeFallbackProcess(options)
  }
}
