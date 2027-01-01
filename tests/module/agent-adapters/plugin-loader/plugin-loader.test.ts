import { createClaudeAdapter } from '../../../../agent-adapters/claude-adapter/index.js'
import { createCodexAdapter } from '../../../../agent-adapters/codex-adapter/index.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentRegistry, loadAgentPluginsIntoRegistry, readModelOptions } from '../../../../agent-adapters/adapter-registry/index.js'
import {
  loadAgentPluginsFromDirectory,
  probeExecutableOnPath
} from '../../../../agent-adapters/plugin-loader/index.js'
import { nativeEsmImport } from '../../../helpers/native-esm-import.js'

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
    expect(registry.listKinds()).toEqual([])

    const result = await loadAgentPluginsIntoRegistry(registry, dir, {
      importModule: nativeEsmImport
    })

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

it('loads model capabilities from external adapters and isolates broken catalogs', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hb-models-'))
  tempDirs.push(dir)
  await writeFile(path.join(dir, 'example.mjs'), `
    export default {
      apiVersion: 1,
      manifest: {
        kind: 'example', displayName: 'Example', description: 'Example adapter',
        defaultCommand: 'sh', supportsStructured: true, supportsPty: false, modelInput: 'catalog'
      },
      createAdapter() {
        return {
          nativeLaunchModes: [
            { value: 'native-special', name: 'Special', description: 'Native mode' },
            { value: 'bad mode', name: 'Bad' },
            { value: 'disabled', name: 'Disabled', disabled: true }
          ],
          async listModels() {
            return [{ name: 'model.v2', levels: ['low', 'bad value'], other: 'ignored' },
              { name: '-invalid', levels: [] }]
          },
          async spawnStructured() { throw Error('unused') }
        }
      }
    }
  `)
  const registry = createAgentRegistry({ extraAdapters: [createCodexAdapter(), createClaudeAdapter()] })
  const codex = registry.getAdapter('codex')!
  registry.register({ ...codex, listModels: async () => { throw Error('offline') } })
  expect(
    (
      await loadAgentPluginsIntoRegistry(registry, dir, {
        importModule: nativeEsmImport
      })
    ).errors
  ).toEqual([])
  const options = await readModelOptions(registry)
  expect(options.find(o => o.kind === 'example')).toEqual({
    kind: 'example', input: 'catalog', models: [{ name: 'model.v2', levels: ['low'] }]
  })
  expect(options.find(o => o.kind === 'codex')?.models).toEqual([])
  expect(options.find(o => o.kind === 'claude')?.input).toBe('text')
  expect(options.some(o => o.kind === 'generic')).toBe(false)
  expect((await registry.catalog()).find(entry => entry.kind === 'example')?.nativeLaunchModes)
    .toEqual([{ value: 'native-special', name: 'Special', description: 'Native mode' }])
})

it('unregisters a replacement without reviving a previously injected adapter', async () => {
  const adapter = createCodexAdapter()
  const registry = createAgentRegistry({ extraAdapters: [adapter] })
  registry.register({ ...adapter, manifest: { ...adapter.manifest, source: 'plugin' } })
  expect((await registry.catalog())[0]?.source).toBe('plugin')
  expect(registry.unregister(adapter.kind)).toBe(true)
  expect(registry.getAdapter(adapter.kind)).toBeUndefined()
  expect(registry.listKinds()).toEqual([])
})

it('bounds slow model catalogs and skips unrelated adapters on save', async () => {
  const registry = createAgentRegistry({ extraAdapters: [createCodexAdapter(), createClaudeAdapter()] })
  const listModels = vi.fn(() => new Promise<[]>(() => {}))
  registry.register({ ...registry.getAdapter('codex')!, listModels })
  expect(await readModelOptions(registry, 'claude')).toEqual([
    { kind: 'claude', input: 'text', models: [], speedLevels: ['standard', 'fast'], effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }
  ])
  expect(listModels).not.toHaveBeenCalled()
  vi.useFakeTimers()
  try {
    const pending = readModelOptions(registry)
    await vi.advanceTimersByTimeAsync(2000)
    expect((await pending).find(option => option.kind === 'codex')?.models).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})
