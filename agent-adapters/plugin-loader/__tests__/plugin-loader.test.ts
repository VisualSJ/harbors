import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentRegistry, loadAgentPluginsIntoRegistry } from '../../adapter-registry/index.js'
import { loadAgentPluginsFromDirectory, probeExecutableOnPath } from '../index.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('agent plugin-loader & dynamic registry integration', () => {
  it('loads valid .mjs plugins with source="plugin", isolates malformed plugins, and registers into registry', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'harbor-plugins-test-'))
    tempDirs.push(dir)

    const validPluginSource = `
export default {
  apiVersion: 1,
  manifest: {
    kind: 'custom-echo',
    displayName: 'Custom Echo Agent',
    description: 'Dynamic test plugin agent',
    defaultCommand: 'sh',
    supportsStructured: false,
    supportsPty: true,
    installHint: 'Built-in shell'
  },
  createAdapter() {
    return {
      kind: 'custom-echo',
      supportsStructured: false,
      manifest: {
        kind: 'custom-echo',
        displayName: 'Custom Echo Agent',
        description: 'Dynamic test plugin agent',
        defaultCommand: 'sh',
        supportsStructured: false,
        supportsPty: true,
        source: 'builtin'
      },
      async spawnStructured() {
        return {
          ok: false,
          error: { code: 'UNAVAILABLE', message: 'PTY-only test plugin' }
        }
      }
    }
  }
}
`

    const malformedPluginSource = `
export default {
  apiVersion: 99,
  manifest: { kind: '' }
}
`

    await writeFile(path.join(dir, 'custom-echo.mjs'), validPluginSource, 'utf8')
    await writeFile(path.join(dir, 'broken.mjs'), malformedPluginSource, 'utf8')
    await writeFile(path.join(dir, '.hidden.mjs'), 'throw new Error("should be ignored")', 'utf8')
    await writeFile(path.join(dir, 'ignored.test.mjs'), 'throw new Error("should be ignored")', 'utf8')

    const registry = createAgentRegistry()
    expect(registry.listKinds().slice(0, 2)).toEqual(['antigravity', 'codex'])

    const result = await loadAgentPluginsIntoRegistry(registry, dir)

    expect(result.loaded).toHaveLength(1)
    expect(result.loaded[0]?.kind).toBe('custom-echo')
    expect(result.loaded[0]?.manifest.source).toBe('plugin')
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]?.file).toContain('broken.mjs')

    const registered = registry.getAdapter('custom-echo')
    expect(registered).toBeDefined()
    expect(registered?.manifest.source).toBe('plugin')

    const catalog = await registry.catalog()
    const customEntry = catalog.find((entry) => entry.kind === 'custom-echo')
    expect(customEntry).toMatchObject({
      kind: 'custom-echo',
      displayName: 'Custom Echo Agent',
      source: 'plugin',
      installed: true
    })
    expect(customEntry?.resolvedBinaryPath).toBeTruthy()

    expect(registry.unregister('custom-echo')).toBe(true)
    expect(registry.getAdapter('custom-echo')).toBeUndefined()
  })

  it('returns empty result cleanly when plugin directory does not exist and probes executable paths', async () => {
    const missingRes = await loadAgentPluginsFromDirectory('/nonexistent/harbor-plugins-dir-xyz')
    expect(missingRes.loaded).toEqual([])
    expect(missingRes.errors).toEqual([])

    const nodePath = await probeExecutableOnPath(process.execPath)
    expect(nodePath).toBe(path.resolve(process.execPath))

    const missingBin = await probeExecutableOnPath('harbor-nonexistent-binary-xyz-9999')
    expect(missingBin).toBeNull()
  })
})
