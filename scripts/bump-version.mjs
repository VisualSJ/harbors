import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export const WORKSPACE_PACKAGES = Object.freeze([
  'contracts',
  'pty',
  'agent-adapters',
  'hub',
  'core',
  'server',
  'cli',
  'frontend'
])

export const BUILTIN_ADAPTER_MANIFESTS = Object.freeze([
  'agent-adapters/antigravity-adapter/adapter.json',
  'agent-adapters/codex-adapter/adapter.json',
  'agent-adapters/claude-adapter/adapter.json',
  'agent-adapters/acp-adapter/adapter.json',
  'agent-adapters/generic-pty-adapter/adapter.json'
])

export const SEMVER_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

const HARBOR_VERSION_CONST_RE = /export const HARBOR_VERSION = '([^']+)' as const/
const CLI_VERSION_CONST_RE = /const CLI_VERSION = '([^']+)'/

const AGENT_PLUGINS_PATH = 'contracts/wire/internal/agent-plugins.ts'
const RUN_CLI_PATH = 'cli/entry/internal/run-cli.ts'

export function isValidSemver(version) {
  return typeof version === 'string' && SEMVER_REGEX.test(version.trim())
}

export function readAllVersions(rootDir = process.cwd()) {
  const root = resolve(rootDir)
  const entries = []

  for (const rel of [
    'package.json',
    ...WORKSPACE_PACKAGES.map(pkg => `${pkg}/package.json`)
  ]) {
    const abs = join(root, rel)
    const pkg = JSON.parse(readFileSync(abs, 'utf8'))
    entries.push({ file: rel, version: pkg.version })
  }

  const agentPluginsSrc = readFileSync(join(root, AGENT_PLUGINS_PATH), 'utf8')
  const harborMatch = HARBOR_VERSION_CONST_RE.exec(agentPluginsSrc)
  entries.push({ file: AGENT_PLUGINS_PATH, version: harborMatch ? harborMatch[1] : null })

  const runCliSrc = readFileSync(join(root, RUN_CLI_PATH), 'utf8')
  const cliMatch = CLI_VERSION_CONST_RE.exec(runCliSrc)
  entries.push({ file: RUN_CLI_PATH, version: cliMatch ? cliMatch[1] : null })

  return entries
}

export function readBuiltinAdapterVersions(rootDir = process.cwd()) {
  const root = resolve(rootDir)
  const entries = []
  for (const rel of BUILTIN_ADAPTER_MANIFESTS) {
    const abs = join(root, rel)
    const manifest = JSON.parse(readFileSync(abs, 'utf8'))
    entries.push({ file: rel, version: manifest.version })
  }
  return entries
}

export function checkVersionsAligned(rootDir = process.cwd(), expectedVersion) {
  const entries = readAllVersions(rootDir)
  const adapterEntries = readBuiltinAdapterVersions(rootDir)
  const errors = []
  const target = expectedVersion ? expectedVersion.trim() : entries[0]?.version

  if (!isValidSemver(target)) {
    errors.push(`Invalid target semver version: ${String(target)}`)
  }

  for (const entry of entries) {
    if (!entry.version) {
      errors.push(`Missing version constant in ${entry.file}`)
    } else if (entry.version !== target) {
      errors.push(`Version mismatch in ${entry.file}: found "${entry.version}", expected "${target}"`)
    }
  }

  // Built-in agent adapters carry independent SemVer versions in adapter.json
  // so individual plugins can ship hot-update patches (e.g. 0.1.1) independently of host bumps.
  for (const adapterEntry of adapterEntries) {
    if (!adapterEntry.version) {
      errors.push(`Missing version field in ${adapterEntry.file}`)
    } else if (!isValidSemver(adapterEntry.version)) {
      errors.push(`Invalid semver version in ${adapterEntry.file}: found "${adapterEntry.version}"`)
    }
  }

  return { ok: errors.length === 0, version: target, entries, adapterEntries, errors }
}

