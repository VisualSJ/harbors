import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import {
  access,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ADAPTER_API_VERSION,
  AgentCliCompatibilitySchema,
  AgentPluginManifestJsonSchema,
  createHarborError,
  err,
  evaluateAdapterCompatibility,
  HARBOR_VERSION,
  isValidAdapterId,
  MIN_SUPPORTED_ADAPTER_API_MAJOR,
  normalizePluginManifestJson,
  ok,
  type AgentAdapterManifest,
  type AgentAdapterPlugin,
  type AgentKind,
  type AgentPluginDiagnostic,
  type AgentPluginSource,
  type IAgentAdapter,
  type Result
} from '@harbor/contracts'
import {
  createAdapterHostContext,
  createJsonlLineReader,
  isRecord,
  sanitizePluginAgentEvent,
  wrapCustomPluginAdapter
} from './host-context.js'

export { createJsonlLineReader, sanitizePluginAgentEvent }

export interface AgentPluginLoadError {
  readonly file: string
  readonly message: string
}

export interface AgentPluginLoadResult {
  readonly loaded: readonly IAgentAdapter[]
  readonly errors: readonly AgentPluginLoadError[]
  readonly rejected: readonly AgentPluginDiagnostic[]
  readonly fingerprints?: ReadonlyMap<AgentKind, string>
  readonly dirsByKind?: ReadonlyMap<AgentKind, string>
}

export interface AgentPluginDriverFactories {
  readonly createAcp?: (manifest: AgentAdapterManifest) => IAgentAdapter
  readonly createPty?: (manifest: AgentAdapterManifest) => IAgentAdapter
}

export interface ReusablePluginAdapterEntry {
  readonly fingerprint: string
  readonly adapter: IAgentAdapter
}

export interface LoadAgentPluginsOptions {
  readonly linkedDirs?: readonly string[]
  readonly linksFilePath?: string
  readonly dataRootDir?: string
  readonly pluginDataRootDir?: string
  readonly hostApiVersion?: string
  readonly minSupportedMajor?: number
  readonly harborVersion?: string
  readonly reloadGen?: number
  readonly drivers?: AgentPluginDriverFactories
  readonly reusableAdaptersByDir?: ReadonlyMap<string, ReusablePluginAdapterEntry>
  readonly importModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
  readonly onLog?: (level: 'info' | 'warn' | 'error', pluginId: string, message: string) => void
}

export type ValidatePluginFolderResult =
  | {
      readonly ok: true
      readonly manifest: AgentAdapterManifest
      readonly adapter: IAgentAdapter
    }
  | {
      readonly ok: false
      readonly diagnostic: AgentPluginDiagnostic
    }

const TEST_FILE_PATTERN = /\.test\.[cm]?js$/i
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_PLUGIN_TREE_ENTRIES = 2048
const MAX_PLUGIN_TREE_DEPTH = 16
const MAX_FINGERPRINT_HASH_BYTES = 4 * 1024 * 1024

export async function computeFileSha256(filePath: string): Promise<string> {
  const bytes = await readFile(filePath)
  return createHash('sha256').update(bytes).digest('hex')
}

function checkPosixOwnerAndWriteBits(
  targetPath: string,
  info: import('node:fs').Stats,
  label: string
): string | null {
  if (process.platform === 'win32') return null
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && info.uid !== uid) {
    return `未加载：${label}属主 UID 不匹配（uid=${info.uid}, expected=${uid}）：${targetPath}`
  }
  if ((info.mode & 0o022) !== 0) {
    return `未加载：${label}存在 group/world 写权限（mode=0o${(info.mode & 0o777).toString(8)}）：${targetPath}`
  }
  return null
}

/**
 * Recursively verifies the entire plugin directory tree via `lstat`:
 * 1. Ignores `.git` metadata directories uniformly with `harbor agent validate`;
 * 2. Forbids symlinks anywhere in the directory tree (giving an actionable `harbor agent pack` hint
 *    when symlinks are inside `node_modules`);
 * 3. Enforces POSIX `uid === process.getuid()` and no `0o022` group/world write bits on every directory and file;
 * 4. Rejects special files (FIFOs, sockets, device nodes).
 */
