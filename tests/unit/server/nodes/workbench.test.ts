import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect, onTestFinished } from 'vitest'
import { WORKBENCH_CHUNK } from '@harbor/contracts'
import { loadWorkbench } from '../../../../server/nodes/internal/workbench.js'

it('pins packaged files and limits reads to aligned, digest-bound chunks', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-assets-')))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'workbench')
  mkdirSync(dir)
  const nodeId = 'a'.repeat(64)
  const files = ['app.js', 'app.css'].map((name) => {
    const data = Buffer.alloc(WORKBENCH_CHUNK + 1, 42)
    writeFileSync(join(dir, name), data)
    return { name, size: data.length, digest: createHash('sha256').update(data).digest('hex') }
  })
  const manifest = { version: '1', files }
  const save = () => writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  save()
  const read = loadWorkbench(nodeId, root)
  expect(read({ manifest: true })).toEqual({ ...manifest, nodeId })
  const valid = { index: 0, digest: files[0]!.digest, offset: WORKBENCH_CHUNK }
  expect(read(valid)).toMatchObject({ data: 'Kg==' })
  for (const invalid of [
    { index: 2 },
    { offset: -1 },
    { offset: 1 },
    { offset: WORKBENCH_CHUNK * 2 },
    { digest: 'bad' },
    { path: '../secret' },
    { manifest: true }
  ])
    expect(() => read({ ...valid, ...invalid })).toThrow()
  files[0]!.name = '../secret'
  save()
  expect(() => loadWorkbench(nodeId, root)).toThrow()
  files[0]!.name = 'app.js'
  save()
  writeFileSync(join(dir, 'app.js'), Buffer.alloc(WORKBENCH_CHUNK + 1))
  expect(() => loadWorkbench(nodeId, root)).toThrow()
  if (process.platform !== 'win32') {
    unlinkSync(join(dir, 'app.js'))
    symlinkSync(join(dir, 'app.css'), join(dir, 'app.js'))
    expect(() => loadWorkbench(nodeId, root)).toThrow()
  }
})
