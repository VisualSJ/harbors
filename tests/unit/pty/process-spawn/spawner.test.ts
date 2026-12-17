import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnPtyProcess } from '../../../../pty/process-spawn/index.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('spawnPtyProcess', () => {
  it.skipIf(process.platform === 'win32')(
    'logs a clear warning and falls back to pipe mode when python3 bridge is unavailable',
    async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const proc = await spawnPtyProcess({
        command: '/bin/sh',
        args: ['-c', 'printf "fallback-ok\\n"'],
        cwd: tmpdir(),
        cols: 80,
        rows: 24,
        pythonBinary: 'harbors-nonexistent-python3-bin-xyz'
      })

      try {
        expect(proc.isPty).toBe(false)
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy.mock.calls[0]?.[0]).toContain('harbors-nonexistent-python3-bin-xyz')
        expect(warnSpy.mock.calls[0]?.[0]).toContain('falling back to pipe mode')
      } finally {
        proc.kill('SIGKILL')
      }
    }
  )
})
