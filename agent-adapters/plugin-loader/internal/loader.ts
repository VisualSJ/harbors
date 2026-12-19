import { constants as fsConstants } from 'node:fs'
import { access, readdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createHarborError,
  err,
  ok,
  type AgentAdapterManifest,
  type AgentAdapterPlugin,
  type IAgentAdapter,
  type Result
} from '@harbor/contracts'

export interface AgentPluginLoadError {
  readonly file: string
  readonly message: string
}

export interface AgentPluginLoadResult {
  readonly loaded: readonly IAgentAdapter[]
  readonly errors: readonly AgentPluginLoadError[]
}

const TEST_FILE_PATTERN = /\.test\.[cm]?js$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    const info = await stat(candidatePath)
    if (!info.isFile()) {
      return false
    }
    await access(candidatePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function getSearchDirectories(env?: NodeJS.ProcessEnv): readonly string[] {
  const sourceEnv = env ?? process.env
  const pathRaw = sourceEnv.PATH ?? sourceEnv.Path ?? ''
  const rawDirs = pathRaw.split(path.delimiter).filter((dir) => dir.trim().length > 0)

  const fallbackDirs = [
    path.join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]

  const seen = new Set<string>()
  const result: string[] = []
  for (const dir of [...rawDirs, ...fallbackDirs]) {
    const normalized = path.resolve(dir)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}

export async function probeExecutableOnPath(
  command: string,
  env?: NodeJS.ProcessEnv
): Promise<string | null> {
  const trimmed = command.trim()
  if (trimmed.length === 0) {
    return null
  }

  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    const resolved = path.resolve(trimmed)
    return (await isExecutableFile(resolved)) ? resolved : null
  }

  const dirs = getSearchDirectories(env)
  for (const dir of dirs) {
    const candidate = path.join(dir, trimmed)
    if (await isExecutableFile(candidate)) {
      return candidate
    }
  }

  return null
}

export function validateAgentPlugin(
  candidate: unknown,
  sourcePath: string
): Result<AgentAdapterPlugin> {
  if (!isRecord(candidate)) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): expected an exported plugin object`
      )
    )
  }

  if (candidate.apiVersion !== 1) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): unsupported apiVersion (expected 1)`
      )
    )
  }

  if (!isRecord(candidate.manifest)) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): missing manifest object`
      )
    )
  }

  const m = candidate.manifest
  if (!isNonEmptyString(m.kind)) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.kind must be a non-empty string`
      )
    )
  }
  if (!isNonEmptyString(m.displayName)) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.displayName must be a non-empty string`
      )
    )
  }
  if (typeof m.description !== 'string' || m.description.trim().length === 0) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.description must be a non-empty string`
      )
    )
  }
  if (!isNonEmptyString(m.defaultCommand)) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.defaultCommand must be a non-empty string`
      )
    )
  }
  if (typeof m.supportsStructured !== 'boolean') {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.supportsStructured must be a boolean`
      )
    )
  }
  if (typeof m.supportsPty !== 'boolean') {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.supportsPty must be a boolean`
      )
    )
  }
  if (m.installHint !== undefined && typeof m.installHint !== 'string') {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.installHint must be a string when provided`
      )
    )
  }
  if (m.homepage !== undefined && typeof m.homepage !== 'string') {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.homepage must be a string when provided`
      )
    )
  }
  if (m.supportsQuota !== undefined && typeof m.supportsQuota !== 'boolean') {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.supportsQuota must be a boolean when provided`
      )
    )
  }
  if (
    m.quotaMode !== undefined &&
    m.quotaMode !== 'active' &&
    m.quotaMode !== 'passive' &&
    m.quotaMode !== 'both'
  ) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.quotaMode must be 'active', 'passive', or 'both' when provided`
      )
    )
  }

  if (typeof candidate.createAdapter !== 'function') {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): createAdapter must be a function`
      )
    )
  }

  return ok(candidate as unknown as AgentAdapterPlugin)
}

