import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createReleaseManager } from '../../../../server/plugin-runtime/index.js'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const frontend = { js: 'var view = 1', css: '' }
function archive(fields: object) {
  const payload = JSON.stringify({ sdk: 1, protocol: 3, id: 'task', version: '1.0.0', ...fields })
  return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') })
}

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-release-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'publisher.pem'), publicKey.export({ type: 'spki', format: 'pem' }))
  const calls: (string | undefined)[] = []
  const start = () => createReleaseManager(dir, async (_, code) => {
    if (code === 'bad') throw Error('failed probe')
    return { activate() { calls.push(code) } }
  })
  const manager = start()
  const install = (fields: object) => manager.request({ action: 'install', archive: archive(fields) })
  const status = async (instance = manager) => {
    const list = await instance.request({ action: 'status' })
    if (!Array.isArray(list)) throw Error('expected status')
    return list.find(item => item.id === 'task')!
  }
  return { dir, calls, start, manager, status, install }
}

it('preserves the other side, rejects stale changes and restores a verified pair after restart', async () => {
  const f = fixture()
  await f.install({ frontend, backend: 'one' })
  const first = await f.status()
  await f.manager.request({ action: 'restart', id: 'task', side: 'backend' })
  expect((await f.status()).frontend).toEqual(first.frontend)
  await f.manager.request({ action: 'restart', id: 'task', side: 'frontend' })
  const restarted = await f.status()
  expect(restarted.frontend?.generation).not.toEqual(first.frontend?.generation)
  await f.install({ backend: 'two' })
  expect((await f.status()).frontend).toEqual(restarted.frontend)
  await f.install({ frontend, version: '1.1.0' })
  await f.install({ frontend, version: '1.1.0' })
  expect(f.calls).toEqual(['one', 'one', 'two'])
  await expect(f.manager.request({ action: 'rollback', id: 'task', revision: first.revision })).rejects.toThrow('stale')
  const restored = f.start()
  await restored.restore()
  expect((await f.status(restored)).frontend?.version).toBe('1.1.0')
  await restored.request({ action: 'rollback', id: 'task' })
  expect((await f.status(restored)).frontend?.version).toBe('1.0.0')
  expect(f.calls).toEqual(['one', 'one', 'two', 'two'])
})

it('rejects tampering and incompatible or broken updates and recovers a corrupt release', async () => {
  const f = fixture()
  await f.install({ backend: 'one' })
  const good = await f.status()
  await expect(f.manager.request({ action: 'install', archive: archive({ backend: 'one' }).replace('one','two') }))
    .rejects.toThrow('signature')
  for (const fields of [{ sdk: 2 }, { protocol: 2 }, { protocol: 1 }, { protocol: 1, frontend }, { id: 'bot', protocol: 2 }, { frontend: { js: '(', css: '' } }, { backend: 'bad' }]) {
    await expect(f.install({ backend: 'two', ...fields })).rejects.toThrow()
    expect(await f.status()).toEqual(good)
  }
  await f.install({ backend: 'two' })
  writeFileSync(join(f.dir, 'plugins-v1', (await f.status()).backend!.hash + '.harbor'), 'corrupt')
  const restored = f.start()
  await restored.restore()
  expect((await f.status(restored)).backend).toEqual(good.backend)
  expect(f.calls).toEqual(['one', 'two', 'one'])
})

it('never activates a signed v1 Task package on restore or rollback', async () => {
  const f = fixture()
  await f.install({ backend: 'current', frontend })
  const root = join(f.dir, 'plugins-v1')
  const file = join(root, 'task.json')
  const { current } = JSON.parse(readFileSync(file, 'utf8'))
  const legacy = archive({ protocol: 1, frontend, backend: 'legacy' })
  const digest = createHash('sha256').update(legacy).digest('hex')
  writeFileSync(join(root, digest + '.harbor'), legacy)
  const incompatible = { frontend: digest, backend: digest }
  writeFileSync(file, JSON.stringify({ current, previous: incompatible }))
  const restored = f.start()
  await restored.restore()
  const before = await f.status(restored)
  await expect(restored.request({ action: 'rollback', id: 'task' })).rejects.toThrow('Incompatible')
  expect(await f.status(restored)).toEqual(before)
  writeFileSync(file, JSON.stringify({ current: incompatible }))
  const fallback = f.start()
  await fallback.restore()
  expect((await f.status(fallback)).revision).toBe('builtin')
  expect(f.calls).toEqual(['current', 'current'])
})