async function assertSafePluginTree(
  resolvedDir: string,
  manifestPath: string
): Promise<string | null> {
  const rootLst = await lstat(resolvedDir)
  if (rootLst.isSymbolicLink()) {
    return `未加载：插件目录禁止为软链接：${resolvedDir}`
  }
  if (!rootLst.isDirectory()) {
    return `未加载：插件路径不是普通目录：${resolvedDir}`
  }
  const rootPermErr = checkPosixOwnerAndWriteBits(resolvedDir, rootLst, '插件目录')
  if (rootPermErr) return rootPermErr

  const manifestLst = await lstat(manifestPath)
  if (manifestLst.isSymbolicLink()) {
    return `未加载：adapter.json 禁止为软链接：${manifestPath}`
  }
  if (!manifestLst.isFile()) {
    return '未加载：清单配置无效（adapter.json 不是普通文件）'
  }
  const manifestPermErr = checkPosixOwnerAndWriteBits(manifestPath, manifestLst, 'adapter.json ')
  if (manifestPermErr) return manifestPermErr

  let visited = 0
  const walk = async (
    dirPath: string,
    depth: number,
    inNodeModules: boolean
  ): Promise<string | null> => {
    if (depth > MAX_PLUGIN_TREE_DEPTH) {
      return `未加载：插件目录层级过深（超过 ${MAX_PLUGIN_TREE_DEPTH} 层）：${dirPath}`
    }
    const children = await readdir(dirPath)
    for (const childName of children) {
      if (childName === '.git') continue
      visited += 1
      if (visited > MAX_PLUGIN_TREE_ENTRIES) {
        return `未加载：插件目录文件数量超出安全上限（>${MAX_PLUGIN_TREE_ENTRIES}）：${resolvedDir}`
      }
      const childPath = path.join(dirPath, childName)
      const childInNodeModules = inNodeModules || childName === 'node_modules'
      const childLst = await lstat(childPath)
      if (childLst.isSymbolicLink()) {
        if (childInNodeModules) {
          return `未加载：插件目录 node_modules 内包含软链接（${childPath}）；请先执行 "harbor agent pack" 打包为单文件 .harbor-agent 后安装，勿直接加载含软链 node_modules 的目录`
        }
        return `未加载：插件目录内禁止包含软链接：${childPath}`
      }
      if (childLst.isDirectory()) {
        const permErr = checkPosixOwnerAndWriteBits(childPath, childLst, '插件子目录 ')
        if (permErr) return permErr
        const subErr = await walk(childPath, depth + 1, childInNodeModules)
        if (subErr) return subErr
      } else if (childLst.isFile()) {
        const permErr = checkPosixOwnerAndWriteBits(childPath, childLst, `插件文件 "${childName}" `)
        if (permErr) return permErr
      } else {
        return `未加载：插件目录内包含非常规特殊文件：${childPath}`
      }
    }
    return null
  }

  return walk(resolvedDir, 1, false)
}

/**
 * Resolves the root directory for per-plugin persistent `ctx.dataDir` (`<dataRootDir>/<pluginId>`).
 * - Uses `explicitRoot` when provided (`options.dataRootDir ?? options.pluginDataRootDir`);
 * - Otherwise derives `<harborHome>/data/plugins` ONLY when `agentsDir` matches `<harborHome>/config/agents`
 *   (and `<harborHome>` is not the filesystem root `/`, preventing `/data` escape on Linux `/tmp/<single-level>`);
 * - Otherwise safely falls back to `<agentsDir>/.plugin-data`.
 */
export function resolveDefaultPluginDataRootDir(
  agentsDir: string,
  explicitRoot?: string
): string {
  if (explicitRoot && explicitRoot.trim().length > 0) {
    return path.resolve(explicitRoot)
  }
  const resolvedAgentsDir = path.resolve(agentsDir)
  const parentDir = path.dirname(resolvedAgentsDir)
  const grandParentDir = path.dirname(parentDir)
  if (
    path.basename(resolvedAgentsDir) === 'agents' &&
    path.basename(parentDir) === 'config' &&
    grandParentDir !== path.parse(resolvedAgentsDir).root
  ) {
    return path.resolve(resolvedAgentsDir, '..', '..', 'data', 'plugins')
  }
  return path.join(resolvedAgentsDir, '.plugin-data')
}

function resolveStandaloneFolderDataRootDir(
  resolvedPluginDir: string,
  explicitRoot?: string
): string {
  if (explicitRoot && explicitRoot.trim().length > 0) {
    return path.resolve(explicitRoot)
  }
  const parent = path.dirname(resolvedPluginDir)
  const osTmp = path.resolve(tmpdir())
  if (
    parent === path.parse(resolvedPluginDir).root ||
    parent === '/tmp' ||
    parent === '/private/tmp' ||
    parent === '/var/tmp' ||
    parent === osTmp
  ) {
    return path.join(resolvedPluginDir, '.plugin-data')
  }
  return resolveDefaultPluginDataRootDir(parent)
}

async function ensurePluginDataDir(dataRootDir: string, pluginId: string): Promise<string> {
  const dataDir = path.join(path.resolve(dataRootDir), pluginId)
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await chmod(dataDir, 0o700).catch(() => {})
  }
  return dataDir
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function optionalTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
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

export async function readAgentLinksFile(linksFilePath: string): Promise<readonly string[]> {
  try {
    const raw = await readFile(linksFilePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const items = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.links)
        ? parsed.links
        : []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of items) {
      if (typeof item !== 'string' || item.trim().length === 0) continue
      const resolved = path.resolve(item.trim())
      if (!seen.has(resolved)) {
        seen.add(resolved)
        out.push(resolved)
      }
    }
    return out
  } catch {
    return []
  }
}

