import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { listDirectories } from '../../../../core/workspace/index.js'

it('lists direct visible folders only and returns an error for invalid paths', async () => {
  const path = await mkdtemp(join(tmpdir(), 'hb-folders-'))
  try {
    await mkdir(join(path, '项目 A', 'child'), { recursive: true })
    await mkdir(join(path, '.hidden'))
    await symlink(path, join(path, 'link'))
    await writeFile(join(path, 'file'), 'private')
    const first = await listDirectories({ path })
    expect(first).toMatchObject({ ok: true, value: { path, directories: ['项目 A'], nextOffset: null } })
    expect(await listDirectories({ path: join(path, '项目 A') })).toMatchObject({ value: { parent: path } })
    for (const bad of ['relative', join(path, 'file'), join(path, 'missing')]) {
      expect((await listDirectories({ path: bad })).ok).toBe(false)
    }
    await Promise.all(Array.from({ length: 200 }, (_, i) => mkdir(join(path, String(i)))))
    expect(await listDirectories({ path })).toMatchObject({ value: { nextOffset: 200 } })
    expect(await listDirectories({ path, offset: 200 })).toMatchObject({
      value: { directories: ['项目 A'], nextOffset: null }
    })
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

it('resolves home shortcuts and stops at the filesystem root', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-home-'))
  vi.stubEnv('HOME', home)
  try {
    for (const path of [undefined, '~', '~/']) {
      expect(await listDirectories({ path })).toMatchObject({ value: { path: home, directories: [] } })
    }
    expect(await listDirectories({ path: '/' })).toMatchObject({ value: { parent: null } })
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})
