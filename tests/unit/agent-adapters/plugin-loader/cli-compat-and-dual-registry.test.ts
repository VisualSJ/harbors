import { generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUILTIN_AGENT_KINDS,
  buildUnsignedAgentsIndexPayload,
  DEFAULT_ONLINE_AGENTS_INDEX_URL,
  DEFAULT_ONLINE_AGENTS_INDEX_URLS,
  extractCliSemver,
  FALLBACK_ONLINE_AGENTS_INDEX_URL,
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
  signAgentPayloadEd25519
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
import { nativeEsmImport } from './native-esm-import.js'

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

describe('Module 1: Independent plugin versions, dual-source online index fallback, & cliCompatibility routing', () => {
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

    // Verify real repository built-in adapters expose their own adapter.json 0.1.0 version
    const registry = createAgentRegistry()
    for (const kind of BUILTIN_AGENT_KINDS) {
      expect(registry.getAdapter(kind)?.manifest.version).toBe('0.1.0')
    }
    const offlineVersions = await readOfflineLocalVersions(
      path.join(syntheticRoot, 'empty-agents'),
      path.join(syntheticRoot, 'missing-links.json')
    )
    for (const kind of BUILTIN_AGENT_KINDS) {
      expect(offlineVersions.get(kind)).toBe('0.1.0')
    }
  })

  it('automatically falls back from GitHub Pages to GitHub Release rolling tag with Ed25519 signature verification in both daemon and CLI', async () => {
    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEYS = pubPem

    const unsignedIndex = buildUnsignedAgentsIndexPayload({
      generatedAt: '2026-12-26T00:00:00.000Z',
      plugins: [
        {
          id: 'codex',
          displayName: 'Codex CLI',
          description: 'OpenAI Codex coding agent',
          version: '0.1.0',
          adapterApiVersion: '1.0',
          driver: 'custom',
          downloadUrl:
            'https://github.com/itharbors/harbors/releases/download/agent-plugins/codex-0.1.0.harbor-agent',
          sha256: 'a'.repeat(64),
          size: 4096
        }
      ]
    })
    const signedIndexJson = JSON.stringify({
      ...unsignedIndex,
      signature: signAgentPayloadEd25519(unsignedIndex, privPem)
    })

    expect(DEFAULT_ONLINE_AGENTS_INDEX_URLS).toEqual([
      DEFAULT_ONLINE_AGENTS_INDEX_URL,
      FALLBACK_ONLINE_AGENTS_INDEX_URL
    ])

    // 1. Primary 404 -> falls back to GitHub Release rolling tag and verifies signature
    const requestedUrls: string[] = []
    const fallbackFetch: typeof fetch = async (input) => {
      const href = input instanceof URL ? input.href : String(input)
      requestedUrls.push(href)
      if (href === DEFAULT_ONLINE_AGENTS_INDEX_URL) {
        return new Response('Not Found', { status: 404 })
      }
      if (href === FALLBACK_ONLINE_AGENTS_INDEX_URL) {
        return new Response(signedIndexJson, {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return new Response('Unexpected URL', { status: 500 })
    }

    const daemonRes = await fetchVerifiedAgentsIndex({ fetchImpl: fallbackFetch })
    expect(daemonRes.ok).toBe(true)
    if (daemonRes.ok) {
      expect(daemonRes.value.registryUrl).toBe(FALLBACK_ONLINE_AGENTS_INDEX_URL)
      expect(daemonRes.value.index.plugins[0]?.id).toBe('codex')
    }
    expect(requestedUrls).toEqual([
      DEFAULT_ONLINE_AGENTS_INDEX_URL,
      FALLBACK_ONLINE_AGENTS_INDEX_URL
    ])

    requestedUrls.length = 0
    const cliRes = await fetchAndVerifyOnlineIndexLocal(undefined, fallbackFetch)
    expect(cliRes.ok).toBe(true)
    if (cliRes.ok) {
      expect(cliRes.registryUrl).toBe(FALLBACK_ONLINE_AGENTS_INDEX_URL)
      expect(cliRes.index.plugins[0]?.version).toBe('0.1.0')
    }
    expect(requestedUrls).toEqual([
      DEFAULT_ONLINE_AGENTS_INDEX_URL,
      FALLBACK_ONLINE_AGENTS_INDEX_URL
    ])

    // 2. Primary 200 with tampered signature MUST fail closed (UNAUTHORIZED) without falling back
    const rogueKp = generateKeyPairSync('ed25519')
    const roguePriv = rogueKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const rogueJson = JSON.stringify({
      ...unsignedIndex,
      signature: signAgentPayloadEd25519(unsignedIndex, roguePriv)
    })
    const tamperedCalls: string[] = []
    const tamperedFetch: typeof fetch = async (input) => {
      const href = input instanceof URL ? input.href : String(input)
      tamperedCalls.push(href)
      return new Response(rogueJson, { status: 200 })
    }
    const tamperedRes = await fetchVerifiedAgentsIndex({ fetchImpl: tamperedFetch })
    expect(tamperedRes.ok).toBe(false)
    if (!tamperedRes.ok) {
      expect(tamperedRes.error.code).toBe('UNAUTHORIZED')
    }
    expect(tamperedCalls).toEqual([DEFAULT_ONLINE_AGENTS_INDEX_URL])

    // 3. Explicit custom registryUrl returning 404 MUST NOT silently fall back to default mirrors
    const explicitCalls: string[] = []
    const explicitRes = await fetchVerifiedAgentsIndex({
      registryUrl: 'https://plugins.enterprise.example/agents-index.json',
      fetchImpl: async (input) => {
        explicitCalls.push(input instanceof URL ? input.href : String(input))
        return new Response('Not Found', { status: 404 })
      }
    })
    expect(explicitRes.ok).toBe(false)
    expect(explicitCalls).toEqual(['https://plugins.enterprise.example/agents-index.json'])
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
      const catalog = await createAgentRegistry().catalog()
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

  it('packs multi-driver built-in adapters using their 0.1.0 adapter.json versions and dynamically loads & runs them via plugin-loader', async () => {
    const root = await makeTempDir('hb-pack-drivers-')
    const outDir = path.join(root, 'dist-plugins')
    const agentsDir = path.join(root, 'config', 'agents')
    const dataRootDir = path.join(root, 'data', 'plugins')
    const wsDir = path.join(root, 'ws')
    await mkdir(wsDir, { recursive: true })

    const kp = generateKeyPairSync('ed25519')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    // Omit `version` override so packOnlineAgents reads each adapter.json's own "0.1.0"
    const packed = await packOnlineAgents({
      rootDir: process.cwd(),
      outDir,
      plugin: 'all',
      privateKeyPem: privPem
    })

    expect(packed.packages).toHaveLength(5)
    for (const pkg of packed.packages) {
      expect(pkg.version).toBe('0.1.0')
      expect(existsSync(pkg.outPath)).toBe(true)
      const decoded = decodeHarborAgentPackage(await readFile(pkg.outPath), {
        requireSignature: true,
        trustedPublicKeyPems: [pubPem]
      })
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
      onlineTrustedPublicKeys: [pubPem],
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