export async function writeAgentLinksFileAtomic(
  linksFilePath: string,
  dirs: readonly string[]
): Promise<void> {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const item of dirs) {
    if (typeof item !== 'string' || item.trim().length === 0) continue
    const resolved = path.resolve(item.trim())
    if (!seen.has(resolved)) {
      seen.add(resolved)
      normalized.push(resolved)
    }
  }

  const parentDir = path.dirname(linksFilePath)
  await mkdir(parentDir, { recursive: true, mode: 0o700 })
  const tempPath = path.join(parentDir, `.agent-links-${randomBytes(6).toString('hex')}.tmp`)
  const payload = `${JSON.stringify({ version: 1, links: normalized }, null, 2)}\n`
  try {
    await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600)
    }
    await rename(tempPath, linksFilePath)
  } catch (cause) {
    await unlink(tempPath).catch(() => {})
    throw cause
  }
}

async function statStamp(targetPath: string): Promise<string> {
  try {
    const lst = await lstat(targetPath)
    if (lst.isSymbolicLink()) {
      return `symlink:${Math.trunc(lst.mtimeMs)}:${lst.size}`
    }
    if (lst.isFile() && lst.size <= MAX_FINGERPRINT_HASH_BYTES) {
      const hash = await computeFileSha256(targetPath)
      return `${lst.mode}:${lst.uid}:${Math.trunc(lst.mtimeMs)}:${lst.size}:${hash}`
    }
    return `${lst.mode}:${lst.uid}:${Math.trunc(lst.mtimeMs)}:${lst.size}`
  } catch {
    return 'missing'
  }
}

/**
 * Computes a deterministic full-tree fingerprint for a single plugin directory
 * (or single-file `.mjs` plugin), covering every file's `mtimeMs:size`, POSIX mode/uid,
 * and SHA-256 content hash (skipping `.git`).
 */
export async function computeSinglePluginTreeFingerprint(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath)
  let rootLst: import('node:fs').Stats
  try {
    rootLst = await lstat(resolved)
  } catch {
    return `${resolved}|missing`
  }
  if (rootLst.isSymbolicLink()) {
    return `${resolved}|symlink:${Math.trunc(rootLst.mtimeMs)}`
  }
  if (rootLst.isFile()) {
    return `${resolved}|file:${await statStamp(resolved)}`
  }
  if (!rootLst.isDirectory()) {
    return `${resolved}|special:${rootLst.mode}`
  }

  const lines: string[] = [`root:${resolved}:${rootLst.mode}:${rootLst.uid}`]
  let visited = 0

  const walk = async (dirPath: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_PLUGIN_TREE_DEPTH) {
      lines.push(`depth-cap:${relPrefix}`)
      return
    }
    let children: string[]
    try {
      children = (await readdir(dirPath)).sort((a, b) => a.localeCompare(b))
    } catch {
      lines.push(`unreadable:${relPrefix}`)
      return
    }
    for (const childName of children) {
      if (childName === '.git') continue
      visited += 1
      if (visited > MAX_PLUGIN_TREE_ENTRIES) {
        lines.push('entries-cap')
        return
      }
      const childAbs = path.join(dirPath, childName)
      const childRel = relPrefix ? `${relPrefix}/${childName}` : childName
      let childLst: import('node:fs').Stats
      try {
        childLst = await lstat(childAbs)
      } catch {
        lines.push(`missing:${childRel}`)
        continue
      }
      if (childLst.isSymbolicLink()) {
        lines.push(`sym:${childRel}:${Math.trunc(childLst.mtimeMs)}:${childLst.size}`)
      } else if (childLst.isDirectory()) {
        lines.push(`dir:${childRel}:${childLst.mode}:${childLst.uid}`)
        await walk(childAbs, childRel, depth + 1)
      } else if (childLst.isFile()) {
        lines.push(`file:${childRel}:${await statStamp(childAbs)}`)
      } else {
        lines.push(`special:${childRel}:${childLst.mode}`)
      }
    }
  }

  await walk(resolved, '', 1)
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex')
}