export function bumpVersion(newVersion, rootDir = process.cwd()) {
  const clean = String(newVersion ?? '').trim().replace(/^v/, '')
  if (!isValidSemver(clean)) {
    throw new Error(`Invalid semver version "${newVersion}". Expected e.g. 0.2.0 or 0.2.0-rc.1`)
  }

  const root = resolve(rootDir)
  const updated = []

  for (const rel of [
    'package.json',
    ...WORKSPACE_PACKAGES.map(pkg => `${pkg}/package.json`)
  ]) {
    const abs = join(root, rel)
    const raw = readFileSync(abs, 'utf8')
    const pkg = JSON.parse(raw)
    if (pkg.version !== clean) {
      const next = raw.replace(
        /^(\s*"version"\s*:\s*")([^"]+)(")/m,
        `$1${clean}$3`
      )
      if (next === raw) {
        throw new Error(`Failed to update "version" field in ${rel}`)
      }
      writeFileSync(abs, next, 'utf8')
      updated.push(rel)
    }
  }

  const agentPluginsAbs = join(root, AGENT_PLUGINS_PATH)
  const agentPluginsSrc = readFileSync(agentPluginsAbs, 'utf8')
  if (!HARBOR_VERSION_CONST_RE.test(agentPluginsSrc)) {
    throw new Error(`Failed to locate HARBOR_VERSION constant in ${AGENT_PLUGINS_PATH}`)
  }
  const nextAgentPlugins = agentPluginsSrc.replace(
    HARBOR_VERSION_CONST_RE,
    `export const HARBOR_VERSION = '${clean}' as const`
  )
  if (nextAgentPlugins !== agentPluginsSrc) {
    writeFileSync(agentPluginsAbs, nextAgentPlugins, 'utf8')
    updated.push(AGENT_PLUGINS_PATH)
  }

  const runCliAbs = join(root, RUN_CLI_PATH)
  const runCliSrc = readFileSync(runCliAbs, 'utf8')
  if (!CLI_VERSION_CONST_RE.test(runCliSrc)) {
    throw new Error(`Failed to locate CLI_VERSION constant in ${RUN_CLI_PATH}`)
  }
  const nextRunCli = runCliSrc.replace(
    CLI_VERSION_CONST_RE,
    `const CLI_VERSION = '${clean}'`
  )
  if (nextRunCli !== runCliSrc) {
    writeFileSync(runCliAbs, nextRunCli, 'utf8')
    updated.push(RUN_CLI_PATH)
  }

  return { version: clean, updated }
}

function runCli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      check: { type: 'boolean' },
      expect: { type: 'string' },
      root: { type: 'string' }
    }
  })

  const rootDir = resolve(values.root ?? process.cwd())

  if (values.check || values.expect) {
    const expected = values.expect ? values.expect.trim().replace(/^v/, '') : undefined
    const res = checkVersionsAligned(rootDir, expected)
    if (!res.ok) {
      console.error('[bump-version] FAILED:')
      for (const err of res.errors) console.error(`  - ${err}`)
      process.exitCode = 1
      return
    }
    console.log(`[bump-version] OK: all ${res.entries.length} version locations aligned at ${res.version}`)
    return
  }

  const target = positionals[0]
  if (!target) {
    throw new Error('Usage: node scripts/bump-version.mjs <x.y.z> | --check [--expect <x.y.z>]')
  }

  const result = bumpVersion(target, rootDir)
  console.log(
    `[bump-version] Updated version to ${result.version} (${result.updated.length} file(s) changed)`
  )
}

function isExecutedDirectly() {
  const entryArg = process.argv[1]
  if (!entryArg) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entryArg)
  } catch {
    return false
  }
}

if (isExecutedDirectly()) {
  try {
    runCli()
  } catch (err) {
    console.error(`[bump-version] ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}
