import { existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAgentPluginManager,
  createAgentRegistry,
  decodeHarborAgentPackage,
  encodeHarborAgentPackage,
  readModelOptions
} from '../../../../agent-adapters/index.js'
import {
  MAX_HARBOR_AGENT_PACKAGE_BASE64_CHARS,
  MAX_HARBOR_AGENT_PACKAGE_BYTES
} from '@harbor/contracts'
import { runAgentCommand } from '../../../../cli/cmd-agent/index.js'
import { BUILTIN_ADAPTER_DIRS, packOnlineAgents } from '../../../../scripts/pack-online-agents.mjs'
import { selectPublished, mergePublished } from '../../../../scripts/sync-plugin-registry.mjs'
import { nativeEsmImport } from '../../../helpers/native-esm-import.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  delete process.env.HARBOR_AGENT_PLUGIN_REGISTRY_URL
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('ADR-0023: .harbor-agent packaging, zero-cache <sha256>.mjs hot update, dataDir persistence & dynamic ACP delegation', () => {
  it('merges concurrent stable releases without replaying stale entries and retries idempotently', async () => {
    const seed = JSON.parse(await readFile('scripts/plugin-registry-seed.json', 'utf8'))
    const publish = (id: string) => {
      const snapshot = structuredClone(seed)
      const tag = `plugin-${id}-v0.1.2`
      const entry = snapshot.plugins.find((p: { id: string }) => p.id === id)
      entry.version = '0.1.2'
      entry.downloadUrl = `https://github.com/itharbors/harbors/releases/download/${tag}/${id}-0.1.2.harbor-agent`
      return selectPublished(snapshot, tag, 'itharbors/harbors')
    }
    const a = publish('codex')
    const b = publish('claude')
    const latest = mergePublished(mergePublished(seed, a), b)!
    expect(latest.plugins.filter(p => p.version === '0.1.2').map(p => p.id).sort()).toEqual(['claude', 'codex'])
    expect(mergePublished(latest, a)).toBeNull()
    expect(() => mergePublished(latest, seed.plugins)).toThrow(/downgrade/)
    expect(() => mergePublished(latest, [{ ...a[0]!, sha256: '0'.repeat(64) }])).toThrow(/Different content/)
    expect(() => selectPublished(seed, 'plugin-codex-v0.1.1-rc.1', 'itharbors/harbors')).toThrow(/stable/)
    expect(() => selectPublished(seed, 'plugin-codex-v0.1.1', 'other/repo')).toThrow(/URL/)
  })

  it('checks tagged releases against independent manifests and the stable index', async () => {
    const root = await makeTempDir('harbor-release-')
    for (const [id, dir] of Object.entries(BUILTIN_ADAPTER_DIRS)) {
      const version = ['generic', 'acp'].includes(id) ? '0.1.0' : '0.1.1'
      await mkdir(path.join(root, dir), { recursive: true })
      await writeFile(path.join(root, dir, 'adapter.json'), JSON.stringify({
        id, version, displayName: id, description: id, adapterApiVersion: '1.0', driver: 'pty', defaultCommand: 'sh'
      }))
    }
    const initialAll = await packOnlineAgents({ rootDir: root, outDir: path.join(root, 'newer'), version: '0.2.0' })
    const release = { rootDir: root, outDir: path.join(root, 'release'), existingIndexPath: initialAll.indexPath }
    const codex = { ...release, plugin: 'codex', releaseTag: 'plugin-codex-v0.1.1' }
    const batch = { ...release, plugin: 'all', releaseTag: 'plugin-v0.3.0' }
    await expect(packOnlineAgents({ ...codex, releaseTag: 'plugin-codex-v0.2.0' })).rejects.toThrow(/does not match adapter.json/)
    await expect(packOnlineAgents({ ...codex, existingIndexPath: undefined })).rejects.toThrow(/require the current/)
    await expect(packOnlineAgents(codex)).rejects.toThrow(/Refusing to downgrade codex/)
    await expect(packOnlineAgents(batch)).rejects.toThrow(/Refusing to downgrade/)
    const baseline = await packOnlineAgents({ rootDir: root, plugin: 'all', version: '0.1.0', outDir: path.join(root, 'baseline') })
    const single = await packOnlineAgents({ ...codex, existingIndexPath: baseline.indexPath })
    expect(single.index.plugins.find(p => p.id === 'codex')?.version).toBe('0.1.1')
    const conflicting = path.join(root, 'conflicting.json')
    await writeFile(conflicting, JSON.stringify(single.index).replace(single.packages[0]!.sha256, '0'.repeat(64)))
    await expect(packOnlineAgents({ ...codex, existingIndexPath: conflicting })).rejects.toThrow(/Different content/)
    const mixed = await packOnlineAgents({ ...batch, existingIndexPath: single.indexPath })
    expect(Object.fromEntries(mixed.packages.map(p => [p.id, p.version]))).toEqual({
      antigravity: '0.1.1', codex: '0.1.1', claude: '0.1.1', acp: '0.1.0', generic: '0.1.0'
    })
  })

  it('reports independent streamed bytes across snapshots and prevents duplicate work', async () => {
    const root = await makeTempDir('hb-progress-')
    const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>()
    const plugins = ['one', 'two'].map(id => ({
      id, displayName: id, version: '1.0.0', adapterApiVersion: '1.0', description: id,
      downloadUrl: 'https://example.org/' + id, size: 100, sha256: '0'.repeat(64)
    }))
    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry, agentsDir: path.join(root, 'agents'),
      fetchImpl: async url => {
        const entry = plugins.find(p => p.downloadUrl === String(url))
        if (!entry) return Response.json({ format: 'harbor-agents-index-v1', plugins })
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            streams.set(entry.id, controller)
            controller.enqueue(new Uint8Array(entry.id === 'one' ? 25 : 70))
          }
        }))
      }
    })
    await manager.checkUpdates(true)
    const installs = plugins.map(p => manager.installOnline(p.id, true))
    const duplicate = await manager.installOnline('one', true)
    expect(!duplicate.ok && duplicate.error.code).toBe('CONFLICT')
    const catalog = vi.spyOn(registry, 'catalog')
    await vi.waitFor(async () => {
      const snapshot = await manager.snapshot(true, true)
      expect(snapshot.transfers?.filter(t => t.id)).toMatchObject([
        { id: 'one', phase: 'downloading', received: 25, total: 100 },
        { id: 'two', phase: 'downloading', received: 70, total: 100 }
      ])
    })
    expect(catalog).not.toHaveBeenCalled()
    catalog.mockRestore()
    expect((await manager.snapshot(false)).transfers).toBeUndefined()
    streams.forEach(controller => controller.close())
    expect((await Promise.all(installs)).every(result => !result.ok)).toBe(true)
    expect((await manager.snapshot(true)).transfers?.filter(t => t.phase === 'failed')).toHaveLength(2)
  })

  it('preserves both failures and never changes the index host', async () => {
    const root = await makeTempDir('hb-retry-')
    const urls: string[] = []
    const manager = createAgentPluginManager({
      registry: createAgentRegistry(), agentsDir: path.join(root, 'agents'),
      fetchImpl: async url => {
        urls.push(String(url))
        if (urls.length === 1) throw new Error('fetch failed', { cause: new Error('ECONNRESET') })
        return new Response(null, { status: 502 })
      }
    })
    const result = await manager.checkUpdates(true)
    expect(urls).toEqual(Array(2).fill('https://raw.githubusercontent.com/itharbors/harbors/plugin-registry/agents-index.json'))
    expect(!result.ok && result.error.message).toMatch(/ECONNRESET.*HTTP 502/)
  })

  it('retries the same source on 503, pins the checked version and rejects corrupt unsigned packages before activation', async () => {
    const root = await makeTempDir('hb-online-')
    const metadata = {
      id: 'test-online', version: '1.0.0', adapterApiVersion: '1.0',
      displayName: 'Online', description: 'Test online install', driver: 'pty' as const
    }
    const packed = encodeHarborAgentPackage({ manifest: { ...metadata, defaultCommand: 'sh' } })
    if (!packed.ok) throw new Error(packed.error.message)
    const { bytes, fileSha256: sha256 } = packed.value
    const entry = { ...metadata, sha256, size: bytes.length, downloadUrl: 'https://example.org/test.harbor-agent' }
    const registry = createAgentRegistry()
    let corrupt = true
    let calls = 0
    const manager = createAgentPluginManager({
      registry, agentsDir: path.join(root, 'agents'),
      fetchImpl: async url => {
        if (++calls === 1) return new Response(null, { status: 503 })
        if (String(url) === entry.downloadUrl)
          return new Response(new Uint8Array(corrupt ? Buffer.alloc(bytes.length) : bytes))
        return Response.json({ format: 'harbor-agents-index-v1', plugins: [entry] })
      }
    })
    expect(calls).toBe(0)
    const checked = await manager.checkUpdates(true)
    expect(checked.ok && checked.value.updates?.[0]?.sha256).toBe(sha256)
    expect(checked.ok && checked.value.checkedAt).toEqual(expect.any(String))
    expect((await manager.snapshot(true)).checkedAt).toBe(checked.ok && checked.value.checkedAt)
    expect(calls).toBe(2)
    const changed = await manager.installOnline(entry.id, true, undefined, { ...entry, version: '0.9.0' })
    expect(!changed.ok && changed.error.code).toBe('CONFLICT')
    const bad = await manager.installOnline(entry.id, true, undefined, entry)
    expect(!bad.ok && bad.error.message).toContain('SHA-256')
    expect(registry.getAdapter(entry.id)).toBeFalsy()
    corrupt = false
    const installed = await manager.installOnline(entry.id, true, undefined, entry)
    expect(installed.ok && installed.value.installedPluginId).toBe(entry.id)
  })

  it('packs all 5 official plugins, installs Codex and leaves no adapter after uninstall', async () => {
    const root = await makeTempDir('hb-pack-builtins-')
    const outDir = path.join(root, 'dist-plugins')
    const agentsDir = path.join(root, 'config', 'agents')
    const dataRootDir = path.join(root, 'data', 'plugins')


    const packed = await packOnlineAgents({
      rootDir: process.cwd(),
      outDir,
      plugin: 'all',
      version: '0.9.0',
    })

    expect(packed.packages.map((p) => p.id)).toEqual([
      'antigravity',
      'codex',
      'claude',
      'acp',
      'generic'
    ])
    expect(packed.index.plugins).toHaveLength(5)
    for (const pkg of packed.packages) {
      expect(existsSync(pkg.outPath)).toBe(true)
      expect(pkg.size).toBeGreaterThan(100)
      expect(pkg.size).toBeLessThan(2 * 1024 * 1024)
    }
    expect(MAX_HARBOR_AGENT_PACKAGE_BYTES).toBe(2 * 1024 * 1024)
    expect(MAX_HARBOR_AGENT_PACKAGE_BASE64_CHARS).toBeLessThan(4 * 1024 * 1024)

    const registry = createAgentRegistry()
    expect(registry.listKinds()).toEqual([])
    const manager = createAgentPluginManager({
      registry,
      agentsDir,
      pluginDataRootDir: dataRootDir,
      importModule: nativeEsmImport
    })

    const codexPkgInfo = packed.packages.find((p) => p.id === 'codex')!
    const codexBytes = await readFile(codexPkgInfo.outPath)
    const installed = await manager.installPackage(codexBytes.toString('base64'), true)
    expect(installed.ok).toBe(true)
    if (!installed.ok) return

    const codexCatalog = installed.value.catalog.find((c) => c.kind === 'codex')!
    expect(codexCatalog).toMatchObject({
      kind: 'codex',
      source: 'plugin',
      version: '0.9.0',
      pluginSource: 'managed'
    })

    // Verify staged content-hashed <bundleSha256>.mjs on disk
    const stagedFiles = await readdir(path.join(agentsDir, 'codex'))
    const mjsFiles = stagedFiles.filter((f) => f.endsWith('.mjs'))
    expect(mjsFiles).toHaveLength(1)
    expect(mjsFiles[0]).toMatch(/^[a-f0-9]{64}\.mjs$/)

    // Uninstall removes the only copy of this plugin
    const restored = await manager.uninstall('codex', true)
    expect(restored.ok).toBe(true)
    if (!restored.ok) return
    expect(existsSync(path.join(agentsDir, 'codex'))).toBe(false)
    expect(restored.value.catalog.find(c => c.kind === 'codex')).toBeUndefined()
  })

  it('persists ctx.dataDir across rapid zero-cache hot updates and normal uninstall, and deletes it only with purgeData=true', async () => {
    const root = await makeTempDir('hb-datadir-')
    const agentsDir = path.join(root, 'config', 'agents')
    const dataRootDir = path.join(root, 'data', 'plugins')

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir,
      pluginDataRootDir: dataRootDir,
      importModule: nativeEsmImport
    })

    const buildPluginPackage = (version: string, modelTag: string) =>
      encodeHarborAgentPackage({
        manifest: {
          id: 'stateful-agent',
          displayName: 'Stateful Agent',
          version,
          adapterApiVersion: '1.0',
          description: 'Tests dataDir persistence & contract forwarding',
          driver: 'custom',
          defaultCommand: 'sh',
          modelInput: 'catalog',
          attachmentCapabilities: { images: true, files: false }
        },
        bundle: `
          import { existsSync, readFileSync, writeFileSync } from 'node:fs'
          import { join } from 'node:path'
          export function createAdapter(ctx) {
            const stateFile = join(ctx.dataDir, 'counter.txt')
            const prev = existsSync(stateFile) ? Number(readFileSync(stateFile, 'utf8')) : 0
            const next = prev + 1
            writeFileSync(stateFile, String(next), 'utf8')
            return {
              modelsOnDemand: true,
              safetyCapabilities: { enforce: true, supportedModes: ['plan', 'default', 'auto'] },
              async listModels(discover) {
                return [{ name: ${JSON.stringify(modelTag)} + (discover ? '.discovered' : '.cached') + '.boot' + next, levels: ['low', 'high'] }]
              },
              async spawnStructured() {
                return { ok: false, error: { code: 'UNAVAILABLE', message: 'stub' } }
              }
            }
          }
        `
      })

    // Install v1.0.0
    const pkgV1 = buildPluginPackage('1.0.0', 'm-v1')
    expect(pkgV1.ok).toBe(true)
    if (!pkgV1.ok) return
    const res1 = await manager.installPackage(pkgV1.value.bytes.toString('base64'), true)
    expect(res1.ok).toBe(true)

    const pluginDataDir = path.join(dataRootDir, 'stateful-agent')
    expect(existsSync(pluginDataDir)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(pluginDataDir).mode & 0o777).toBe(0o700)
    }
    expect(await readFile(path.join(pluginDataDir, 'counter.txt'), 'utf8')).toBe('1')

    // Verify forwarded safetyCapabilities, attachmentCapabilities, modelsOnDemand & listModels(discover)
    const adapterV1 = registry.getAdapter('stateful-agent')!
    expect(adapterV1.modelsOnDemand).toBe(true)
    expect(adapterV1.manifest.attachmentCapabilities).toEqual({ images: true, files: false })
    expect(adapterV1.safetyCapabilities).toEqual({
      enforce: true,
      supportedModes: ['plan', 'default', 'auto']
    })
    const discoveredV1 = await readModelOptions(registry, 'stateful-agent')
    expect(discoveredV1[0]).toEqual({
      kind: 'stateful-agent',
      input: 'catalog',
      onDemand: true,
      models: [{ name: 'm-v1.discovered.boot1', levels: ['low', 'high'] }]
    })

    const v1Files = (await readdir(path.join(agentsDir, 'stateful-agent'))).filter((f) =>
      f.endsWith('.mjs')
    )
    expect(v1Files).toHaveLength(1)

    // Immediately hot-update to v1.1.0 within the same tick -> new <bundleSha256>.mjs, old .mjs removed, dataDir preserved!
    const pkgV2 = buildPluginPackage('1.1.0', 'm-v2')
    expect(pkgV2.ok).toBe(true)
    if (!pkgV2.ok) return
    const res2 = await manager.installPackage(pkgV2.value.bytes.toString('base64'), true)
    expect(res2.ok).toBe(true)

    const v2Files = (await readdir(path.join(agentsDir, 'stateful-agent'))).filter((f) =>
      f.endsWith('.mjs')
    )
    expect(v2Files).toHaveLength(1)
    expect(v2Files[0]).not.toBe(v1Files[0])
    expect(await readFile(path.join(pluginDataDir, 'counter.txt'), 'utf8')).toBe('2')

    const discoveredV2 = await readModelOptions(registry, 'stateful-agent')
    expect(discoveredV2[0]?.models[0]?.name).toBe('m-v2.discovered.boot2')

    // Normal uninstall preserves dataDir!
    const normalUninstall = await manager.uninstall('stateful-agent', true)
    expect(normalUninstall.ok).toBe(true)
    expect(existsSync(path.join(agentsDir, 'stateful-agent'))).toBe(false)
    expect(existsSync(path.join(pluginDataDir, 'counter.txt'))).toBe(true)

    // Reinstall -> counter continues from 2 -> 3!
    const res3 = await manager.installPackage(pkgV2.value.bytes.toString('base64'), true)
    expect(res3.ok).toBe(true)
    expect(await readFile(path.join(pluginDataDir, 'counter.txt'), 'utf8')).toBe('3')

    const sameVersion = await manager.installPackage(pkgV2.value.bytes.toString('base64'), true)
    expect(sameVersion).toMatchObject({ ok: true, value: { installedPluginId: 'stateful-agent' } })

    // Uninstall with purgeData=true deletes dataDir!
    const purged = await manager.uninstall('stateful-agent', true, { purgeData: true })
    expect(purged.ok).toBe(true)
    expect(existsSync(pluginDataDir)).toBe(false)
  })

  it('dynamically delegates zero-code driver="acp" plugins to the active acp engine across hot updates', async () => {
    const root = await makeTempDir('hb-acp-dyn-')
    const agentsDir = path.join(root, 'config', 'agents')

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir,
      importModule: nativeEsmImport
    })

    // Install a zero-code ACP plugin
    const zeroAcp = encodeHarborAgentPackage({
      manifest: {
        id: 'gemini-acp',
        displayName: 'Gemini ACP',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'Zero-code ACP wrapper',
        driver: 'acp',
        defaultCommand: 'gemini-custom-bin',
        defaultArgs: ['--acp-flag']
      }
    })
    expect(zeroAcp.ok).toBe(true)
    if (!zeroAcp.ok) return
    await manager.installPackage(zeroAcp.value.bytes.toString('base64'), true)
    const genBefore = registry.getGeneration!('gemini-acp')

    const changed = vi.fn()
    const unsubscribe = registry.onAdapterChanged!(changed)
    // Install the ACP engine after its dependent plugin.
    const hotAcp = encodeHarborAgentPackage({
      manifest: {
        id: 'acp',
        displayName: 'ACP Hotfix',
        version: '0.9.9',
        adapterApiVersion: '1.0',
        description: 'Hot-updated ACP core',
        driver: 'custom',
        defaultCommand: 'acp'
      },
      bundle: `
        export function createAdapter() {
          return {
            async spawnStructured(options) {
              options.onEvent({ type: 'agent.detected', mode: 'structured', confidence: 1, detectedBy: 'adapter' })
              return {
                ok: true,
                value: {
                  async sendTurn(prompt) {
                    options.onEvent({ type: 'turn.started', turnId: 't-acp', userPrompt: prompt })
                    options.onEvent({
                      type: 'assistant.delta',
                      turnId: 't-acp',
                      text: 'hot-acp:' + options.commandOverride + ':' + (options.argsOverride || []).join(',')
                    })
                    options.onEvent({ type: 'turn.finished', turnId: 't-acp', outcome: 'completed' })
                    return { ok: true, value: undefined }
                  },
                  async stop() { return { ok: true, value: undefined } }
                }
              }
            }
          }
        }
      `
    })
    expect(hotAcp.ok).toBe(true)
    if (!hotAcp.ok) return
    const installedAcp = await manager.installPackage(hotAcp.value.bytes.toString('base64'), true)
    expect(installedAcp.ok).toBe(true)

    unsubscribe()
    const generation = registry.getGeneration!('gemini-acp')
    expect(generation).toBeGreaterThan(genBefore)
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'gemini-acp', generation, reason: 'updated'
    }))

    const delegated = registry.getAdapter('gemini-acp')!
    const spawned = await delegated.spawnStructured({
      sessionId: 'sess-dyn-acp',
      workspaceId: 'ws-1',
      cwd: root
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    expect(spawned.value.agentKind).toBe('gemini-acp')

    const events: Array<Record<string, unknown>> = []
    spawned.value.onEvent((ev) => events.push(ev as unknown as Record<string, unknown>))
    await spawned.value.sendTurn('ping')

    expect(events[0]).toMatchObject({ type: 'agent.detected', agentKind: 'gemini-acp' })
    expect(events.find((e) => e.type === 'message.delta')).toMatchObject({
      delta: 'hot-acp:gemini-custom-bin:--acp-flag'
    })
    await spawned.value.stop()
  })

  it('supports CLI pack fallback without esbuild and CLI offline harbor agent update against unsigned loopback index', async () => {
    const root = await makeTempDir('hb-cli-pack-update-')
    const harborHome = path.join(root, 'home')
    const srcDir = path.join(root, 'my-single-plugin')
    const outPkg = path.join(root, 'my-single-plugin-0.1.0.harbor-agent')
    await mkdir(srcDir, { recursive: true, mode: 0o700 })

    await writeFile(
      path.join(srcDir, 'adapter.json'),
      JSON.stringify({
        id: 'my-single-plugin',
        displayName: 'Single File Plugin',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'Zero relative imports',
        driver: 'custom',
        entry: './index.mjs',
        defaultCommand: 'sh'
      }),
      { mode: 0o600 }
    )
    await writeFile(
      path.join(srcDir, 'index.mjs'),
      `import { join } from 'node:path'\nexport function createAdapter(ctx) { return { dataFile: join(ctx.dataDir, 'x'), async spawnStructured() {} } }\n`,
      { mode: 0o600 }
    )

    // Simulate environment without esbuild -> succeeds for zero-relative-import .mjs!
    const fallbackPack = await runAgentCommand({
      subcommand: 'pack',
      harborHome,
      positionals: [srcDir],
      flags: { out: outPkg },
      json: true,
      esbuildLoader: () => Promise.reject(new Error('Cannot find package esbuild'))
    })
    expect(fallbackPack.exitCode).toBe(0)
    expect(existsSync(outPkg)).toBe(true)

    // Relative import without esbuild is cleanly rejected with UNAVAILABLE
    await writeFile(
      path.join(srcDir, 'index.mjs'),
      `import { helper } from './helper.mjs'\nexport function createAdapter() { return { helper, async spawnStructured() {} } }\n`,
      { mode: 0o600 }
    )
    const relNoEsbuild = await runAgentCommand({
      subcommand: 'pack',
      harborHome,
      positionals: [srcDir],
      flags: { out: path.join(root, 'rel.harbor-agent') },
      json: true,
      esbuildLoader: () => Promise.reject(new Error('Cannot find package esbuild'))
    })
    expect(relNoEsbuild.exitCode).toBe(1)
    expect(relNoEsbuild.error?.code).toBe('UNAVAILABLE')

    // Serve unsigned online registry on 127.0.0.1 and run `harbor agent update` offline
    const onlineOut = path.join(root, 'online')

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const fileName = (req.url ?? '/').split('?')[0]!.replace(/^\/+/, '')
      const fullPath = path.join(onlineOut, fileName)
      if (!existsSync(fullPath)) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200).end(await readFile(fullPath))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const port = (server.address() as { port: number }).port
      const baseUrl = `http://127.0.0.1:${port}`
      await packOnlineAgents({
        rootDir: process.cwd(),
        outDir: onlineOut,
        plugin: 'generic',
        version: '0.5.0',
        baseUrl,
      })

      const checkCli = await runAgentCommand({
        subcommand: 'update',
        positionals: [],
        flags: { check: true, registry: `${baseUrl}/agents-index.json` },
        json: true,
        harborHome
      })
      expect(checkCli.exitCode).toBe(0)
      expect(checkCli.data).toMatchObject({
        updates: [expect.objectContaining({ id: 'generic', remoteVersion: '0.5.0', status: 'available_install' })]
      })

      const updateCli = await runAgentCommand({
        subcommand: 'update',
        positionals: ['generic'],
        flags: { registry: `${baseUrl}/agents-index.json` },
        json: true,
        harborHome
      })
      expect(updateCli.exitCode).toBe(0)
      expect(existsSync(path.join(harborHome, 'config', 'agents', 'generic', 'adapter.json'))).toBe(true)

      // Uninstall with --purge removes the installed package
      const uninstallCli = await runAgentCommand({
        subcommand: 'uninstall',
        positionals: ['generic'],
        flags: { purge: true },
        json: true,
        harborHome
      })
      expect(uninstallCli.exitCode).toBe(0)
      expect(existsSync(path.join(harborHome, 'config', 'agents', 'generic'))).toBe(false)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('P1-4 & P1-5 & P1-1: enforces 2 MiB package cap, validates index schema on --existing-index merge, cleans stale temp dirs, and serializes concurrent installLink calls', async () => {
    const root = await makeTempDir('hb-p14-p15-')
    const outAll = path.join(root, 'out-all')
    const outSingle = path.join(root, 'out-single')

    // 1. P1-4: > 2 MiB compressed package bytes rejected immediately
    const oversized = Buffer.alloc(MAX_HARBOR_AGENT_PACKAGE_BYTES + 1, 0x41)
    const oversizeDecoded = decodeHarborAgentPackage(oversized)
    expect(oversizeDecoded.ok).toBe(false)
    if (!oversizeDecoded.ok) {
      expect(oversizeDecoded.error.message).toContain('2 MiB')
    }

    // 2. P1-5: packOnlineAgents merges --existing-index and rejects invalid metadata

    const initialAll = await packOnlineAgents({
      rootDir: process.cwd(),
      outDir: outAll,
      plugin: 'all',
      version: '0.2.0',
    })
    expect(initialAll.index.plugins).toHaveLength(5)

    // Valid single-plugin update merges with verified existing index -> keeps all 5 entries!
    const mergedSingle = await packOnlineAgents({
      rootDir: process.cwd(),
      outDir: outSingle,
      plugin: 'codex',
      version: '0.2.5',
      existingIndexPath: initialAll.indexPath
    })
    expect(mergedSingle.index.plugins).toHaveLength(5)
    expect(mergedSingle.index.plugins.find((p) => p.id === 'codex')?.version).toBe('0.2.5')
    expect(mergedSingle.index.plugins.find((p) => p.id === 'claude')?.version).toBe('0.2.0')

    // Tampered existing-index.json MUST fail schema validation
    const tamperedIndexPath = path.join(root, 'tampered-index.json')
    const tamperedObj = JSON.parse(await readFile(initialAll.indexPath, 'utf8')) as {
      plugins: Array<{ downloadUrl: string }>
    }
    tamperedObj.plugins[0]!.downloadUrl = 'invalid-url'
    await writeFile(tamperedIndexPath, JSON.stringify(tamperedObj), 'utf8')
    await expect(
      packOnlineAgents({
        rootDir: process.cwd(),
        outDir: path.join(root, 'out-tampered'),
        plugin: 'codex',
        version: '0.2.6',
        existingIndexPath: tamperedIndexPath
      })
    ).rejects.toThrow(/schema validation/i)


    // 3. P1-1: Startup cleanup removes .staging-* / .backup-* / .rollback-* while preserving .plugin-data,
    // and concurrent installLink calls serialize without losing entries in agent-links.json
    const agentsDir = path.join(root, 'managed-agents')
    const linksFilePath = path.join(root, 'agent-links.json')
    await mkdir(path.join(agentsDir, '.staging-leftover-123'), { recursive: true, mode: 0o700 })
    await mkdir(path.join(agentsDir, '.backup-leftover-456'), { recursive: true, mode: 0o700 })
    await mkdir(path.join(agentsDir, '.rollback-leftover-789'), { recursive: true, mode: 0o700 })
    await mkdir(path.join(agentsDir, '.plugin-data', 'keep-me'), { recursive: true, mode: 0o700 })

    const linkDirs = await Promise.all(
      ['conc-a', 'conc-b', 'conc-c'].map(async (id) => {
        const dir = path.join(root, id)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(
          path.join(dir, 'adapter.json'),
          JSON.stringify({
            id,
            displayName: id,
            version: '0.1.0',
            adapterApiVersion: '1.0',
            description: id,
            driver: 'pty',
            defaultCommand: 'sh'
          }),
          { mode: 0o600 }
        )
        return dir
      })
    )

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir,
      linksFilePath,
      importModule: nativeEsmImport
    })

    const concurrentResults = await Promise.all(
      linkDirs.map((dir) => manager.installLink(dir, true))
    )
    expect(concurrentResults.every((r) => r.ok)).toBe(true)

    const persistedLinks = await manager.getLinkedDirs()
    expect(persistedLinks).toHaveLength(3)
    expect(existsSync(path.join(agentsDir, '.staging-leftover-123'))).toBe(false)
    expect(existsSync(path.join(agentsDir, '.backup-leftover-456'))).toBe(false)
    expect(existsSync(path.join(agentsDir, '.rollback-leftover-789'))).toBe(false)
    expect(existsSync(path.join(agentsDir, '.plugin-data', 'keep-me'))).toBe(true)

    // 4. Slow network fetch in checkUpdates MUST NOT hold mutationQueue or block registry.catalog()!
    let releaseSlowFetch!: (res: Response) => void
    const slowRegistry = createAgentRegistry()
    const slowManager = createAgentPluginManager({
      registry: slowRegistry,
      agentsDir,
      linksFilePath,
      onlineRegistryUrl: 'https://plugins.example.com/agents-index.json',
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          releaseSlowFetch = resolve
        }),
      importModule: nativeEsmImport
    })
    const pendingCheck = slowManager.checkUpdates(true)
    const catalogWhileFetching = await slowRegistry.catalog()
    expect(catalogWhileFetching.some((c) => c.kind === 'conc-a')).toBe(true)
    releaseSlowFetch(
      new Response(await readFile(initialAll.indexPath), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    expect((await pendingCheck).ok).toBe(true)
  })
})
