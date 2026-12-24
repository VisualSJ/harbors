import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensurePrivateDir, loadOrCreateToken, verifyBearerToken, verifyPrivateDirTrust } from '../../../../server/auth/index.js'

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
    expect(verifyBearerToken(expected, undefined)).toBe(false)
    expect(verifyBearerToken('', expected)).toBe(false)
    expect(verifyBearerToken('', '')).toBe(false)
  })

  it('enforces read-only trust checks in verifyPrivateDirTrust', async () => {
    const base = await mkdtemp(join(tmpdir(), 'harbor-trust-'))
    tempDirs.push(base)
    const privDir = join(base, 'private')
    await mkdir(privDir, { mode: 0o700 })
    const filePath = join(base, 'file.txt')
    await writeFile(filePath, 'x', 'utf8')
    const linkPath = join(base, 'link')
    await symlink(privDir, linkPath)

    expect((await verifyPrivateDirTrust('')).ok).toBe(false)
    expect((await verifyPrivateDirTrust('/tmp')).ok).toBe(false)
    expect((await verifyPrivateDirTrust(join(base, 'missing'))).ok).toBe(false)
    expect((await verifyPrivateDirTrust(linkPath)).ok).toBe(false)
    expect((await verifyPrivateDirTrust(filePath)).ok).toBe(false)

    if (process.platform !== 'win32') {
      await chmod(privDir, 0o755)
      expect((await verifyPrivateDirTrust(privDir)).ok).toBe(false)
      await chmod(privDir, 0o700)

      const foreignUid = (process.getuid?.() ?? 0) + 1
      const savedGetuid = process.getuid
      Object.defineProperty(process, 'getuid', { value: () => foreignUid, configurable: true })
      try {
        expect((await verifyPrivateDirTrust(privDir)).ok).toBe(false)
      } finally {
        Object.defineProperty(process, 'getuid', { value: savedGetuid, configurable: true })
      }
    }

    expect((await verifyPrivateDirTrust(privDir)).ok).toBe(true)

    const origPlatform = process.platform
    const origGetuid = process.getuid
    try {
      Object.defineProperty(process, 'getuid', { value: undefined, configurable: true })
      expect((await verifyPrivateDirTrust(privDir)).ok).toBe(true)
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      expect((await verifyPrivateDirTrust(privDir)).ok).toBe(true)
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
      Object.defineProperty(process, 'getuid', { value: origGetuid, configurable: true })
    }
  })

  it('rejects verifyPrivateDirTrust when realpath fails or resolves to a shared root', async () => {
    const base = await mkdtemp(join(tmpdir(), 'harbor-trust-rp-'))
    tempDirs.push(base)
    const privDir = join(base, 'private')
    await mkdir(privDir, { mode: 0o700 })

    vi.resetModules()
    const realFs = await import('node:fs/promises')
    const realpathMock = vi
      .fn<typeof realFs.realpath>()
      .mockRejectedValueOnce(new Error('realpath EIO'))
      .mockResolvedValueOnce('/tmp')
    vi.doMock('node:fs/promises', () => ({
      ...realFs,
      realpath: realpathMock
    }))
    try {
      const mockedAuth = await import('../../../../server/auth/index.js')
      expect((await mockedAuth.verifyPrivateDirTrust(privDir)).ok).toBe(false)
      expect((await mockedAuth.verifyPrivateDirTrust(privDir)).ok).toBe(false)
    } finally {
      vi.doUnmock('node:fs/promises')
      vi.resetModules()
    }
  })
})
