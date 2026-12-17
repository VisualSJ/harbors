import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ensurePrivateDir, loadOrCreateToken, verifyBearerToken } from '../../../../server/auth/index.js'

describe('server/auth', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('creates a 0o600 32-byte hex token file inside a 0o700 directory and reloads it', async () => {
    const base = await mkdtemp(join(tmpdir(), 'harbor-auth-'))
    tempDirs.push(base)

    const runDir = join(base, 'run')
    const tokenPath = join(runDir, 'daemon.token')

    const first = await loadOrCreateToken(tokenPath)
    expect(first.ok).toBe(true)
    if (!first.ok) return

    expect(first.value).toMatch(/^[0-9a-f]{64}$/)

    if (process.platform !== 'win32') {
      const dirStats = await stat(runDir)
      expect(dirStats.mode & 0o777).toBe(0o700)

      const fileStats = await stat(tokenPath)
      expect(fileStats.mode & 0o777).toBe(0o600)
    }

    const second = await loadOrCreateToken(tokenPath)
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(second.value).toBe(first.value)
    }
  })

  it('refuses forbidden shared root directories in ensurePrivateDir', async () => {
    const res = await ensurePrivateDir('/tmp')
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('UNSAFE_PATH')
    }
  })

  it('verifies bearer tokens in constant time and rejects mismatches and wrong lengths', () => {
    const expected = 'a'.repeat(64)
    expect(verifyBearerToken(expected, expected)).toBe(true)
    expect(verifyBearerToken(expected, `${'a'.repeat(63)}b`)).toBe(false)
    expect(verifyBearerToken(expected, 'a'.repeat(63))).toBe(false)
    expect(verifyBearerToken(expected, 'a'.repeat(65))).toBe(false)
    expect(verifyBearerToken(expected, '')).toBe(false)
    expect(verifyBearerToken('', expected)).toBe(false)
    expect(verifyBearerToken('', '')).toBe(false)
  })
})
