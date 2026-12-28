import { it, expect } from 'vitest'
import {
  extractWorkbenchHtmlBuildId,
  workbenchAssetType,
  workbenchBuilds,
  WorkbenchManifest
} from '../../../../contracts/wire/index.js'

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

it('prefers the release identity to the asset fallback and restricts static asset names', () => {
  const script = '<script src="./assets/entry-v1.js"></script>'
  expect(extractWorkbenchHtmlBuildId('<meta name="harbor-build-id" content="v2@build">' + script)).toBe(
    'v2@build'
  )
  expect(extractWorkbenchHtmlBuildId(script)).toBe('entry-v1')
  expect(extractWorkbenchHtmlBuildId('<script src="https://other.invalid/ui.js">')).toBeUndefined()
  expect(workbenchAssetType('main.js')).toBe('text/javascript; charset=utf-8')
  expect(workbenchAssetType('theme-1.css')).toBe('text/css; charset=utf-8')
  expect(workbenchAssetType('text.woff2')).toBe('font/woff2')
  expect(workbenchAssetType('../secret.js')).toBeUndefined()
  expect(workbenchBuilds('file:///opt/harbors/server/dist/nodes/internal/workbench.js')[0]?.pathname).toBe(
    '/opt/harbors/frontend/dist/'
  )
  const file = { name: 'app.js', size: 8 * 1024 * 1024, digest: 'a'.repeat(64) }
  const css = { ...file, name: 'app.css' }
  const manifest = { nodeId: 'b'.repeat(64), version: '1.0.1-rc.3', files: [file, css] }
  expect(WorkbenchManifest.safeParse(manifest).success).toBe(true)
  for (const files of [
    [css, file],
    [file, css, css],
    [{ ...file, size: file.size + 1 }, css],
    [{ ...file, name: '../app.js' }, css]
  ]) {
    expect(WorkbenchManifest.safeParse({ ...manifest, files }).success).toBe(false)
  }
})
