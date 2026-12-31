import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAgentPluginManager,
  createAgentRegistry,
  readModelOptions
} from '../../../../agent-adapters/adapter-registry/index.js'
import {
  loadAgentPluginsFromDirectory,
  resolveDefaultPluginDataRootDir,
  sanitizePluginAgentEvent
} from '../../../../agent-adapters/plugin-loader/index.js'
import { runAgentCommand } from '../../../../cli/cmd-agent/index.js'
import { nativeEsmImport } from '../../../helpers/native-esm-import.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('P-013 custom Agent Adapter folder packages, bidirectional compatibility & hot reload', () => {
  it('loads 1.0 custom folder package with AdapterHostContext and sanitizes boundary events', async () => {
    const root = await makeTempDir('hb-p013-ok-')
    const pkgDir = path.join(root, 'cursor-agent')
    await mkdir(pkgDir, { recursive: true })

    await writeFile(
      path.join(pkgDir, 'adapter.json'),
      JSON.stringify({
        id: 'cursor-agent',
        displayName: 'Cursor Agent',
        version: '0.3.1',
        adapterApiVersion: '1.0',
        minHarborVersion: '0.1.0',
        description: 'Cursor structured adapter',
        driver: 'custom',
        entry: './index.mjs',
        defaultCommand: 'sh',
        supportsStructured: true,
        supportsPty: true,
        modelInput: 'catalog',
        installHint: 'npm i -g @cursor/cli',
        upgradeHint: 'git pull'
      }),
      'utf8'
    )

    await writeFile(
      path.join(pkgDir, 'index.mjs'),
      `
export function createAdapter(ctx) {
  if (ctx.apiVersion !== '1.0') throw new Error('unexpected apiVersion ' + ctx.apiVersion)
  return {
    async listModels() {
      return [{ name: 'cursor-fast', levels: ['low', 'high'] }]
    },
    async spawnStructured(options) {
      const feed = ctx.createJsonlLineReader((msg) => {
        if (msg.type === 'text') {
          options.onEvent({ type: 'assistant.delta', text: msg.delta })
        } else {
          options.onEvent(msg)
        }
      })
      return {
        ok: true,
        value: {
          async sendTurn(prompt) {
            options.onEvent({ type: 'turn.started', turnId: 't-1', userPrompt: prompt })
            feed('{"type":"text","delta":"hello "}\\n{"type":"text","delta":"world"}\\n')
            feed('{"type":"unknown.future.event","foo":123}\\n')
            options.onEvent({ type: 'turn.finished', turnId: 't-1', outcome: 'completed' })
            return { ok: true, value: undefined }
          },
          async dispose() {}
        }
      }
    }
  }
}
`,
      'utf8'
    )

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir: root,
      linksFilePath: path.join(root, 'agent-links.json'),
      importModule: nativeEsmImport
    })

    const snap = await manager.snapshot(true)
    expect(snap.rejected).toEqual([])
    const entry = snap.catalog.find((c) => c.kind === 'cursor-agent')
    expect(entry).toMatchObject({
      kind: 'cursor-agent',
      displayName: 'Cursor Agent',
      version: '0.3.1',
      adapterApiVersion: '1.0',
      driver: 'custom',
      source: 'plugin',
      pluginSource: 'managed',
      installed: true
    })

    const models = await readModelOptions(registry, 'cursor-agent')
    expect(models).toEqual([
      {
        kind: 'cursor-agent',
        input: 'catalog',
        models: [{ name: 'cursor-fast', levels: ['low', 'high'] }]
      }
    ])

    const adapter = registry.getAdapter('cursor-agent')!
    const spawned = await adapter.spawnStructured({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      cwd: root
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return

    const events: unknown[] = []
    spawned.value.onEvent((ev) => events.push(ev))
    await spawned.value.sendTurn('hi')
    await spawned.value.stop()

    expect(events).toEqual([
      { type: 'turn.started', turnId: 't-1', userPrompt: 'hi' },
      {
        type: 'message.delta',
        turnId: 't-1',
        messageId: 't-1-msg',
        role: 'assistant',
        delta: 'hello '
      },
      {
        type: 'message.delta',
        turnId: 't-1',
        messageId: 't-1-msg',
        role: 'assistant',
        delta: 'world'
      },
      {
        type: 'session.status',
        status: 'error',
        reason: 'Unsupported event type "unknown.future.event" emitted by plugin "cursor-agent"'
      },
      { type: 'turn.finished', turnId: 't-1', outcome: 'completed' }
    ])

    expect(sanitizePluginAgentEvent(null, 't-x', 'cursor-agent')).toMatchObject({
      type: 'session.status',
      status: 'error'
    })
  })

  it('statically blocks incompatible versions (0.x, 1.9, 2.0, minHarborVersion) with ZERO JS execution', async () => {
    const root = await makeTempDir('hb-p013-compat-')
    const markerDir = await makeTempDir('hb-p013-markers-')

    const cases = [
      {
        folder: 'too-old-major',
        manifest: {
          id: 'old-major-agent',
          displayName: 'Old Major Agent',
          version: '0.1.0',
          adapterApiVersion: '0.9',
          description: 'Legacy 0.9 adapter',
          defaultCommand: 'sh',
          upgradeHint: 'npm update -g old-major-agent'
        },
        expectedReason: 'incompatible_plugin_too_old',
        expectedSubstr: '请升级该 Adapter 插件'
      },
      {
        folder: 'future-minor',
        manifest: {
          id: 'future-minor-agent',
          displayName: 'Future Minor Agent',
          version: '1.4.0',
          adapterApiVersion: '1.9',
          description: 'Requires API 1.9',
          defaultCommand: 'sh'
        },
        expectedReason: 'incompatible_host_too_old',
        expectedSubstr: '请升级 Harbors'
      },
      {
        folder: 'future-major',
        manifest: {
          id: 'future-major-agent',
          displayName: 'Future Major Agent',
          version: '2.0.0',
          adapterApiVersion: '2.0',
          description: 'Requires API 2.0',
          defaultCommand: 'sh'
        },
        expectedReason: 'incompatible_host_too_old',
        expectedSubstr: '请升级 Harbors'
      },
      {
        folder: 'future-harbor-semver',
        manifest: {
          id: 'future-semver-agent',
          displayName: 'Future Harbor Semver Agent',
          version: '0.2.0',
          adapterApiVersion: '1.0',
          minHarborVersion: '9.0.0',
          description: 'Requires Harbors 9.0.0',
          defaultCommand: 'sh'
        },
        expectedReason: 'incompatible_host_too_old',
        expectedSubstr: 'Harbors >= 9.0.0'
      }
    ] as const

    for (const c of cases) {
      const pkgDir = path.join(root, c.folder)
      const markerFile = path.join(markerDir, `${c.folder}.executed`)
      await mkdir(pkgDir, { recursive: true })
      await writeFile(path.join(pkgDir, 'adapter.json'), JSON.stringify(c.manifest), 'utf8')
      // Poison entry: if import() were ever invoked, it would create markerFile AND throw!
      await writeFile(
        path.join(pkgDir, 'index.mjs'),
        `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(markerFile)}, 'RAN')\nthrow new Error('MUST NEVER EXECUTE')\n`,
        'utf8'
      )
    }

    const res = await loadAgentPluginsFromDirectory(root)
    expect(res.loaded).toHaveLength(0)
    expect(res.rejected).toHaveLength(4)

    for (const c of cases) {
      const markerFile = path.join(markerDir, `${c.folder}.executed`)
      expect(existsSync(markerFile)).toBe(false)
      const diag = res.rejected.find((r) => r.id === c.manifest.id)
      expect(diag).toBeDefined()
      expect(diag?.reason).toBe(c.expectedReason)
      expect(diag?.message).toContain(c.expectedSubstr)
    }
    expect(res.rejected.find((r) => r.id === 'old-major-agent')?.upgradeHint).toBe(
      'npm update -g old-major-agent'
    )
  })

  it('supports installing and removing official IDs while blocking duplicate IDs, .. path traversal, and escaping symlinks before import()', async () => {
    const root = await makeTempDir('hb-p013-sec-')
    const outsideDir = await makeTempDir('hb-p013-outside-')
    const outsideMarker = path.join(outsideDir, 'pwned.txt')
    const outsideScript = path.join(outsideDir, 'evil.mjs')
    await writeFile(
      outsideScript,
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(outsideMarker)}, 'PWNED')\nexport function createAdapter() { return { async spawnStructured() {} } }\n`,
      'utf8'
    )

    // 1. An official ID can be installed from a local directory.
    const claudeOverride = path.join(root, 'claude')
    await mkdir(claudeOverride, { recursive: true })
    await writeFile(
      path.join(claudeOverride, 'adapter.json'),
      JSON.stringify({
        id: 'claude',
        displayName: 'Claude Code Hotfix',
        version: '9.9.9',
        adapterApiVersion: '1.0',
        description: 'Hot-updated Claude override',
        driver: 'pty',
        defaultCommand: 'sh'
      }),
      'utf8'
    )

    // 2. Relative .. traversal
    const traversalPkg = path.join(root, '02-traversal')
    await mkdir(traversalPkg, { recursive: true })
    await writeFile(
      path.join(traversalPkg, 'adapter.json'),
      JSON.stringify({
        id: 'traversal-agent',
        displayName: 'Traversal Agent',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'Traversal attempt',
        driver: 'custom',
        entry: path.relative(traversalPkg, outsideScript),
        defaultCommand: 'sh'
      }),
      'utf8'
    )

    // 3. Symlink escape inside pluginDir
    const symlinkPkg = path.join(root, '03-symlink-escape')
    await mkdir(symlinkPkg, { recursive: true })
    await symlink(outsideScript, path.join(symlinkPkg, 'index.mjs'))
    await writeFile(
      path.join(symlinkPkg, 'adapter.json'),
      JSON.stringify({
        id: 'symlink-agent',
        displayName: 'Symlink Escape Agent',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'Symlink escape attempt',
        driver: 'custom',
        entry: './index.mjs',
        defaultCommand: 'sh'
      }),
      'utf8'
    )

    // 4. Duplicate IDs: first loads, second is rejected without overwriting first
    for (const [dirName, label] of [
      ['04-dup-first', 'First Winner'],
      ['05-dup-second', 'Second Duplicate']
    ] as const) {
      const d = path.join(root, dirName)
      await mkdir(d, { recursive: true })
      await writeFile(
        path.join(d, 'adapter.json'),
        JSON.stringify({
          id: 'dup-agent',
          displayName: label,
          version: '0.1.0',
          adapterApiVersion: '1.0',
          description: label,
          driver: 'pty',
          defaultCommand: 'sh'
        }),
        'utf8'
      )
    }

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({ registry, agentsDir: root })
    const snap = await manager.snapshot(true)

    expect(existsSync(outsideMarker)).toBe(false)
    const claudeCatalog = snap.catalog.find((c) => c.kind === 'claude')
    expect(claudeCatalog).toMatchObject({
      kind: 'claude',
      source: 'plugin',
      version: '9.9.9'
    })
    expect(registry.getAdapter('dup-agent')?.manifest.displayName).toBe('First Winner')

    const rejectedIds = snap.rejected.map((r) => `${r.id ?? path.basename(r.pluginDir)}:${r.reason}`)
    expect(rejectedIds).toEqual([
      'traversal-agent:invalid_manifest',
      '03-symlink-escape:invalid_manifest',
      'dup-agent:invalid_manifest'
    ])

    // Uninstall removes the plugin
    const restored = await manager.uninstall('claude', true)
    expect(restored.ok).toBe(true)
    if (restored.ok) {
      const restoredClaude = restored.value.catalog.find((c) => c.kind === 'claude')
      expect(restoredClaude).toBeUndefined()
    }
    expect(registry.unregister('claude')).toBe(false)
  })

  it('supports zero-code acp & pty drivers, automatic mtimeMs discovery, ESM cache-busted hot reload, and linked folders', async () => {
    const root = await makeTempDir('hb-p013-hot-')
    const agentsDir = path.join(root, 'agents')
    const linksFile = path.join(root, 'agent-links.json')
    const externalDevDir = await makeTempDir('hb-p013-ext-dev-')
    await mkdir(agentsDir, { recursive: true })

    // Zero-code ACP & PTY folders inside managed agentsDir
    const acpDir = path.join(agentsDir, 'opencode-acp')
    await mkdir(acpDir, { recursive: true })
    await writeFile(
      path.join(acpDir, 'adapter.json'),
      JSON.stringify({
        id: 'opencode-acp',
        displayName: 'OpenCode ACP',
        version: '0.2.0',
        adapterApiVersion: '1.0',
        description: 'Zero-code ACP agent',
        driver: 'acp',
        defaultCommand: 'opencode-nonexistent-bin',
        defaultArgs: ['acp'],
        installHint: 'brew install opencode'
      }),
      'utf8'
    )

    const ptyDir = path.join(agentsDir, 'aider-pty')
    await mkdir(ptyDir, { recursive: true })
    await writeFile(
      path.join(ptyDir, 'adapter.json'),
      JSON.stringify({
        id: 'aider-pty',
        displayName: 'Aider Terminal',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'Zero-code PTY agent',
        driver: 'pty',
        defaultCommand: 'sh',
        defaultArgs: ['-i']
      }),
      'utf8'
    )

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir,
      linksFilePath: linksFile,
      importModule: nativeEsmImport
    })

    const initialCatalog = await registry.catalog()
    const acpEntry = initialCatalog.find((c) => c.kind === 'opencode-acp')
    expect(acpEntry).toMatchObject({
      kind: 'opencode-acp',
      driver: 'acp',
      supportsStructured: true,
      supportsPty: true,
      installed: false,
      installHint: 'brew install opencode'
    })
    const ptyEntry = initialCatalog.find((c) => c.kind === 'aider-pty')
    expect(ptyEntry).toMatchObject({
      kind: 'aider-pty',
      driver: 'pty',
      supportsStructured: false,
      supportsPty: true,
      defaultArgs: ['-i'],
      installed: true
    })

    // External dev folder with custom index.mjs linked via installLink + ESM hot reload on edit
    await writeFile(
      path.join(externalDevDir, 'adapter.json'),
      JSON.stringify({
        id: 'hot-dev-agent',
        displayName: 'Hot Dev Agent',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'External linked dev adapter',
        driver: 'custom',
        entry: './index.mjs',
        defaultCommand: 'sh',
        modelInput: 'catalog'
      }),
      'utf8'
    )
    const entryFile = path.join(externalDevDir, 'index.mjs')
    const writeModelVersion = async (modelName: string, bumpSec: number) => {
      await writeFile(
        entryFile,
        `export function createAdapter() {
          return {
            async listModels() { return [{ name: ${JSON.stringify(modelName)}, levels: [] }] },
            async spawnStructured() { throw new Error('unused') }
          }
        }\n`,
        'utf8'
      )
      const t = new Date(Date.now() + bumpSec * 2000)
      await utimes(entryFile, t, t)
    }

    await writeModelVersion('model-v1', 1)
    const linkRes = await manager.installLink(externalDevDir, true)
    expect(linkRes.ok).toBe(true)
    expect((await readModelOptions(registry, 'hot-dev-agent'))[0]?.models).toEqual([
      { name: 'model-v1', levels: [] }
    ])

    // Edit index.mjs in-place -> automatic content/mtime discovery busts Node ESM cache!
    await writeModelVersion('model-v2', 5)
    expect((await readModelOptions(registry, 'hot-dev-agent'))[0]?.models).toEqual([
      { name: 'model-v2', levels: [] }
    ])

    // Unlink external folder: removed from registry, but external source files remain untouched!
    const unlinked = await manager.uninstall('hot-dev-agent', true)
    expect(unlinked.ok).toBe(true)
    expect(registry.getAdapter('hot-dev-agent')).toBeUndefined()
    expect(existsSync(path.join(externalDevDir, 'adapter.json'))).toBe(true)

    // Remove managed folder: deleted from agentsDir and unregistered
    const removedManaged = await manager.uninstall('aider-pty', true)
    expect(removedManaged.ok).toBe(true)
    expect(registry.getAdapter('aider-pty')).toBeUndefined()
    expect(existsSync(ptyDir)).toBe(false)
  })

  it('synthesizes fallback turn.started with clientMessageId when a custom plugin omits turn.started and deduplicates delayed plugin echo', async () => {
    const root = await makeTempDir('hb-p013-fallback-turn-')
    const pkgDir = path.join(root, 'minimal-plugin')
    await mkdir(pkgDir, { recursive: true })

    await writeFile(
      path.join(pkgDir, 'adapter.json'),
      JSON.stringify({
        id: 'minimal-plugin',
        displayName: 'Minimal Plugin',
        version: '1.0.0',
        adapterApiVersion: '1.0',
        minHarborVersion: '0.1.0',
        description: 'Omits turn.started on sendTurn',
        driver: 'custom',
        entry: './index.mjs',
        defaultCommand: 'sh',
        supportsStructured: true,
        supportsPty: false
      }),
      'utf8'
    )

    await writeFile(
      path.join(pkgDir, 'index.mjs'),
      `
export function createAdapter() {
  return {
    async spawnStructured(options) {
      return {
        ok: true,
        value: {
          async sendTurn(prompt) {
            setTimeout(() => {
              options.onEvent({ type: 'turn.started', turnId: 'late-plugin-turn', userPrompt: prompt })
              options.onEvent({ type: 'assistant.delta', turnId: 'late-plugin-turn', text: 'reply:' + prompt })
              options.onEvent({ type: 'turn.finished', turnId: 'late-plugin-turn', outcome: 'completed' })
            }, 10)
            return { ok: true, value: undefined }
          },
          async dispose() {}
        }
      }
    }
  }
}
`,
      'utf8'
    )

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir: root,
      linksFilePath: path.join(root, 'agent-links.json'),
      importModule: nativeEsmImport
    })
    const snap = await manager.snapshot(true)
    expect(snap.rejected).toEqual([])
    const adapter = registry.getAdapter('minimal-plugin')!
    const spawned = await adapter.spawnStructured({
      sessionId: 'sess-min-1',
      workspaceId: 'ws-1',
      cwd: root
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return

    const events: Array<{ type: string; turnId?: string; clientMessageId?: string }> = []
    spawned.value.onEvent((ev: unknown) => events.push(ev as (typeof events)[number]))

    const sendRes = await spawned.value.sendTurn('hello plugin', {
      clientMessageId: 'cm-plugin-1'
    })
    expect(sendRes.ok).toBe(true)

    // Fallback turn.started emitted synchronously before sendTurn returned
    expect(events[0]).toMatchObject({
      type: 'turn.started',
      userPrompt: 'hello plugin',
      clientMessageId: 'cm-plugin-1'
    })

    expect(events[0]!.turnId).toBeTruthy()
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: 'turn.finished', turnId: events[0]!.turnId
    })))
    // Delayed turn.started from plugin was deduplicated and aliased to host turnId!
    const startedEvents = events.filter((e) => e.type === 'turn.started')
    expect(startedEvents).toHaveLength(1)
    const hostTurnId = startedEvents[0]!.turnId
    expect(events.find((e) => e.type === 'message.delta')?.turnId).toBe(hostTurnId)
    expect(events.find((e) => e.type === 'turn.finished')?.turnId).toBe(hostTurnId)
    await spawned.value.stop()
  })

  it('CI-1 regression: single-level /tmp/<dir> agentsDir falls back to <agentsDir>/.plugin-data instead of escaping ../../ to /data', async () => {
    const singleLevelTmp = `/tmp/hb-ci1-single-${randomUUID()}`
    tempDirs.push(singleLevelTmp)
    const pkgDir = path.join(singleLevelTmp, 'linux-tmp-agent')
    await mkdir(pkgDir, { recursive: true, mode: 0o700 })

    expect(resolveDefaultPluginDataRootDir('/tmp/hb-single-dir')).toBe(
      path.join(path.resolve('/tmp/hb-single-dir'), '.plugin-data')
    )
    expect(resolveDefaultPluginDataRootDir('/home/dev/.harbor/config/agents')).toBe(
      path.resolve('/home/dev/.harbor/data/plugins')
    )

    await writeFile(
      path.join(pkgDir, 'adapter.json'),
      JSON.stringify({
        id: 'linux-tmp-agent',
        displayName: 'Linux Tmp Agent',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'Verifies single-level /tmp dataDir containment',
        driver: 'custom',
        entry: './index.mjs',
        defaultCommand: 'sh'
      }),
      { mode: 0o600 }
    )
    await writeFile(
      path.join(pkgDir, 'index.mjs'),
      `
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
export function createAdapter(ctx) {
  writeFileSync(join(ctx.dataDir, 'probe.txt'), ctx.dataDir, 'utf8')
  return {
    async spawnStructured() {
      return { ok: false, error: { code: 'UNAVAILABLE', message: 'stub' } }
    }
  }
}
`,
      { mode: 0o600 }
    )

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir: singleLevelTmp,
      linksFilePath: path.join(singleLevelTmp, 'agent-links.json'),
      importModule: nativeEsmImport
    })

    expect(manager.dataRootDir).toBe(path.join(path.resolve(singleLevelTmp), '.plugin-data'))
    const snap1 = await manager.snapshot(true)
    expect(snap1.rejected).toEqual([])
    expect(
      existsSync(path.join(singleLevelTmp, '.plugin-data', 'linux-tmp-agent', 'probe.txt'))
    ).toBe(true)

    // Subsequent rescan skips hidden `.plugin-data` directory without rejecting it
    const snap2 = await manager.reloadSnapshot(true)
    expect(snap2.rejected).toEqual([])
    expect(snap2.catalog.some((c) => c.kind === 'linux-tmp-agent')).toBe(true)
    expect(await manager.reloadExisting()).toMatchObject({ ok: true, value: { canManageLocal: false } })
    await writeFile(path.join(singleLevelTmp, 'new-plugin.mjs'), 'throw Error("unexpected import")')
    expect(await manager.reloadExisting()).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
  })

  it('P1-1: preserves untouched plugin A generation & instance when installing/updating plugin B, and reloads --link plugin on same-version helper edit', async () => {
    const root = await makeTempDir('hb-p11-isolation-')
    const agentsDir = path.join(root, 'config', 'agents')
    const linksFile = path.join(root, 'config', 'agent-links.json')
    const linkedADir = await makeTempDir('hb-p11-link-a-')
    const linkedBDir = await makeTempDir('hb-p11-link-b-')
    await mkdir(agentsDir, { recursive: true, mode: 0o700 })

    let loadCountA = 0
    const writePluginA = async (helperLabel: string) => {
      await writeFile(
        path.join(linkedADir, 'adapter.json'),
        JSON.stringify({
          id: 'plugin-a',
          displayName: 'Plugin A',
          version: '0.1.0',
          adapterApiVersion: '1.0',
          description: 'Linked plugin A',
          driver: 'custom',
          entry: './index.mjs',
          defaultCommand: 'sh',
          modelInput: 'catalog'
        }),
        { mode: 0o600 }
      )
      await writeFile(
        path.join(linkedADir, 'helper.txt'),
        helperLabel,
        { mode: 0o600 }
      )
      await writeFile(
        path.join(linkedADir, 'index.mjs'),
        `
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
export function createAdapter(ctx) {
  const tag = readFileSync(join(ctx.pluginDir, 'helper.txt'), 'utf8').trim()
  return {
    async listModels() { return [{ name: 'a-' + tag, levels: [] }] },
    async spawnStructured() { throw new Error('unused') }
  }
}
`,
        { mode: 0o600 }
      )
    }

    const writePluginB = async (ver: string) => {
      await writeFile(
        path.join(linkedBDir, 'adapter.json'),
        JSON.stringify({
          id: 'plugin-b',
          displayName: 'Plugin B',
          version: ver,
          adapterApiVersion: '1.0',
          description: 'Linked plugin B',
          driver: 'pty',
          defaultCommand: 'sh'
        }),
        { mode: 0o600 }
      )
    }

    await writePluginA('v1')
    await writePluginB('0.1.0')

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir,
      linksFilePath: linksFile,
      importModule: async (url) => {
        if (url.includes(path.basename(linkedADir))) {
          loadCountA += 1
        }
        return nativeEsmImport(url)
      }
    })

    const resA = await manager.installLink(linkedADir, true)
    expect(resA.ok).toBe(true)
    const genAInitial = registry.getGeneration!('plugin-a')
    const instanceAInitial = registry.getAdapter('plugin-a')
    expect(loadCountA).toBe(1)

    // Install unrelated plugin B -> plugin A MUST NOT be re-imported or generation-bumped!
    const resB = await manager.installLink(linkedBDir, true)
    expect(resB.ok).toBe(true)
    expect(registry.getGeneration!('plugin-a')).toBe(genAInitial)
    expect(registry.getAdapter('plugin-a')).toBe(instanceAInitial)
    expect(loadCountA).toBe(1)

    // Update plugin B & uninstall plugin B -> plugin A STILL untouched!
    await writePluginB('0.2.0')
    await manager.snapshot(true)
    expect(registry.getGeneration!('plugin-a')).toBe(genAInitial)
    expect(loadCountA).toBe(1)

    // Now edit ONLY helper.txt inside --link plugin A WITHOUT changing version ("0.1.0")!
    await writeFile(path.join(linkedADir, 'helper.txt'), 'v2-same-semver', { mode: 0o600 })
    const genBBefore = registry.getGeneration!('plugin-b')
    await manager.snapshot(true)

    expect(loadCountA).toBe(2)
    expect(registry.getGeneration!('plugin-a')).toBe(genAInitial + 1)
    expect(registry.getGeneration!('plugin-b')).toBe(genBBefore)
    expect((await readModelOptions(registry, 'plugin-a'))[0]?.models).toEqual([
      { name: 'a-v2-same-semver', levels: [] }
    ])
  })

  it('P2-1 & P2-2: enforces strict manifest schema in validate/pack vs lenient runtime loading, ignores .git, and rejects node_modules symlinks consistently', async () => {
    const root = await makeTempDir('hb-p21-p22-')
    const pluginDir = path.join(root, 'strict-check-agent')
    await mkdir(path.join(pluginDir, '.git', 'hooks'), { recursive: true, mode: 0o700 })
    // Symlink inside .git is ignored by both CLI validate and Daemon loader
    const gitTarget = path.join(root, 'git-hook-sample')
    await writeFile(gitTarget, 'echo ok\n', { mode: 0o600 })
    await symlink(gitTarget, path.join(pluginDir, '.git', 'hooks', 'pre-commit'))

    // 1. Misspelled field (`suportsResume` instead of `supportsResume`) -> rejected by `validate` (.strict()), tolerated by runtime loader (.passthrough())
    await writeFile(
      path.join(pluginDir, 'adapter.json'),
      JSON.stringify({
        id: 'strict-check-agent',
        displayName: 'Strict Check Agent',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'Tests strict vs passthrough schema',
        driver: 'acp',
        defaultCommand: 'sh',
        suportsResume: true
      }),
      { mode: 0o600 }
    )

    const strictVal = await runAgentCommand({
      subcommand: 'validate',
      positionals: [pluginDir],
      flags: {},
      json: true
    })
    expect(strictVal.exitCode).toBe(1)
    expect(strictVal.error?.message).toContain('suportsResume')

    const runtimeLoad = await loadAgentPluginsFromDirectory(root)
    expect(runtimeLoad.loaded.map((a) => a.kind)).toEqual(['strict-check-agent'])
    // Normalized ACP defaults match between contracts normalizer and loader
    expect(runtimeLoad.loaded[0]?.manifest).toMatchObject({
      supportsResume: false,
      supportsInterrupt: true,
      supportsConfig: true
    })

    // Fix typo -> CLI validate passes (ignoring .git symlink) and matches normalized ACP defaults
    await writeFile(
      path.join(pluginDir, 'adapter.json'),
      JSON.stringify({
        id: 'strict-check-agent',
        displayName: 'Strict Check Agent',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'Tests strict vs passthrough schema',
        driver: 'acp',
        defaultCommand: 'sh'
      }),
      { mode: 0o600 }
    )
    const fixedVal = await runAgentCommand({
      subcommand: 'validate',
      positionals: [pluginDir],
      flags: {},
      json: true
    })
    expect(fixedVal.exitCode).toBe(0)
    expect(fixedVal.data).toMatchObject({
      valid: true,
      manifest: {
        supportsResume: false,
        supportsInterrupt: true,
        supportsConfig: true
      }
    })

    // 2. Add symlink inside node_modules -> BOTH CLI `validate` and Daemon `loadAgentPluginsFromDirectory` reject with `harbor agent pack` hint!
    await mkdir(path.join(pluginDir, 'node_modules', '.bin'), { recursive: true, mode: 0o700 })
    await symlink(gitTarget, path.join(pluginDir, 'node_modules', '.bin', 'tool-sym'))

    const valWithNmSymlink = await runAgentCommand({
      subcommand: 'validate',
      positionals: [pluginDir],
      flags: {},
      json: true
    })
    expect(valWithNmSymlink.exitCode).toBe(1)
    expect(valWithNmSymlink.error?.message).toContain('node_modules')
    expect(valWithNmSymlink.error?.message).toContain('harbor agent pack')

    const daemonWithNmSymlink = await loadAgentPluginsFromDirectory(root)
    expect(daemonWithNmSymlink.loaded).toHaveLength(0)
    expect(daemonWithNmSymlink.rejected[0]?.message).toContain('node_modules')
    expect(daemonWithNmSymlink.rejected[0]?.message).toContain('harbor agent pack')
  })

  it('preserves Harbor attachment metadata and sanitizes malformed plugin turn.started attachments so history validation never drops the turn', async () => {
    const { isSessionAgentEvent } = await import('@harbor/contracts')
    const root = await makeTempDir('hb-p013-att-sanitize-')
    const pkgDir = path.join(root, 'raw-att-plugin')
    await mkdir(pkgDir, { recursive: true })

    await writeFile(
      path.join(pkgDir, 'adapter.json'),
      JSON.stringify({
        id: 'raw-att-plugin',
        displayName: 'Raw Attachment Plugin',
        version: '1.0.0',
        adapterApiVersion: '1.0',
        minHarborVersion: '0.1.0',
        description: 'Echoes non-Harbor attachment objects on turn.started',
        driver: 'custom',
        entry: './index.mjs',
        defaultCommand: 'sh',
        supportsStructured: true,
        supportsPty: false
      }),
      'utf8'
    )

    await writeFile(
      path.join(pkgDir, 'index.mjs'),
      `
export function createAdapter() {
  return {
    async spawnStructured(options) {
      return {
        ok: true,
        value: {
          async sendTurn(prompt) {
            options.onEvent({
              type: 'turn.started',
              turnId: '   ',
              userPrompt: '',
              attachments: [{ type: 'image', path: '/tmp/raw-shot.png' }],
              workerNotice: { broken: true }
            })
            options.onEvent({ type: 'assistant.delta', text: 'got screenshot' })
            options.onEvent({ type: 'turn.finished', outcome: 'completed' })
            return { ok: true, value: undefined }
          },
          async dispose() {}
        }
      }
    }
  }
}
`,
      'utf8'
    )

    const registry = createAgentRegistry()
    const manager = createAgentPluginManager({
      registry,
      agentsDir: root,
      linksFilePath: path.join(root, 'agent-links.json'),
      importModule: nativeEsmImport
    })
    await manager.snapshot(true)
    const adapter = registry.getAdapter('raw-att-plugin')!
    const spawned = await adapter.spawnStructured({
      sessionId: 'sess-raw-att-1',
      workspaceId: 'ws-1',
      cwd: root
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return

    const events: unknown[] = []
    spawned.value.onEvent((ev: unknown) => events.push(ev))

    const sendRes = await spawned.value.sendTurn('看下这张图', {
      clientMessageId: 'cm-shot-1',
      attachments: [
        {
          id: 'att_mobile_1',
          name: 'screenshot.png',
          mimeType: 'image/png',
          size: 4096,
          kind: 'image',
          path: '/tmp/screenshot.png'
        }
      ]
    })
    expect(sendRes.ok).toBe(true)

    const started = events.find(
      (e): e is Record<string, unknown> =>
        Boolean(e && typeof e === 'object' && (e as { type?: string }).type === 'turn.started')
    )
    expect(started).toEqual({
      type: 'turn.started',
      turnId: 'raw-att-plugin-turn-1',
      clientMessageId: 'cm-shot-1',
      userPrompt: '看下这张图',
      attachments: [
        {
          id: 'att_mobile_1',
          name: 'screenshot.png',
          mimeType: 'image/png',
          size: 4096,
          kind: 'image'
        }
      ]
    })
    expect(isSessionAgentEvent(started)).toBe(true)
    await spawned.value.stop()
  })
})
