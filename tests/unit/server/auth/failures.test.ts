import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ensurePrivateDir, loadOrCreateToken, verifyBearerToken } from '../../../../server/auth/index.js'

// Keep real files and permissions. Inject only the failing syscall or race.
vi.mock('node:fs/promises', { spy: true })

let dir: string
let token: string
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'hb-token-'))
  token = join(dir, 'token')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  await fs.rm(dir, { recursive: true, force: true })
})

it('refuses invalid paths, non-string credentials and non-regular files', async () => {
  expect(verifyBearerToken('secret', null as unknown as string)).toBe(false)
  expect((await ensurePrivateDir(' ')).ok).toBe(false)
  expect((await loadOrCreateToken(' ')).ok).toBe(false)
  expect((await loadOrCreateToken('/tmp/token')).ok).toBe(false)
  await fs.mkdir(token)
  expect(await loadOrCreateToken(token)).toMatchObject({ error: { code: 'UNSAFE_PATH' } })
  const alias = join(dir, 'alias')
  await fs.symlink(token, alias)
  expect(await ensurePrivateDir(alias)).toMatchObject({ error: { code: 'UNSAFE_PATH' } })
})

it('rejects a replaced directory, shared canonical path and ineffective chmod', async () => {
  await fs.writeFile(token, 'existing')
  const file = await fs.stat(token)
  vi.mocked(fs.lstat).mockResolvedValueOnce(file)
  expect(await ensurePrivateDir(dir)).toMatchObject({ error: { message: expect.stringContaining('not a directory') } })
  vi.mocked(fs.realpath).mockResolvedValueOnce('/tmp')
  expect(await ensurePrivateDir(dir)).toMatchObject({ error: { code: 'UNSAFE_PATH' } })
  vi.mocked(fs.lstat).mockResolvedValueOnce(await fs.stat(dir)).mockResolvedValueOnce(file)
  expect(await ensurePrivateDir(dir)).toMatchObject({ error: { message: expect.stringContaining('required 0o700') } })
})

it.each(['mkdir', 'lstat', 'realpath', 'chmod'] as const)('reports directory %s failures', async operation => {
  vi.mocked(fs[operation]).mockRejectedValueOnce(Error('denied'))
  expect(await ensurePrivateDir(dir)).toMatchObject({ error: { message: expect.stringContaining('denied') } })
})

it('checks both directory and token ownership when uid is available', async () => {
  await fs.writeFile(token, 'existing')
  const uid = (await fs.stat(dir)).uid
  const getuid = vi.fn().mockReturnValue(uid + 1)
  vi.stubGlobal('process', Object.create(process, { getuid: { value: getuid } }))
  expect(await ensurePrivateDir(dir)).toMatchObject({ error: { message: expect.stringContaining('owned by') } })
  getuid.mockReturnValueOnce(uid)
  expect(await loadOrCreateToken(token)).toMatchObject({ error: { message: expect.stringContaining('Token file') } })
  vi.stubGlobal('process', Object.create(process, { getuid: { value: undefined } }))
  expect(await loadOrCreateToken(token)).toEqual({ ok: true, value: 'existing' })
})

it('propagates file metadata, permission, read and exclusive creation errors', async () => {
  const denied = Error('denied')
  const failure = { error: { message: expect.stringContaining('denied') } }
  vi.mocked(fs.open).mockRejectedValueOnce(denied)
  expect(await loadOrCreateToken(token)).toMatchObject(failure)
  await fs.writeFile(token, 'existing')
  const directory = await fs.stat(dir)
  vi.mocked(fs.lstat).mockResolvedValueOnce(directory).mockResolvedValueOnce(directory).mockRejectedValueOnce(denied)
  expect(await loadOrCreateToken(token)).toMatchObject(failure)
  vi.mocked(fs.chmod).mockResolvedValueOnce(undefined).mockRejectedValueOnce(denied)
  expect(await loadOrCreateToken(token)).toMatchObject(failure)
  vi.mocked(fs.readFile).mockRejectedValueOnce(denied)
  expect(await loadOrCreateToken(token)).toMatchObject(failure)
})

it('re-reads a concurrently populated token and surfaces retry errors', async () => {
  await fs.writeFile(token, 'winner')
  vi.mocked(fs.readFile).mockResolvedValueOnce('')
  expect(await loadOrCreateToken(token)).toEqual({ ok: true, value: 'winner' })
  vi.mocked(fs.readFile).mockResolvedValueOnce('').mockRejectedValueOnce(Error('lost'))
  expect(await loadOrCreateToken(token)).toMatchObject({ error: { message: expect.stringContaining('lost') } })
})

it.each(['linux', 'win32'])('creates and atomically replaces empty tokens under %s rules', async platform => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
  const first = await loadOrCreateToken(token)
  expect(first.ok).toBe(true)
  await fs.writeFile(token, ' ')
  const replaced = await loadOrCreateToken(token)
  const saved = (await fs.readFile(token, 'utf8')).trim()
  expect(saved).toMatch(/^[a-f0-9]{64}$/)
  expect(replaced).toEqual({ ok: true, value: saved })
  expect(replaced).not.toEqual(first)
  if (platform === 'win32') expect(fs.chmod).not.toHaveBeenCalled()
  else expect((await fs.stat(token)).mode & 0o777).toBe(0o600)
})

it('leaves no temporary token after failed replacement', async () => {
  await fs.writeFile(token, '')
  vi.mocked(fs.rename).mockRejectedValueOnce(Error('denied'))
  expect(await loadOrCreateToken(token)).toMatchObject({ error: { code: 'INTERNAL' } })
  expect(await fs.readdir(dir)).toEqual(['token'])
  expect(await fs.readFile(token, 'utf8')).toBe('')
})

it('retains the original error when creation fails before the temporary file exists', async () => {
  await fs.writeFile(token, '')
  vi.mocked(fs.writeFile).mockRejectedValueOnce(Error('disk full'))
  expect(await loadOrCreateToken(token)).toMatchObject({ error: { message: expect.stringContaining('disk full') } })
})