export async function computeAgentPluginsFingerprint(
  agentsDir: string,
  linksFilePath?: string
): Promise<string> {
  const parts: string[] = []
  try {
    const rootLst = await lstat(agentsDir)
    parts.push(
      rootLst.isSymbolicLink() ? 'root:symlink' : `root:${rootLst.mode}:${rootLst.uid}`
    )
  } catch {
    parts.push('root:missing')
  }
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true })
    const sorted = [...entries]
      .filter((e) => !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of sorted) {
      const fullPath = path.join(agentsDir, entry.name)
      let isDir = entry.isDirectory()
      let isFile = entry.isFile()
      if (entry.isSymbolicLink()) {
        try {
          const targetStat = await stat(fullPath)
          isDir = targetStat.isDirectory()
          isFile = targetStat.isFile()
        } catch {
          parts.push(`broken:${entry.name}`)
          continue
        }
      }
      if (isDir) {
        parts.push(`dir:${entry.name}:${await computeSinglePluginTreeFingerprint(fullPath)}`)
      } else if (
        isFile &&
        (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) &&
        !TEST_FILE_PATTERN.test(entry.name)
      ) {
        parts.push(`file:${entry.name}:${await computeSinglePluginTreeFingerprint(fullPath)}`)
      }
    }
  } catch {
    parts.push('root-entries:none')
  }

  if (linksFilePath) {
    parts.push(`links-file:${await statStamp(linksFilePath)}`)
    const linked = await readAgentLinksFile(linksFilePath)
    for (const linkedDir of linked) {
      parts.push(`link:${linkedDir}:${await computeSinglePluginTreeFingerprint(linkedDir)}`)
    }
  }

  return parts.join('\n')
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

  if (candidate.apiVersion !== 1 && candidate.apiVersion !== '1.0') {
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
  if (
    m.effortLevels !== undefined &&
    (!Array.isArray(m.effortLevels) ||
      !m.effortLevels.every((item) => typeof item === 'string' && /^[a-z_]{1,32}$/.test(item)))
  ) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.effortLevels must be an array of lowercase effort tokens when provided`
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
  if (
    m.cliCompatibility !== undefined &&
    !AgentCliCompatibilitySchema.safeParse(m.cliCompatibility).success
  ) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `Invalid agent plugin (${sourcePath}): manifest.cliCompatibility is invalid`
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

function createFallbackDriverAdapter(manifest: AgentAdapterManifest): IAgentAdapter {
  return {
    kind: manifest.kind,
    supportsStructured: manifest.supportsStructured,
    manifest,
    async spawnStructured() {
      return err(
        createHarborError(
          'UNAVAILABLE',
          `Driver "${manifest.driver ?? 'pty'}" requires host driver factories or PTY mode.`
        )
      )
    }
  }
}

const CONTENT_HASHED_BUNDLE_RE = /^[0-9a-f]{64}\.mjs$/i
let cachedNativeImporter: ((moduleUrl: string) => Promise<Record<string, unknown>>) | undefined

function getNativeEsmImporter(): (moduleUrl: string) => Promise<Record<string, unknown>> {
  if (!cachedNativeImporter) {
    try {
      const req = createRequire(import.meta.url)
      const Mod = req('node:module') as {
        new (id: string): { _compile(code: string, filename: string): void; exports: unknown }
      }
      const helper = new Mod('harbor-plugin-esm-loader.cjs')
      helper._compile(
        'module.exports = (u) => import(u)',
        path.join(process.cwd(), 'harbor-plugin-esm-loader.cjs')
      )
      cachedNativeImporter = helper.exports as (
        moduleUrl: string
      ) => Promise<Record<string, unknown>>
    } catch {
      cachedNativeImporter = (u: string) => import(u) as Promise<Record<string, unknown>>
    }
  }
  return cachedNativeImporter
}

const defaultImportModule = (moduleUrl: string): Promise<Record<string, unknown>> =>
  getNativeEsmImporter()(moduleUrl)

async function importPluginFile(
  filePath: string,
  reloadGen = 0,
  importModule: (moduleUrl: string) => Promise<Record<string, unknown>> = defaultImportModule
): Promise<Record<string, unknown>> {
  const baseHref = pathToFileURL(filePath).href
  if (CONTENT_HASHED_BUNDLE_RE.test(path.basename(filePath))) {
    return importModule(baseHref)
  }
  let mtimeQuery = 0
  try {
    const info = await stat(filePath)
    mtimeQuery = Math.trunc(info.mtimeMs)
  } catch {
    // Keep 0 if stat unavailable
  }
  const moduleUrl = `${baseHref}?mtime=${mtimeQuery}&gen=${reloadGen}`
  return importModule(moduleUrl)
}

function summarizeStack(cause: unknown): string | undefined {
  if (!(cause instanceof Error) || !cause.stack) return undefined
  return cause.stack.split('\n').slice(0, 5).join('\n')
}

export async function validateAgentPluginFolder(
  pluginDir: string,
  options?: {
    readonly pluginSource?: AgentPluginSource
    readonly dataRootDir?: string
    readonly pluginDataRootDir?: string
    readonly seenIds?: ReadonlySet<string>
    readonly hostApiVersion?: string
    readonly minSupportedMajor?: number
    readonly harborVersion?: string
    readonly executeEntry?: boolean
    readonly reloadGen?: number
    readonly drivers?: AgentPluginDriverFactories
    readonly importModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
    readonly onLog?: (level: 'info' | 'warn' | 'error', pluginId: string, message: string) => void
  }
): Promise<ValidatePluginFolderResult> {
  const resolvedDir = path.resolve(pluginDir)
  const pluginSource: AgentPluginSource = options?.pluginSource ?? 'managed'
  const hostApiVersion = options?.hostApiVersion ?? ADAPTER_API_VERSION
  const minSupportedMajor = options?.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR
  const harborVersion = options?.harborVersion ?? HARBOR_VERSION
  const manifestPath = path.join(resolvedDir, 'adapter.json')

  let diagnosticMeta: Partial<AgentPluginDiagnostic> = {}
  const reject = (
    reason: AgentPluginDiagnostic['reason'],
    message: string,
    extra?: Partial<AgentPluginDiagnostic>
  ): ValidatePluginFolderResult => ({
    ok: false,
    diagnostic: {
      ...diagnosticMeta,
      pluginDir: resolvedDir,
      pluginSource,
      reason,
      message,
      ...extra
    }
  })

  let rawManifestText: string
  try {
    const treeSafetyErr = await assertSafePluginTree(resolvedDir, manifestPath)
    if (treeSafetyErr) {
      options?.onLog?.('error', path.basename(resolvedDir), treeSafetyErr)
      return reject('invalid_manifest', treeSafetyErr)
    }
    const info = await stat(manifestPath)
    if (!info.isFile()) {
      return reject('invalid_manifest', '未加载：清单配置无效（adapter.json 不是普通文件）')
    }
    if (info.size > MAX_MANIFEST_BYTES) {
      return reject('invalid_manifest', '未加载：清单配置无效（adapter.json 体积超出 256 KiB 上限）')
    }
    rawManifestText = await readFile(manifestPath, 'utf8')
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    return reject(
      'invalid_manifest',
      code === 'ENOENT'
        ? '未加载：清单配置无效（缺少 adapter.json 清单文件）'
        : `未加载：清单配置无效（无法读取 adapter.json：${cause instanceof Error ? cause.message : String(cause)}）`
    )
  }

  let rawJson: unknown
  try {
    rawJson = JSON.parse(rawManifestText)
  } catch (cause) {
    return reject(
      'invalid_manifest',
      `未加载：清单配置无效（adapter.json JSON 语法错误：${cause instanceof Error ? cause.message : String(cause)}）`
    )
  }

  const rawRec = isRecord(rawJson) ? rawJson : undefined
  const hintBase = {
    ...(optionalTrimmed(rawRec?.id) ? { id: optionalTrimmed(rawRec?.id)! } : {}),
    ...(optionalTrimmed(rawRec?.displayName) ? { displayName: optionalTrimmed(rawRec?.displayName)! } : {}),
    ...(optionalTrimmed(rawRec?.version) ? { version: optionalTrimmed(rawRec?.version)! } : {}),
    ...(optionalTrimmed(rawRec?.adapterApiVersion)
      ? { adapterApiVersion: optionalTrimmed(rawRec?.adapterApiVersion)! }
      : {}),
    ...(optionalTrimmed(rawRec?.minHarborVersion)
      ? { minHarborVersion: optionalTrimmed(rawRec?.minHarborVersion)! }
      : {}),
    ...(optionalTrimmed(rawRec?.upgradeHint) ? { upgradeHint: optionalTrimmed(rawRec?.upgradeHint)! } : {})
  }
  diagnosticMeta = hintBase

  const parsedManifest = AgentPluginManifestJsonSchema.safeParse(rawJson)
  if (!parsedManifest.success) {
    const issue = parsedManifest.error.issues[0]
    const fieldPath = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    return reject(
      'invalid_manifest',
      `未加载：清单配置无效（${fieldPath}${issue?.message ?? 'schema 校验失败'}）`
    )
  }

  const m = parsedManifest.data
  diagnosticMeta = {
    ...hintBase,
    id: m.id,
    displayName: m.displayName,
    version: m.version,
    adapterApiVersion: m.adapterApiVersion
  }

  if (!isValidAdapterId(m.id)) {
    return reject(
      'invalid_manifest',
      `未加载：清单配置无效（id "${m.id}" 须匹配 /^[a-z0-9][a-z0-9-_]{1,47}$/）`
    )
  }

  if (options?.seenIds?.has(m.id)) {
    return reject(
      'invalid_manifest',
      `未加载：清单配置无效（id "${m.id}" 与已加载的同名适配器冲突）`
    )
  }

  // Static pre-import bidirectional version compatibility check (zero JS execution on mismatch)
  const compat = evaluateAdapterCompatibility({
    adapterApiVersion: m.adapterApiVersion,
    minHarborVersion: m.minHarborVersion,
    hostApiVersion,
    minSupportedMajor,
    harborVersion
  })
  if (!compat.compatible) {
    return reject(compat.reason, compat.message)
  }

  const normalized = normalizePluginManifestJson(m, {
    pluginSource,
    pluginDir: resolvedDir
  })
  if (!normalized.ok) {
    return reject('invalid_manifest', normalized.message)
  }
  const { driver, supportsStructured, manifest } = normalized

  if (driver === 'acp') {
    const adapter = options?.drivers?.createAcp
      ? options.drivers.createAcp(manifest)
      : createFallbackDriverAdapter(manifest)
    return { ok: true, manifest, adapter }
  }

  if (driver === 'pty') {
    const adapter = options?.drivers?.createPty
      ? options.drivers.createPty(manifest)
      : createFallbackDriverAdapter(manifest)
    return { ok: true, manifest, adapter }
  }

  // driver === 'custom': verify entry containment strictly inside pluginDir BEFORE import()
  const entryRel = m.entry ?? './index.mjs'
  if (!/\.(?:mjs|js|cjs)$/i.test(entryRel)) {
    return reject(
      'invalid_manifest',
      `未加载：清单配置无效（entry "${entryRel}" 须为 .mjs 或 .js 模块文件）`
    )
  }

  let pluginRealDir: string
  try {
    pluginRealDir = await realpath(resolvedDir)
  } catch (cause) {
    return reject(
      'invalid_manifest',
      `未加载：清单配置无效（无法解析插件目录路径：${cause instanceof Error ? cause.message : String(cause)}）`
    )
  }

  const candidateEntry = path.resolve(pluginRealDir, entryRel)
  const containmentPrefix = pluginRealDir.endsWith(path.sep)
    ? pluginRealDir
    : pluginRealDir + path.sep
  if (!candidateEntry.startsWith(containmentPrefix)) {
    return reject(
      'invalid_manifest',
      `未加载：清单配置无效（entry "${entryRel}" 越出插件目录边界，禁止 .. 路径穿越）`
    )
  }

  let entryRealPath: string
  try {
    const entryLst = await lstat(candidateEntry)
    if (entryLst.isSymbolicLink()) {
      return reject('invalid_manifest', `未加载：入口文件 "${entryRel}" 禁止为软链接`)
    }
    if (!entryLst.isFile()) {
      return reject(
        'invalid_manifest',
        `未加载：清单配置无效（入口文件 "${entryRel}" 不是普通文件）`
      )
    }
    const entryPermErr = checkPosixOwnerAndWriteBits(
      candidateEntry,
      entryLst,
      `入口文件 "${entryRel}" `
    )
    if (entryPermErr) {
      options?.onLog?.('error', m.id, entryPermErr)
      return reject('invalid_manifest', entryPermErr)
    }
    entryRealPath = await realpath(candidateEntry)
  } catch {
    return reject('invalid_manifest', `未加载：清单配置无效（入口文件 "${entryRel}" 不存在）`)
  }

  if (!entryRealPath.startsWith(containmentPrefix)) {
    return reject(
      'invalid_manifest',
      `未加载：清单配置无效（入口文件 "${entryRel}" 软链接指向插件目录外部，已被安全拦截）`
    )
  }

  if (options?.executeEntry === false) {
    return {
      ok: true,
      manifest,
      adapter: createFallbackDriverAdapter(manifest)
    }
  }

  try {
    const dataRootDir = resolveStandaloneFolderDataRootDir(
      resolvedDir,
      options?.dataRootDir ?? options?.pluginDataRootDir
    )
    const dataDir = await ensurePluginDataDir(dataRootDir, m.id)

    const mod = await importPluginFile(entryRealPath, options?.reloadGen ?? 0, options?.importModule)
    const defaultExport = mod.default
    const createFn =
      typeof mod.createAdapter === 'function'
        ? mod.createAdapter
        : typeof defaultExport === 'function'
          ? defaultExport
          : isRecord(defaultExport) && typeof defaultExport.createAdapter === 'function'
            ? defaultExport.createAdapter.bind(defaultExport)
            : isRecord(mod.plugin) && typeof mod.plugin.createAdapter === 'function'
              ? mod.plugin.createAdapter.bind(mod.plugin)
              : null

    if (!createFn) {
      return reject('load_error', `未加载：入口模块 "${entryRel}" 未导出 createAdapter(ctx) 函数`)
    }

    const hostCtx = createAdapterHostContext({
      apiVersion: hostApiVersion,
      harborVersion,
      pluginDir: resolvedDir,
      dataDir,
      pluginId: m.id,
      onLog: options?.onLog
    })
    const rawAdapter = await Promise.resolve(
      (createFn as (ctx: typeof hostCtx) => unknown)(hostCtx)
    )
    if (
      !isRecord(rawAdapter) ||
      (supportsStructured && typeof rawAdapter.spawnStructured !== 'function')
    ) {
      return reject(
        'load_error',
        `未加载：createAdapter(ctx) 必须返回包含 spawnStructured(options) 的适配器对象`
      )
    }

    const wrapped = wrapCustomPluginAdapter(manifest, rawAdapter)
    return {
      ok: true,
      manifest: wrapped.manifest,
      adapter: wrapped
    }
  } catch (cause) {
    const errMessage = cause instanceof Error ? cause.message : String(cause)
    return reject('load_error', `未加载：插件初始化异常（${errMessage}）`, {
      detail: summarizeStack(cause)
    })
  }
}

export async function loadAgentPluginsFromDirectory(
  pluginDir: string,
  options?: LoadAgentPluginsOptions
): Promise<AgentPluginLoadResult> {
  const resolvedRoot = path.resolve(pluginDir)
  const effectiveDataRootDir = resolveDefaultPluginDataRootDir(
    resolvedRoot,
    options?.dataRootDir ?? options?.pluginDataRootDir
  )
  const hostApiVersion = options?.hostApiVersion ?? ADAPTER_API_VERSION
  const minSupportedMajor = options?.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR
  const harborVersion = options?.harborVersion ?? HARBOR_VERSION
  const reloadGen = options?.reloadGen ?? 0

  const loaded: IAgentAdapter[] = []
  const errors: AgentPluginLoadError[] = []
  const rejected: AgentPluginDiagnostic[] = []
  const fingerprints = new Map<AgentKind, string>()
  const dirsByKind = new Map<AgentKind, string>()
  const seenIds = new Set<string>()
  const scannedDirs = new Set<string>()

  const recordRejection = (diag: AgentPluginDiagnostic, fileForError?: string): void => {
    rejected.push(diag)
    errors.push({
      file: fileForError ?? diag.pluginDir,
      message: diag.message
    })
  }

  let entries: import('node:fs').Dirent[] = []
  try {
    const rootLst = await lstat(resolvedRoot)
    if (rootLst.isSymbolicLink()) {
      recordRejection({
        pluginDir: resolvedRoot,
        pluginSource: 'managed',
        reason: 'invalid_manifest',
        message: `未加载：受管插件根目录禁止为软链接：${resolvedRoot}`
      })
      return { loaded, errors, rejected, fingerprints, dirsByKind }
    }
    const rootPermErr = checkPosixOwnerAndWriteBits(resolvedRoot, rootLst, '受管插件根目录 ')
    if (rootPermErr) {
      options?.onLog?.('error', 'agents-root', rootPermErr)
      recordRejection({
        pluginDir: resolvedRoot,
        pluginSource: 'managed',
        reason: 'invalid_manifest',
        message: rootPermErr
      })
      return { loaded, errors, rejected, fingerprints, dirsByKind }
    }
    entries = await readdir(resolvedRoot, { withFileTypes: true })
  } catch (cause) {
    const errObj = cause as NodeJS.ErrnoException
    if (errObj.code !== 'ENOENT' && errObj.code !== 'ENOTDIR') {
      const message = cause instanceof Error ? cause.message : String(cause)
      errors.push({ file: resolvedRoot, message: `Failed to read plugin directory: ${message}` })
    }
  }

  const folderNames: string[] = []
  const singleFileNames: string[] = []

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const fullPath = path.join(resolvedRoot, entry.name)
    let isDir = entry.isDirectory()
    let isFile = entry.isFile()
    if (entry.isSymbolicLink()) {
      try {
        const targetInfo = await stat(fullPath)
        isDir = targetInfo.isDirectory()
        isFile = targetInfo.isFile()
      } catch {
        recordRejection({
          pluginDir: fullPath,
          pluginSource: 'managed',
          reason: 'invalid_manifest',
          message: `未加载：清单配置无效（软链接 "${entry.name}" 目标不存在）`
        })
        continue
      }
    }
    if (isDir) {
      folderNames.push(entry.name)
    } else if (
      isFile &&
      (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) &&
      !TEST_FILE_PATTERN.test(entry.name)
    ) {
      singleFileNames.push(entry.name)
    }
  }

  folderNames.sort((a, b) => a.localeCompare(b))
  singleFileNames.sort((a, b) => a.localeCompare(b))

  const tryReuseUnchangedAdapter = (
    targetPath: string,
    treeFp: string,
    pluginSource: AgentPluginSource
  ): boolean => {
    const reusable = options?.reusableAdaptersByDir?.get(targetPath)
    if (!reusable || reusable.fingerprint !== treeFp) {
      return false
    }
    const kind = reusable.adapter.kind
    if (seenIds.has(kind)) {
      recordRejection({
        id: kind,
        displayName: reusable.adapter.manifest.displayName,
        version: reusable.adapter.manifest.version,
        adapterApiVersion: reusable.adapter.manifest.adapterApiVersion,
        pluginDir: targetPath,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（id "${kind}" 与已加载的同名适配器冲突）`
      })
      return true
    }
    seenIds.add(kind)
    loaded.push(reusable.adapter)
    fingerprints.set(kind, treeFp)
    dirsByKind.set(kind, targetPath)
    return true
  }

  // 1. Managed folder packages (<agentsDir>/<id>/adapter.json)
  for (const folderName of folderNames) {
    const folderPath = path.resolve(resolvedRoot, folderName)
    scannedDirs.add(folderPath)
    const treeFp = await computeSinglePluginTreeFingerprint(folderPath)
    if (tryReuseUnchangedAdapter(folderPath, treeFp, 'managed')) {
      continue
    }
    const validated = await validateAgentPluginFolder(folderPath, {
      pluginSource: 'managed',
      dataRootDir: effectiveDataRootDir,
      seenIds,
      hostApiVersion,
      minSupportedMajor,
      harborVersion,
      reloadGen,
      drivers: options?.drivers,
      importModule: options?.importModule,
      onLog: options?.onLog
    })
    if (!validated.ok) {
      recordRejection(validated.diagnostic)
      continue
    }
    seenIds.add(validated.adapter.kind)
    loaded.push(validated.adapter)
    fingerprints.set(validated.adapter.kind, treeFp)
    dirsByKind.set(validated.adapter.kind, folderPath)
  }

  // 2. Backward-compatible single-file plugins (<agentsDir>/*.mjs | *.js)
  for (const fileName of singleFileNames) {
    const filePath = path.resolve(resolvedRoot, fileName)
    const stemId = fileName.replace(/\.(?:mjs|js)$/i, '')
    const migrationHint = `请迁移至目录型包 <agentsDir>/${stemId}/adapter.json 或 .harbor-agent 单文件包`
    const fileFp = await computeSinglePluginTreeFingerprint(filePath)
    if (tryReuseUnchangedAdapter(filePath, fileFp, 'single-file')) {
      continue
    }
    try {
      const fileLst = await lstat(filePath)
      if (fileLst.isSymbolicLink() || !fileLst.isFile()) {
        recordRejection(
          {
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'invalid_manifest',
            message: `未加载：单文件插件禁止为软链接或非常规文件（${fileName}）。${migrationHint}`
          },
          filePath
        )
        continue
      }
      const permErr = checkPosixOwnerAndWriteBits(filePath, fileLst, `单文件插件 "${fileName}" `)
      if (permErr) {
        options?.onLog?.('error', stemId, permErr)
        recordRejection(
          {
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'invalid_manifest',
            message: `${permErr}。${migrationHint}`
          },
          filePath
        )
        continue
      }

      options?.onLog?.('warn', stemId, `单文件插件 "${fileName}" 为兼容模式，${migrationHint}`)
      const mod = await importPluginFile(filePath, reloadGen, options?.importModule)
      const exported = mod.default ?? mod.plugin
      const validated = validateAgentPlugin(exported, filePath)
      if (!validated.ok) {
        recordRejection(
          {
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'invalid_manifest',
            message: validated.error.message
          },
          filePath
        )
        continue
      }

      const plugin = validated.value
      const kind = plugin.manifest.kind
      if (!isValidAdapterId(kind)) {
        recordRejection(
          {
            id: kind,
            displayName: plugin.manifest.displayName,
            adapterApiVersion: '1.0',
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'invalid_manifest',
            message: `未加载：清单配置无效（id "${kind}" 须匹配 /^[a-z0-9][a-z0-9-_]{1,47}$/）`
          },
          filePath
        )
        continue
      }
      if (seenIds.has(kind)) {
        recordRejection(
          {
            id: kind,
            displayName: plugin.manifest.displayName,
            adapterApiVersion: '1.0',
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'invalid_manifest',
            message: `未加载：清单配置无效（id "${kind}" 与已加载的同名适配器冲突）`
          },
          filePath
        )
        continue
      }

      const dataDir = await ensurePluginDataDir(effectiveDataRootDir, kind)
      const hostCtx = createAdapterHostContext({
        apiVersion: hostApiVersion,
        harborVersion,
        pluginDir: resolvedRoot,
        dataDir,
        pluginId: kind,
        onLog: options?.onLog
      })
      const rawAdapter = plugin.createAdapter(hostCtx)
      if (!isRecord(rawAdapter) || typeof rawAdapter.spawnStructured !== 'function') {
        recordRejection(
          {
            id: kind,
            displayName: plugin.manifest.displayName,
            adapterApiVersion: '1.0',
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'load_error',
            message: `Invalid agent plugin (${filePath}): createAdapter() must return an IAgentAdapter with spawnStructured()`
          },
          filePath
        )
        continue
      }

      const baseManifest: AgentAdapterManifest = {
        ...plugin.manifest,
        ...(isRecord(rawAdapter.manifest) ? (rawAdapter.manifest as Partial<AgentAdapterManifest>) : {}),
        kind: isNonEmptyString(rawAdapter.kind) ? rawAdapter.kind : kind,
        adapterApiVersion: plugin.manifest.adapterApiVersion ?? '1.0',
        driver: 'custom',
        source: 'plugin',
        pluginSource: 'single-file',
        pluginDir: filePath
      }
      if (!isValidAdapterId(baseManifest.kind) || seenIds.has(baseManifest.kind)) {
        recordRejection(
          {
            id: baseManifest.kind,
            displayName: baseManifest.displayName,
            adapterApiVersion: '1.0',
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'invalid_manifest',
            message: `未加载：清单配置无效（id "${baseManifest.kind}" 非法或与已加载适配器冲突）`
          },
          filePath
        )
        continue
      }

      const wrapped = wrapCustomPluginAdapter(baseManifest, rawAdapter as unknown as Record<string, unknown>)
      seenIds.add(wrapped.kind)
      loaded.push(wrapped)
      fingerprints.set(wrapped.kind, fileFp)
      dirsByKind.set(wrapped.kind, filePath)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      recordRejection(
        {
          pluginDir: filePath,
          pluginSource: 'single-file',
          reason: 'load_error',
          message: `Failed to load agent plugin (${filePath}): ${message}`,
          detail: summarizeStack(cause)
        },
        filePath
      )
    }
  }

  // 3. External linked development directories (agent-links.json)
  const linkedDirs =
    options?.linkedDirs ??
    (options?.linksFilePath ? await readAgentLinksFile(options.linksFilePath) : [])

  for (const rawLinked of linkedDirs) {
    const linkedPath = path.resolve(rawLinked)
    if (scannedDirs.has(linkedPath)) continue
    scannedDirs.add(linkedPath)
    const treeFp = await computeSinglePluginTreeFingerprint(linkedPath)
    if (tryReuseUnchangedAdapter(linkedPath, treeFp, 'linked')) {
      continue
    }
    const validated = await validateAgentPluginFolder(linkedPath, {
      pluginSource: 'linked',
      dataRootDir: effectiveDataRootDir,
      seenIds,
      hostApiVersion,
      minSupportedMajor,
      harborVersion,
      reloadGen,
      drivers: options?.drivers,
      importModule: options?.importModule,
      onLog: options?.onLog
    })
    if (!validated.ok) {
      recordRejection(validated.diagnostic)
      continue
    }
    seenIds.add(validated.adapter.kind)
    loaded.push(validated.adapter)
    fingerprints.set(validated.adapter.kind, treeFp)
    dirsByKind.set(validated.adapter.kind, linkedPath)
  }

  return { loaded, errors, rejected, fingerprints, dirsByKind }
}
