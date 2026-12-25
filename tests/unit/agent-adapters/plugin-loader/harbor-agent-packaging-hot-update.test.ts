import { generateKeyPairSync } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createAgentPluginManager,
  createAgentRegistry,
  encodeHarborAgentPackage,
  readModelOptions
} from '../../../../agent-adapters/index.js'
import { runAgentCommand } from '../../../../cli/cmd-agent/index.js'
import { packOnlineAgents } from '../../../../scripts/pack-online-agents.mjs'
import { nativeEsmImport } from './native-esm-import.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  delete process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEYS
  delete process.env.HARBOR_AGENT_PLUGIN_REGISTRY_URL
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('ADR-0023: .harbor-agent packaging, zero-cache <sha256>.mjs hot update, dataDir persistence & dynamic ACP delegation', () => {
  it('packs all 5 built-in engines into signed .harbor-agent bundles, hot-overrides baseline, and restores baseline on uninstall', async () => {
    const root = await makeTempDir('hb-pack-builtins-')
    const outDir = path.join(root, 'dist-plugins')
    const agentsDir = path.join(root, 'config', 'agents')
    const dataRootDir = path.join(root, 'data', 'plugins')

    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const packed = await packOnlineAgents({
      rootDir: process.cwd(),
      outDir,
      plugin: 'all',
      version: '0.9.0',
      privateKeyPem: privPem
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
      expect(pkg.size).toBeLessThan(4 * 1024 * 1024)
    }

    const registry = createAgentRegistry()
    const baselineCodexVersion = registry.getAdapter('codex')!.manifest.version!
    const manager = createAgentPluginManager({
      registry,
      agentsDir,
      pluginDataRootDir: dataRootDir,
      onlineTrustedPublicKeys: [pubPem],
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
      source: 'builtin',
      version: '0.9.0',
      builtinVersion: baselineCodexVersion,
      hasOverride: true
    })

    // Verify staged content-hashed <bundleSha256>.mjs on disk
    const stagedFiles = await readdir(path.join(agentsDir, 'codex'))
    const mjsFiles = stagedFiles.filter((f) => f.endsWith('.mjs'))
    expect(mjsFiles).toHaveLength(1)
    expect(mjsFiles[0]).toMatch(/^[a-f0-9]{64}\.mjs$/)

    // Restoring built-in removes override folder and immediately restores compile-time baseline
    const restored = await manager.uninstall('codex', true)
    expect(restored.ok).toBe(true)
    if (!restored.ok) return
    expect(existsSync(path.join(agentsDir, 'codex'))).toBe(false)
    expect(restored.value.catalog.find((c) => c.kind === 'codex')).toMatchObject({
      kind: 'codex',
      source: 'builtin',
      version: baselineCodexVersion,
      hasOverride: false
    })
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

    // Hot-update built-in `acp` itself with a custom implementation recording delegated command & args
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

    // Generation of zero-code `gemini-acp` automatically bumped when `acp` updated!
    expect(registry.getGeneration!('gemini-acp')).toBeGreaterThan(genBefore)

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

  it('supports CLI pack fallback without esbuild and CLI offline harbor agent update against signed loopback index', async () => {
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
      positionals: [srcDir],
      flags: { out: path.join(root, 'rel.harbor-agent') },
      json: true,
      esbuildLoader: () => Promise.reject(new Error('Cannot find package esbuild'))
    })
    expect(relNoEsbuild.exitCode).toBe(1)
    expect(relNoEsbuild.error?.code).toBe('UNAVAILABLE')

    // Serve signed online registry on 127.0.0.1 and run `harbor agent update` offline
    const onlineOut = path.join(root, 'online')
    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEYS = pubPem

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
        privateKeyPem: privPem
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
        updates: [expect.objectContaining({ id: 'generic', remoteVersion: '0.5.0', status: 'update_available' })]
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

      // Uninstall with --purge restores baseline offline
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
})
