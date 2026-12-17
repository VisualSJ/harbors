import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifySocketDirTrust } from '../../../../cli/daemon-launcher/index.js'

const createdDirs: string[] = []

async function makeTempDir(mode: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'harbor-trust-'))
  createdDirs.push(dir)
  await chmod(dir, mode)
  return dir
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('verifySocketDirTrust', () => {
  it('accepts a 0o700 user-owned directory', async () => {
    const dir = await makeTempDir(0o700)
    const res = await verifySocketDirTrust(dir)
    expect(res.ok).toBe(true)
  })

  it('rejects a 0o777 world-writable directory', async () => {
    const dir = await makeTempDir(0o777)
    const res = await verifySocketDirTrust(dir)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('UNSAFE_PATH')
    }
  })

  it('rejects shared /tmp directory', async () => {
    const res = await verifySocketDirTrust('/tmp')
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('UNSAFE_PATH')
    }
  })
})
