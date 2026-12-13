import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { probeExecutableOnPath } from '../../agent-adapters/plugin-loader/index.js'

function runVersionCheck(binaryPath: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const chunks: string[] = []
    child.stdout?.on('data', (d: Buffer) => chunks.push(d.toString('utf8')))
    child.stderr?.on('data', (d: Buffer) => chunks.push(d.toString('utf8')))
    child.once('error', reject)
    child.once('close', (code) => {
      resolve({ code, output: chunks.join('').trim() })
    })
  })
}

describe('real installed agent CLI handshakes', () => {
  it('completes live ACP v1 initialize handshake with installed agy CLI in <3s', async (ctx) => {
    const agyPath = await probeExecutableOnPath('agy')
    if (agyPath === null) {
      ctx.skip()
      return
    }

    const startedAt = Date.now()
    const child = spawn(agyPath, ['acp'], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child.stdin?.on('error', () => {})

    const closePromise = new Promise<number | null>((resolve) => {
      child.once('close', (code) => resolve(code))
    })

    try {
      const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
        let buffer = ''
        const stderrChunks: string[] = []

        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for agy acp initialize response (stderr: ${stderrChunks.join('').trim()})`
            )
          )
        }, 3000)

        const finish = (errVal: Error | null, msg?: Record<string, unknown>): void => {
          clearTimeout(timer)
          if (errVal !== null) {
            reject(errVal)
          } else if (msg !== undefined) {
            resolve(msg)
          }
        }

        child.once('error', (err) => finish(err))
        child.once('close', (code) => {
          finish(
            new Error(
              `agy acp exited before initialize response (code ${code}): ${stderrChunks.join('').trim()}`
            )
          )
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          stderrChunks.push(chunk.toString('utf8'))
        })
        child.stdout?.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8')
          let newlineIdx = buffer.indexOf('\n')
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).trim()
            buffer = buffer.slice(newlineIdx + 1)
            if (line.length > 0) {
              try {
                const parsed = JSON.parse(line) as Record<string, unknown>
                if (parsed.id === 1) {
                  finish(null, parsed)
                  return
                }
              } catch {
                // Ignore non-JSON log lines if any.
              }
            }
            newlineIdx = buffer.indexOf('\n')
          }
        })

        const request = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: 1,
            clientCapabilities: {}
          }
        })
        child.stdin?.write(`${request}\n`, 'utf8')
      })

      expect(response.error).toBeUndefined()
      const result = response.result as Record<string, unknown> | undefined
      expect(result).toBeDefined()
      expect(result?.protocolVersion).toBe(1)
      const agentInfo = result?.agentInfo as Record<string, unknown> | undefined
      expect(String(agentInfo?.name ?? '')).toContain('Antigravity')
    } finally {
      try {
        child.stdin?.end()
        child.kill('SIGTERM')
      } catch {
        // Ignore termination race.
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore kill race.
        }
      }, 1500)
      killTimer.unref()
      await closePromise
      clearTimeout(killTimer)
    }

    expect(Date.now() - startedAt).toBeLessThan(3000)
  })

  it('verifies installed codex CLI exits 0 on --version', async (ctx) => {
    const codexPath = await probeExecutableOnPath('codex')
    if (codexPath === null) {
      ctx.skip()
      return
    }
    const res = await runVersionCheck(codexPath)
    expect(res.code).toBe(0)
  })

  it('verifies installed claude CLI exits 0 on --version', async (ctx) => {
    const claudePath = await probeExecutableOnPath('claude')
    if (claudePath === null) {
      ctx.skip()
      return
    }
    const res = await runVersionCheck(claudePath)
    expect(res.code).toBe(0)
  })
})
