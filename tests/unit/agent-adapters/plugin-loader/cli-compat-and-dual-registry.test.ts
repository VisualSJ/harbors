import { createAntigravityAdapter } from '../../../../agent-adapters/antigravity-adapter/index.js'
import { createClaudeAdapter } from '../../../../agent-adapters/claude-adapter/index.js'
import { createCodexAdapter } from '../../../../agent-adapters/codex-adapter/index.js'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUILTIN_AGENT_KINDS,
  DEFAULT_ONLINE_AGENTS_INDEX_URL,
  extractCliSemver,
  matchCliCompatibilityProfile,
  normalizeCliSemver,
  satisfiesCliSemverRange,
  type AgentCliCompatibility
} from '@harbor/contracts'
import {
  clearCliVersionCache,
  probeCliVersion
} from '../../../../agent-adapters/event-normalizer/index.js'
import {
  createAgentPluginManager,
  createAgentRegistry,
  decodeHarborAgentPackage,
  fetchVerifiedAgentsIndex,
} from '../../../../agent-adapters/index.js'
import {
  fetchAndVerifyOnlineIndexLocal,
  readOfflineLocalVersions
} from '../../../../cli/cmd-agent/internal/plugin-online.js'
import {
  BUILTIN_ADAPTER_MANIFESTS,
  bumpVersion,
  checkVersionsAligned,
  WORKSPACE_PACKAGES
} from '../../../../scripts/bump-version.mjs'
import { packOnlineAgents } from '../../../../scripts/pack-online-agents.mjs'
import { nativeEsmImport } from '../../../helpers/native-esm-import.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearCliVersionCache()
  delete process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEYS
  delete process.env.HARBOR_AGENT_PLUGIN_REGISTRY_URL
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
})

