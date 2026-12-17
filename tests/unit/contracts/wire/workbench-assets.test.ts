import { expect, it } from 'vitest'
import { workbenchAssetType, workbenchBuilds } from '../../../../contracts/wire/index.js'

it('resolves production assets for source and built entry points', () => {
  for (const module of ['cli/dist/cmd-daemon/internal/workbench.js', 'server/bootstrap/internal/lan.ts']) {
    expect(workbenchBuilds('file:///repo/' + module).map(url => url.href)).toContain('file:///repo/frontend/dist/')
  }
  expect(workbenchAssetType('task-chunk_1.js')).toMatch(/^text\/javascript/)
  expect(workbenchAssetType('theme.css')).toMatch(/^text\/css/)
  expect(workbenchAssetType('font.woff2')).toBe('font/woff2')
  for (const name of ['../other.js', 'sub/a.css', 'a.js.map', 'file.js?raw', 'file.html', 'x.svg']) {
    expect(workbenchAssetType(name)).toBeUndefined()
  }
})