function stampPluginAdapter(
  plugin: AgentAdapterPlugin,
  rawAdapter: IAgentAdapter
): IAgentAdapter {
  const kind = isNonEmptyString(rawAdapter.kind) ? rawAdapter.kind : plugin.manifest.kind
  const supportsStructured =
    typeof rawAdapter.supportsStructured === 'boolean'
      ? rawAdapter.supportsStructured
      : plugin.manifest.supportsStructured

  const manifest: AgentAdapterManifest = {
    ...plugin.manifest,
    ...(isRecord(rawAdapter.manifest) ? rawAdapter.manifest : {}),
    kind,
    supportsStructured,
    source: 'plugin'
  }

  return {
    kind,
    supportsStructured,
    manifest,
    listModels: typeof rawAdapter.listModels === 'function' ? () => rawAdapter.listModels!() : undefined,
    resolveBinary: typeof rawAdapter.resolveBinary === 'function' ? (env) => rawAdapter.resolveBinary!(env) : undefined,
    getQuota: typeof rawAdapter.getQuota === 'function' ? (options) => rawAdapter.getQuota!(options) : undefined,
    listExternalSessions: typeof rawAdapter.listExternalSessions === 'function'
      ? (options) => rawAdapter.listExternalSessions!(options)
      : undefined,
    attachStructured: typeof rawAdapter.attachStructured === 'function'
      ? (options) => rawAdapter.attachStructured!(options)
      : undefined,
    spawnStructured: (options) => rawAdapter.spawnStructured(options)
  }
}

async function importPluginFile(filePath: string): Promise<Record<string, unknown>> {
  const moduleUrl = pathToFileURL(filePath).href
  try {
    return (await import(moduleUrl)) as Record<string, unknown>
  } catch (importErr) {
    if (process.env.VITEST) {
      const requireFn = createRequire(import.meta.url)
      return requireFn(filePath) as Record<string, unknown>
    }
    throw importErr
  }
}

export async function loadAgentPluginsFromDirectory(
  pluginDir: string
): Promise<AgentPluginLoadResult> {
  let entries
  try {
    entries = await readdir(pluginDir, { withFileTypes: true })
  } catch (cause) {
    const errObj = cause as NodeJS.ErrnoException
    if (errObj.code === 'ENOENT' || errObj.code === 'ENOTDIR') {
      return { loaded: [], errors: [] }
    }
    const message = cause instanceof Error ? cause.message : String(cause)
    return {
      loaded: [],
      errors: [{ file: pluginDir, message: `Failed to read plugin directory: ${message}` }]
    }
  }

  const candidateFiles = entries
    .filter((entry) => {
      if (!entry.isFile() && !entry.isSymbolicLink()) return false
      if (entry.name.startsWith('.')) return false
      if (!entry.name.endsWith('.mjs') && !entry.name.endsWith('.js')) return false
      if (TEST_FILE_PATTERN.test(entry.name)) return false
      return true
    })
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))

  const loaded: IAgentAdapter[] = []
  const errors: AgentPluginLoadError[] = []

  for (const fileName of candidateFiles) {
    const filePath = path.join(pluginDir, fileName)
    try {
      const mod = await importPluginFile(filePath)
      const exported = mod.default ?? mod.plugin
      const validated = validateAgentPlugin(exported, filePath)
      if (!validated.ok) {
        errors.push({ file: filePath, message: validated.error.message })
        continue
      }

      const rawAdapter = validated.value.createAdapter()
      if (!isRecord(rawAdapter) || typeof rawAdapter.spawnStructured !== 'function') {
        errors.push({
          file: filePath,
          message: `Invalid agent plugin (${filePath}): createAdapter() must return an IAgentAdapter with spawnStructured()`
        })
        continue
      }

      loaded.push(stampPluginAdapter(validated.value, rawAdapter as unknown as IAgentAdapter))
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      errors.push({
        file: filePath,
        message: `Failed to load agent plugin (${filePath}): ${message}`
      })
    }
  }

  return { loaded, errors }
}