describe('Module 1: Independent plugin versions, online index retries, & cliCompatibility routing', () => {
  it('decouples built-in adapter.json versions from bumpVersion while validating SemVer independently', async () => {
    const syntheticRoot = await makeTempDir('hb-bump-decoupled-')

    await writeFile(
      path.join(syntheticRoot, 'package.json'),
      JSON.stringify({ name: 'harbors', version: '0.1.0' }, null, 2),
      'utf8'
    )
    for (const pkg of WORKSPACE_PACKAGES) {
      await mkdir(path.join(syntheticRoot, pkg), { recursive: true })
      await writeFile(
        path.join(syntheticRoot, pkg, 'package.json'),
        JSON.stringify({ name: `@harbor/${pkg}`, version: '0.1.0' }, null, 2),
        'utf8'
      )
    }
    await mkdir(path.join(syntheticRoot, 'contracts/wire/internal'), { recursive: true })
    await writeFile(
      path.join(syntheticRoot, 'contracts/wire/internal/agent-plugins.ts'),
      `export const HARBOR_VERSION = '0.1.0' as const\n`,
      'utf8'
    )
    await mkdir(path.join(syntheticRoot, 'cli/entry/internal'), { recursive: true })
    await writeFile(
      path.join(syntheticRoot, 'cli/entry/internal/run-cli.ts'),
      `const CLI_VERSION = '0.1.0'\n`,
      'utf8'
    )

    for (const rel of BUILTIN_ADAPTER_MANIFESTS) {
      const abs = path.join(syntheticRoot, rel)
      await mkdir(path.dirname(abs), { recursive: true })
      const ver = rel.includes('codex-adapter') ? '0.1.1' : '0.1.0'
      await writeFile(abs, JSON.stringify({ id: 'x', version: ver }, null, 2), 'utf8')
    }

    // Bump host to 0.2.0 -> built-in adapter.json files remain at 0.1.0 / 0.1.1
    const bumped = bumpVersion('0.2.0', syntheticRoot)
    expect(bumped.version).toBe('0.2.0')
    expect(
      JSON.parse(await readFile(path.join(syntheticRoot, 'package.json'), 'utf8')).version
    ).toBe('0.2.0')
    expect(
      JSON.parse(
        await readFile(
          path.join(syntheticRoot, 'agent-adapters/codex-adapter/adapter.json'),
          'utf8'
        )
      ).version
    ).toBe('0.1.1')
    expect(
      JSON.parse(
        await readFile(
          path.join(syntheticRoot, 'agent-adapters/claude-adapter/adapter.json'),
          'utf8'
        )
      ).version
    ).toBe('0.1.0')

    const aligned = checkVersionsAligned(syntheticRoot, '0.2.0')
    expect(aligned.ok).toBe(true)
    expect(aligned.errors).toEqual([])

    // Invalid SemVer in an adapter.json fails checkVersionsAligned
    await writeFile(
      path.join(syntheticRoot, 'agent-adapters/claude-adapter/adapter.json'),
      JSON.stringify({ id: 'claude', version: 'not-a-semver' }, null, 2),
      'utf8'
    )
    const broken = checkVersionsAligned(syntheticRoot, '0.2.0')
    expect(broken.ok).toBe(false)
    expect(broken.errors.some((e: string) => e.includes('claude-adapter/adapter.json'))).toBe(true)

    expect(createAgentRegistry().listKinds()).toEqual([])
    const offlineVersions = await readOfflineLocalVersions(
      path.join(syntheticRoot, 'empty-agents'),
      path.join(syntheticRoot, 'missing-links.json')
    )
    for (const kind of BUILTIN_AGENT_KINDS) {
      expect(offlineVersions.has(kind)).toBe(false)
    }
  })

  it('retries the same GitHub release URL in the daemon and CLI', async () => {
    for (const cli of [false, true]) {
      const urls: string[] = []
      const fetchImpl: typeof fetch = async url => {
        urls.push(String(url))
        if (urls.length === 1) return new Response(null, { status: 503 })
        return Response.json({ format: 'harbor-agents-index-v1', plugins: [] })
      }
      const result = cli ? await fetchAndVerifyOnlineIndexLocal(undefined, fetchImpl)
        : await fetchVerifiedAgentsIndex({ fetchImpl })
      expect(result.ok).toBe(true)
      expect(urls).toEqual([DEFAULT_ONLINE_AGENTS_INDEX_URL, DEFAULT_ONLINE_AGENTS_INDEX_URL])
    }
  })

  it('normalizes pre-release CLI versions, evaluates SemVer ranges, caches probeCliVersion with mtime invalidation, and exposes catalog compatibility profiles', async () => {
    expect(normalizeCliSemver('v0.180.0-alpha.5.1')).toBe('0.180.0')
    expect(normalizeCliSemver('1.6.4+build.42')).toBe('1.6.4')
    expect(extractCliSemver('codex-cli 0.180.0-alpha.5.1')).toBe('0.180.0')
    expect(extractCliSemver('{"type":"system","version":"9.9.9"}\nagy 1.6.4\n')).toBe('1.6.4')
    expect(extractCliSemver('{"only":"json"}')).toBeNull()

    expect(satisfiesCliSemverRange('0.180.0-alpha.5.1', '>=0.110.0')).toBe(true)
    expect(satisfiesCliSemverRange('0.109.9', '>=0.110.0')).toBe(false)
    expect(satisfiesCliSemverRange('0.109.9', '<0.110.0')).toBe(true)
    expect(satisfiesCliSemverRange('1.6.4', '^1.6.0')).toBe(true)
    expect(satisfiesCliSemverRange('2.0.0', '^1.6.0')).toBe(false)
    expect(satisfiesCliSemverRange('1.2.9', '~1.2.3')).toBe(true)
    expect(satisfiesCliSemverRange('1.3.0', '~1.2.3')).toBe(false)
    expect(satisfiesCliSemverRange('1.8.0', '1.x')).toBe(true)
    expect(satisfiesCliSemverRange('3.1.0', '>=1.0.0 <2.0.0 || >=3.0.0')).toBe(true)

    const boundedCompat: AgentCliCompatibility = {
      recommended: '>=1.6.0 <2.0.0',
      profiles: [
        { id: 'modern', range: '>=1.6.0 <2.0.0', label: 'Modern' },
        { id: 'legacy', range: '<1.6.0', label: 'Legacy', legacy: true }
      ]
    }
    expect(matchCliCompatibilityProfile(boundedCompat, '1.6.4')?.id).toBe('modern')
    expect(matchCliCompatibilityProfile(boundedCompat, '1.5.0')?.id).toBe('legacy')
    // Future higher version above bounded range defaults to newest profile[0]
    expect(matchCliCompatibilityProfile(boundedCompat, '2.3.0')?.id).toBe('modern')

    // probeCliVersion caching, concurrent dedup, and mtime invalidation
    const binDir = await makeTempDir('hb-cli-probe-')
    const counterFile = path.join(binDir, 'count.txt')
    const mockCli = path.join(binDir, 'codex')
    const writeCliScript = async (ver: string) => {
      await writeFile(
        mockCli,
        `#!${process.execPath}
const fs = require('node:fs');
const file = ${JSON.stringify(counterFile)};
const prev = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
fs.writeFileSync(file, String(prev + 1), 'utf8');
process.stdout.write(${JSON.stringify(`codex-cli ${ver}\n`)});
`,
        { mode: 0o700 }
      )
      await chmod(mockCli, 0o700)
    }

    await writeCliScript('0.180.0-alpha.5.1')
    const [v1, v2] = await Promise.all([
      probeCliVersion(mockCli, { ttlMs: 60_000 }),
      probeCliVersion(mockCli, { ttlMs: 60_000 })
    ])
    expect(v1).toBe('0.180.0')
    expect(v2).toBe('0.180.0')
    expect(await readFile(counterFile, 'utf8')).toBe('1')

    // Cached hit does not spawn again
    expect(await probeCliVersion(mockCli, { ttlMs: 60_000 })).toBe('0.180.0')
    expect(await readFile(counterFile, 'utf8')).toBe('1')

    // Updating binary mtime invalidates cache immediately
    await writeCliScript('0.190.0')
    const futureTime = new Date(Date.now() + 5000)
    await utimes(mockCli, futureTime, futureTime)
    expect(await probeCliVersion(mockCli, { ttlMs: 60_000 })).toBe('0.190.0')
    expect(await readFile(counterFile, 'utf8')).toBe('2')

    // AgentRegistry.catalog() populates detectedCliVersion & matchedCliProfileId
    const mockClaude = path.join(binDir, 'claude')
    await writeFile(
      mockClaude,
      `#!${process.execPath}\nprocess.stdout.write('0.2.99 (Claude Code)\\n');\n`,
      { mode: 0o700 }
    )
    const mockAgy = path.join(binDir, 'agy')
    await writeFile(
      mockAgy,
      `#!${process.execPath}\nprocess.stdout.write('agy 1.6.4\\n');\n`,
      { mode: 0o700 }
    )

    const origPath = process.env.PATH
    process.env.PATH = `${binDir}${path.delimiter}${origPath ?? ''}`
    try {
      clearCliVersionCache()
      const catalog = await createAgentRegistry({ extraAdapters: [createCodexAdapter(), createClaudeAdapter(), createAntigravityAdapter()] }).catalog()
      const codexEntry = catalog.find((c) => c.kind === 'codex')!
      const claudeEntry = catalog.find((c) => c.kind === 'claude')!
      const agyEntry = catalog.find((c) => c.kind === 'antigravity')!

      expect(codexEntry).toMatchObject({
        detectedCliVersion: '0.190.0',
        matchedCliProfileId: 'app-server'
      })
      expect(claudeEntry).toMatchObject({
        detectedCliVersion: '0.2.99',
        matchedCliProfileId: 'legacy-stream'
      })
      expect(agyEntry).toMatchObject({
        detectedCliVersion: '1.6.4',
        matchedCliProfileId: 'acp-modern'
      })
    } finally {
      process.env.PATH = origPath
    }
  })

  it('packs multi-driver built-in adapters using their independent adapter.json versions and dynamically loads & runs them via plugin-loader', async () => {
    const root = await makeTempDir('hb-pack-drivers-')
    const outDir = path.join(root, 'dist-plugins')
    const agentsDir = path.join(root, 'config', 'agents')
    const dataRootDir = path.join(root, 'data', 'plugins')
    const wsDir = path.join(root, 'ws')
    await mkdir(wsDir, { recursive: true })


    // Compare each package to its own manifest, independent of the host version.
    const packed = await packOnlineAgents({
      rootDir: process.cwd(),
      outDir,
      plugin: 'all',
    })

    expect(packed.packages).toHaveLength(5)
    for (const pkg of packed.packages) {
      const dir = pkg.id === 'generic' ? 'generic-pty-adapter' : `${pkg.id}-adapter`
      const manifest = JSON.parse(await readFile(path.join('agent-adapters', dir, 'adapter.json'), 'utf8'))
      expect(pkg.version).toBe(manifest.version)
      expect(existsSync(pkg.outPath)).toBe(true)
      const decoded = decodeHarborAgentPackage(await readFile(pkg.outPath))
      expect(decoded.ok).toBe(true)
      if (decoded.ok && ['codex', 'claude', 'antigravity'].includes(pkg.id)) {
        expect(decoded.value.manifest.cliCompatibility?.profiles.length).toBeGreaterThanOrEqual(2)
      }
    }

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir,
      pluginDataRootDir: dataRootDir,
      importModule: nativeEsmImport
    })

    for (const id of ['codex', 'claude', 'antigravity'] as const) {
      const info = packed.packages.find((p) => p.id === id)!
      const rawBytes = await readFile(info.outPath)
      const installed = await manager.installPackage(rawBytes.toString('base64'), true)
      expect(installed.ok).toBe(true)
    }

    // Dynamically loaded packed codex bundle spawns a modern app-server session and exchanges a turn
    const fakeCodex = path.join(root, 'fake-codex')
    await writeFile(
      fakeCodex,
      `#!${process.execPath}
if (process.argv[2] === '--version') {
  process.stdout.write('codex-cli 0.180.0\\n');
  process.exit(0);
}
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex/0.180.0' } });
  else if (msg.method === 'model/list') send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ model: 'gpt-5-codex', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } });
  else if (msg.method === 'thread/start') send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: '019b0000-0000-7000-8000-000000000001' } } });
  else if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't-1', status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { turnId: 't-1', itemId: 'm-1', delta: 'packed-ok' } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't-1', status: 'completed' } } });
  }
});
`,
      { mode: 0o700 }
    )

    const loadedCodex = registry.getAdapter('codex')!
    const spawned = await loadedCodex.spawnStructured({
      sessionId: 'sess-packed-codex',
      workspaceId: 'ws-packed',
      cwd: wsDir,
      commandOverride: fakeCodex
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    const deltas: string[] = []
    spawned.value.onEvent((ev) => {
      if (ev.type === 'message.delta' && ev.role === 'assistant') deltas.push(ev.delta)
    })
    expect((await spawned.value.sendTurn('hello')).ok).toBe(true)
    await vi.waitFor(() => {
      expect(deltas.join('')).toContain('packed-ok')
    })
    await spawned.value.stop()
  })
})
