import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { access, chmod, lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ADAPTER_API_VERSION,
  AgentPluginManifestJsonSchema,
  createHarborError,
  CUSTOM_ADAPTER_ID_REGEX,
  err,
  evaluateAdapterCompatibility,
  HARBOR_VERSION,
  isBuiltinAgentKind,
  MIN_SUPPORTED_ADAPTER_API_MAJOR,
  ok,
  type AgentAdapterManifest,
  type AgentAdapterPlugin,
  type AgentPluginDiagnostic,
  type AgentPluginDriver,
  type AgentPluginSource,
  type IAgentAdapter,
  type Result
} from '@harbor/contracts'
import {
  createAdapterHostContext,
  createJsonlLineReader,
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
}

export interface AgentPluginDriverFactories {
  readonly createAcp?: (manifest: AgentAdapterManifest) => IAgentAdapter
  readonly createPty?: (manifest: AgentAdapterManifest) => IAgentAdapter
}

export interface TrustedPluginEntry {
  readonly sha256: string
  readonly entrySha256?: string
  readonly source?: AgentPluginSource
  readonly trustedAt?: string
}

export interface TrustedPluginsFile {
  readonly version: 1
  readonly plugins: Readonly<Record<string, TrustedPluginEntry>>
}

export interface LoadAgentPluginsOptions {
  readonly linkedDirs?: readonly string[]
  readonly linksFilePath?: string
  readonly trustedPluginsPath?: string
  readonly trustedPlugins?: Readonly<Record<string, TrustedPluginEntry>>
  readonly hostApiVersion?: string
  readonly minSupportedMajor?: number
  readonly harborVersion?: string
  readonly reloadGen?: number
  readonly drivers?: AgentPluginDriverFactories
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
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export async function computeFileSha256(filePath: string): Promise<string> {
  const bytes = await readFile(filePath)
  return createHash('sha256').update(bytes).digest('hex')
}

export function computeFolderPluginSha256(manifestRaw: string, entryBytes: Buffer): string {
  const manifestHash = createHash('sha256').update(manifestRaw, 'utf8').digest('hex')
  const entryHash = createHash('sha256').update(entryBytes).digest('hex')
  return createHash('sha256').update(`${manifestHash}:${entryHash}`, 'utf8').digest('hex')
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

async function assertSafePluginDirectoryAndManifest(
  resolvedDir: string,
  manifestPath: string
): Promise<string | null> {
  const dirLst = await lstat(resolvedDir)
  if (dirLst.isSymbolicLink()) {
    return `未加载：插件目录禁止为软链接：${resolvedDir}`
  }
  if (!dirLst.isDirectory()) {
    return `未加载：插件路径不是普通目录：${resolvedDir}`
  }
  const dirPermErr = checkPosixOwnerAndWriteBits(resolvedDir, dirLst, '插件目录')
  if (dirPermErr) return dirPermErr

  const manifestLst = await lstat(manifestPath)
  if (manifestLst.isSymbolicLink()) {
    return `未加载：adapter.json 禁止为软链接：${manifestPath}`
  }
  if (!manifestLst.isFile()) {
    return '未加载：清单配置无效（adapter.json 不是普通文件）'
  }
  const manifestPermErr = checkPosixOwnerAndWriteBits(manifestPath, manifestLst, 'adapter.json ')
  if (manifestPermErr) return manifestPermErr
  return null
}

export async function readTrustedPluginsFile(
  trustedPluginsPath: string
): Promise<{ readonly ok: true; readonly plugins: Record<string, TrustedPluginEntry> } | { readonly ok: false; readonly error: string }> {
  let st: import('node:fs').Stats
  try {
    st = await lstat(trustedPluginsPath)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      return { ok: true, plugins: {} }
    }
    return {
      ok: false,
      error: `无法读取 trusted-plugins.json：${cause instanceof Error ? cause.message : String(cause)}`
    }
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, error: `trusted-plugins.json 禁止为软链接或非常规文件：${trustedPluginsPath}` }
  }
  const permErr = checkPosixOwnerAndWriteBits(trustedPluginsPath, st, 'trusted-plugins.json ')
  if (permErr) {
    return { ok: false, error: permErr }
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(trustedPluginsPath, 'utf8'))
    if (!isRecord(parsed) || !isRecord(parsed.plugins)) {
      return { ok: false, error: 'trusted-plugins.json 格式无效（缺少 plugins 对象）' }
    }
    const out: Record<string, TrustedPluginEntry> = {}
    for (const [pluginId, rawEntry] of Object.entries(parsed.plugins)) {
      if (!isRecord(rawEntry) || typeof rawEntry.sha256 !== 'string' || !SHA256_HEX_RE.test(rawEntry.sha256)) {
        return { ok: false, error: `trusted-plugins.json 条目无效：${pluginId}` }
      }
      out[pluginId] = {
        sha256: rawEntry.sha256,
        ...(typeof rawEntry.entrySha256 === 'string' && SHA256_HEX_RE.test(rawEntry.entrySha256)
          ? { entrySha256: rawEntry.entrySha256 }
          : {}),
        ...(rawEntry.source === 'managed' || rawEntry.source === 'linked' || rawEntry.source === 'single-file'
          ? { source: rawEntry.source }
          : {}),
        ...(typeof rawEntry.trustedAt === 'string' ? { trustedAt: rawEntry.trustedAt } : {})
      }
    }
    return { ok: true, plugins: out }
  } catch (cause) {
    return {
      ok: false,
      error: `解析 trusted-plugins.json 失败：${cause instanceof Error ? cause.message : String(cause)}`
    }
  }
}

export async function writeTrustedPluginsFileAtomic(
  trustedPluginsPath: string,
  plugins: Readonly<Record<string, TrustedPluginEntry>>
): Promise<void> {
  const parentDir = path.dirname(trustedPluginsPath)
  await mkdir(parentDir, { recursive: true, mode: 0o700 })
  const tempPath = path.join(parentDir, `.trusted-plugins-${randomBytes(6).toString('hex')}.tmp`)
  const payload = `${JSON.stringify({ version: 1, plugins }, null, 2)}\n`
  try {
    await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600)
    }
    await rename(tempPath, trustedPluginsPath)
  } catch (cause) {
    await unlink(tempPath).catch(() => {})
    throw cause
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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
    const info = await stat(targetPath)
    return `${Math.trunc(info.mtimeMs)}:${info.size}`
  } catch {
    return 'missing'
  }
}

async function folderFingerprint(folderPath: string): Promise<string> {
  const manifestPath = path.join(folderPath, 'adapter.json')
  const manifestStamp = await statStamp(manifestPath)
  if (manifestStamp === 'missing') {
    return `${folderPath}|manifest:missing`
  }
  let entryRel = './index.mjs'
  try {
    const raw = await readFile(manifestPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed)) {
      if (parsed.driver === 'acp' || parsed.driver === 'pty') {
        return `${folderPath}|manifest:${manifestStamp}|driver:${String(parsed.driver)}`
      }
      if (typeof parsed.entry === 'string' && parsed.entry.trim().length > 0) {
        entryRel = parsed.entry.trim()
      }
    }
  } catch {
    return `${folderPath}|manifest:${manifestStamp}|invalid-json`
  }
  const entryStamp = await statStamp(path.resolve(folderPath, entryRel))
  return `${folderPath}|manifest:${manifestStamp}|entry:${entryRel}:${entryStamp}`
}

export async function computeAgentPluginsFingerprint(
  agentsDir: string,
  linksFilePath?: string
): Promise<string> {
  const parts: string[] = []
  parts.push(`root:${await statStamp(agentsDir)}`)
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
        parts.push(`dir:${entry.name}:${await folderFingerprint(fullPath)}`)
      } else if (
        isFile &&
        (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) &&
        !TEST_FILE_PATTERN.test(entry.name)
      ) {
        parts.push(`file:${entry.name}:${await statStamp(fullPath)}`)
      }
    }
  } catch {
    parts.push('root-entries:none')
  }

  if (linksFilePath) {
    parts.push(`links-file:${await statStamp(linksFilePath)}`)
    const linked = await readAgentLinksFile(linksFilePath)
    for (const linkedDir of linked) {
      parts.push(`link:${await folderFingerprint(linkedDir)}`)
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

let vitestNativeImport: ((url: string) => Promise<Record<string, unknown>>) | undefined

function getDynamicEsmImporter(): (url: string) => Promise<Record<string, unknown>> {
  if (!process.env.VITEST) {
    return (url: string) => import(url) as Promise<Record<string, unknown>>
  }
  if (!vitestNativeImport) {
    const req = createRequire(import.meta.url)
    const Mod = req('node:module') as {
      new (id: string): { _compile(code: string, filename: string): void; exports: unknown }
    }
    const helper = new Mod('harbor-esm-loader.cjs')
    helper._compile('module.exports = (u) => import(u)', path.join(process.cwd(), 'harbor-esm-loader.cjs'))
    vitestNativeImport = helper.exports as (url: string) => Promise<Record<string, unknown>>
  }
  return vitestNativeImport
}

async function importPluginFile(
  filePath: string,
  reloadGen = 0
): Promise<Record<string, unknown>> {
  let mtimeQuery = 0
  try {
    const info = await stat(filePath)
    mtimeQuery = Math.trunc(info.mtimeMs)
  } catch {
    // Keep 0 if stat unavailable
  }
  const baseHref = pathToFileURL(filePath).href
  const moduleUrl = `${baseHref}?mtime=${mtimeQuery}&gen=${reloadGen}`
  return getDynamicEsmImporter()(moduleUrl)
}

function summarizeStack(cause: unknown): string | undefined {
  if (!(cause instanceof Error) || !cause.stack) return undefined
  return cause.stack.split('\n').slice(0, 5).join('\n')
}

export async function validateAgentPluginFolder(
  pluginDir: string,
  options?: {
    readonly pluginSource?: AgentPluginSource
    readonly seenIds?: ReadonlySet<string>
    readonly hostApiVersion?: string
    readonly minSupportedMajor?: number
    readonly harborVersion?: string
    readonly executeEntry?: boolean
    readonly trustedPluginsPath?: string
    readonly trustedPlugins?: Readonly<Record<string, TrustedPluginEntry>>
    readonly requireTrust?: boolean
    readonly reloadGen?: number
    readonly drivers?: AgentPluginDriverFactories
    readonly onLog?: (level: 'info' | 'warn' | 'error', pluginId: string, message: string) => void
  }
): Promise<ValidatePluginFolderResult> {
  const resolvedDir = path.resolve(pluginDir)
  const pluginSource: AgentPluginSource = options?.pluginSource ?? 'managed'
  const hostApiVersion = options?.hostApiVersion ?? ADAPTER_API_VERSION
  const minSupportedMajor = options?.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR
  const harborVersion = options?.harborVersion ?? HARBOR_VERSION
  const manifestPath = path.join(resolvedDir, 'adapter.json')

  let rawManifestText: string
  try {
    const dirSafetyErr = await assertSafePluginDirectoryAndManifest(resolvedDir, manifestPath)
    if (dirSafetyErr) {
      options?.onLog?.('error', path.basename(resolvedDir), dirSafetyErr)
      return {
        ok: false,
        diagnostic: {
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: dirSafetyErr
        }
      }
    }
    const info = await stat(manifestPath)
    if (!info.isFile()) {
      return {
        ok: false,
        diagnostic: {
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: '未加载：清单配置无效（adapter.json 不是普通文件）'
        }
      }
    }
    if (info.size > MAX_MANIFEST_BYTES) {
      return {
        ok: false,
        diagnostic: {
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: '未加载：清单配置无效（adapter.json 体积超出 256 KiB 上限）'
        }
      }
    }
    rawManifestText = await readFile(manifestPath, 'utf8')
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    return {
      ok: false,
      diagnostic: {
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message:
          code === 'ENOENT'
            ? '未加载：清单配置无效（缺少 adapter.json 清单文件）'
            : `未加载：清单配置无效（无法读取 adapter.json：${cause instanceof Error ? cause.message : String(cause)}）`
      }
    }
  }

  let rawJson: unknown
  try {
    rawJson = JSON.parse(rawManifestText)
  } catch (cause) {
    return {
      ok: false,
      diagnostic: {
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（adapter.json JSON 语法错误：${cause instanceof Error ? cause.message : String(cause)}）`
      }
    }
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

  const parsedManifest = AgentPluginManifestJsonSchema.safeParse(rawJson)
  if (!parsedManifest.success) {
    const issue = parsedManifest.error.issues[0]
    const fieldPath = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（${fieldPath}${issue?.message ?? 'schema 校验失败'}）`
      }
    }
  }

  const m = parsedManifest.data
  if (isBuiltinAgentKind(m.id)) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（id "${m.id}" 与内置核心引擎冲突，禁止覆盖内置适配器）`
      }
    }
  }

  if (!CUSTOM_ADAPTER_ID_REGEX.test(m.id)) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（id "${m.id}" 须匹配 /^[a-z0-9][a-z0-9-_]{1,47}$/）`
      }
    }
  }

  if (options?.seenIds?.has(m.id)) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（id "${m.id}" 与已加载的同名适配器冲突）`
      }
    }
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
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: compat.reason,
        message: compat.message
      }
    }
  }

  const driver: AgentPluginDriver = m.driver ?? 'custom'
  const supportsStructured =
    driver === 'pty' ? false : m.supportsStructured ?? true
  const supportsPty = driver === 'pty' ? true : m.supportsPty ?? true

  if (!supportsStructured && !supportsPty) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: '未加载：清单配置无效（supportsStructured 与 supportsPty 不能同时为 false）'
      }
    }
  }

  const manifest: AgentAdapterManifest = {
    kind: m.id,
    displayName: m.displayName,
    version: m.version,
    adapterApiVersion: m.adapterApiVersion,
    ...(m.minHarborVersion ? { minHarborVersion: m.minHarborVersion } : {}),
    driver,
    description: m.description,
    ...(m.descriptionZh ? { descriptionZh: m.descriptionZh } : {}),
    defaultCommand: m.defaultCommand,
    ...(m.defaultArgs ? { defaultArgs: m.defaultArgs } : {}),
    supportsStructured,
    supportsPty,
    ...(m.supportsResume !== undefined
      ? { supportsResume: m.supportsResume }
      : driver === 'acp'
        ? { supportsResume: false }
        : {}),
    ...(m.supportsInterrupt !== undefined
      ? { supportsInterrupt: m.supportsInterrupt }
      : driver === 'acp'
        ? { supportsInterrupt: true }
        : {}),
    ...(m.supportsConfig !== undefined
      ? { supportsConfig: m.supportsConfig }
      : driver === 'acp'
        ? { supportsConfig: true }
        : {}),
    ...(m.supportsExternalDiscovery !== undefined
      ? { supportsExternalDiscovery: m.supportsExternalDiscovery }
      : {}),
    ...(m.supportsQuota !== undefined ? { supportsQuota: m.supportsQuota } : {}),
    ...(m.quotaMode ? { quotaMode: m.quotaMode } : {}),
    ...(m.modelInput ? { modelInput: m.modelInput } : {}),
    ...(m.icon ? { icon: m.icon } : {}),
    ...(m.installHint ? { installHint: m.installHint } : {}),
    ...(m.upgradeHint ? { upgradeHint: m.upgradeHint } : {}),
    ...(m.homepage ? { homepage: m.homepage } : {}),
    source: 'plugin',
    pluginSource,
    pluginDir: resolvedDir
  }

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
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（entry "${entryRel}" 须为 .mjs 或 .js 模块文件）`
      }
    }
  }

  let pluginRealDir: string
  try {
    pluginRealDir = await realpath(resolvedDir)
  } catch (cause) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（无法解析插件目录路径：${cause instanceof Error ? cause.message : String(cause)}）`
      }
    }
  }

  const candidateEntry = path.resolve(pluginRealDir, entryRel)
  const containmentPrefix = pluginRealDir.endsWith(path.sep)
    ? pluginRealDir
    : pluginRealDir + path.sep
  if (!candidateEntry.startsWith(containmentPrefix)) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（entry "${entryRel}" 越出插件目录边界，禁止 .. 路径穿越）`
      }
    }
  }

  let entryRealPath: string
  try {
    const entryInfo = await stat(candidateEntry)
    if (!entryInfo.isFile()) {
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          displayName: m.displayName,
          version: m.version,
          adapterApiVersion: m.adapterApiVersion,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: `未加载：清单配置无效（入口文件 "${entryRel}" 不是普通文件）`
        }
      }
    }
    entryRealPath = await realpath(candidateEntry)
  } catch {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（入口文件 "${entryRel}" 不存在）`
      }
    }
  }

  if (!entryRealPath.startsWith(containmentPrefix)) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（入口文件 "${entryRel}" 软链接指向插件目录外部，已被安全拦截）`
      }
    }
  }

  if (options?.executeEntry === false) {
    return {
      ok: true,
      manifest,
      adapter: createFallbackDriverAdapter(manifest)
    }
  }

  // Check entry symlink/owner/write permissions and explicit trust BEFORE any import()!
  let entryBytes: Buffer
  let entryLst: import('node:fs').Stats
  try {
    entryLst = await lstat(candidateEntry)
    if (entryLst.isSymbolicLink()) {
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          displayName: m.displayName,
          version: m.version,
          adapterApiVersion: m.adapterApiVersion,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: `未加载：入口文件 "${entryRel}" 禁止为软链接`
        }
      }
    }
    const entryPermErr = checkPosixOwnerAndWriteBits(candidateEntry, entryLst, `入口文件 "${entryRel}" `)
    if (entryPermErr) {
      options?.onLog?.('error', m.id, entryPermErr)
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          displayName: m.displayName,
          version: m.version,
          adapterApiVersion: m.adapterApiVersion,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: entryPermErr
        }
      }
    }
    entryBytes = await readFile(entryRealPath)
  } catch (cause) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：无法读取入口文件 "${entryRel}"（${cause instanceof Error ? cause.message : String(cause)}）`
      }
    }
  }

  if (options?.requireTrust !== false) {
    let trustedMap: Readonly<Record<string, TrustedPluginEntry>> = {}
    if (options?.trustedPlugins) {
      trustedMap = options.trustedPlugins
    } else if (options?.trustedPluginsPath) {
      const loadedTrust = await readTrustedPluginsFile(options.trustedPluginsPath)
      if (!loadedTrust.ok) {
        options?.onLog?.('error', m.id, loadedTrust.error)
        return {
          ok: false,
          diagnostic: {
            ...hintBase,
            id: m.id,
            displayName: m.displayName,
            version: m.version,
            adapterApiVersion: m.adapterApiVersion,
            pluginDir: resolvedDir,
            pluginSource,
            reason: 'load_error',
            message: `未加载：信任登记表校验失败（${loadedTrust.error}）`
          }
        }
      }
      trustedMap = loadedTrust.plugins
    }
    const trustEntry = trustedMap[m.id]
    const contentDigest = computeFolderPluginSha256(rawManifestText, entryBytes)
    const entryDigest = createHash('sha256').update(entryBytes).digest('hex')
    if (!trustEntry) {
      const msg = `未加载：custom 适配器 "${m.id}" 未在 trusted-plugins.json 中显式授权信任（digest=${contentDigest}），已阻断 import()`
      options?.onLog?.('warn', m.id, msg)
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          displayName: m.displayName,
          version: m.version,
          adapterApiVersion: m.adapterApiVersion,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'load_error',
          message: msg
        }
      }
    }
    const digestMatches =
      trustEntry.sha256 === contentDigest ||
      trustEntry.sha256 === entryDigest ||
      (trustEntry.entrySha256 !== undefined && trustEntry.entrySha256 === entryDigest)
    if (!digestMatches) {
      const msg = `未加载：custom 适配器 "${m.id}" 内容哈希已变更（可能被篡改），拒绝加载！expected=${trustEntry.sha256}, actual=${contentDigest}`
      console.error(`[SECURITY ALERT][agent-plugin] ${msg}`)
      options?.onLog?.('error', m.id, msg)
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          displayName: m.displayName,
          version: m.version,
          adapterApiVersion: m.adapterApiVersion,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'load_error',
          message: msg
        }
      }
    }
  }

  try {
    const mod = await importPluginFile(entryRealPath, options?.reloadGen ?? 0)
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
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          displayName: m.displayName,
          version: m.version,
          adapterApiVersion: m.adapterApiVersion,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'load_error',
          message: `未加载：入口模块 "${entryRel}" 未导出 createAdapter(ctx) 函数`
        }
      }
    }

    const hostCtx = createAdapterHostContext({
      apiVersion: hostApiVersion,
      harborVersion,
      pluginDir: resolvedDir,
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
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          displayName: m.displayName,
          version: m.version,
          adapterApiVersion: m.adapterApiVersion,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'load_error',
          message: `未加载：createAdapter(ctx) 必须返回包含 spawnStructured(options) 的适配器对象`
        }
      }
    }

    const wrapped = wrapCustomPluginAdapter(manifest, rawAdapter)
    return {
      ok: true,
      manifest: wrapped.manifest,
      adapter: wrapped
    }
  } catch (cause) {
    const errMessage = cause instanceof Error ? cause.message : String(cause)
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        displayName: m.displayName,
        version: m.version,
        adapterApiVersion: m.adapterApiVersion,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'load_error',
        message: `未加载：插件初始化异常（${errMessage}）`,
        detail: summarizeStack(cause)
      }
    }
  }
}

export async function loadAgentPluginsFromDirectory(
  pluginDir: string,
  options?: LoadAgentPluginsOptions
): Promise<AgentPluginLoadResult> {
  const resolvedRoot = path.resolve(pluginDir)
  const hostApiVersion = options?.hostApiVersion ?? ADAPTER_API_VERSION
  const minSupportedMajor = options?.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR
  const harborVersion = options?.harborVersion ?? HARBOR_VERSION
  const reloadGen = options?.reloadGen ?? 0

  const loaded: IAgentAdapter[] = []
  const errors: AgentPluginLoadError[] = []
  const rejected: AgentPluginDiagnostic[] = []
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

  // Load explicit trust registry (default: <dirname(agentsDir)>/trusted-plugins.json)
  const trustedPluginsPath =
    options?.trustedPluginsPath ?? path.join(path.dirname(resolvedRoot), 'trusted-plugins.json')
  let trustedPlugins: Readonly<Record<string, TrustedPluginEntry>> = {}
  let trustFileError: string | undefined
  if (options?.trustedPlugins) {
    trustedPlugins = options.trustedPlugins
  } else {
    const loadedTrust = await readTrustedPluginsFile(trustedPluginsPath)
    if (loadedTrust.ok) {
      trustedPlugins = loadedTrust.plugins
    } else {
      trustFileError = loadedTrust.error
      options?.onLog?.('error', 'trusted-plugins', loadedTrust.error)
      console.error(`[SECURITY ALERT][agent-plugin] ${loadedTrust.error}`)
    }
  }

  // 1. Managed folder packages (<agentsDir>/<id>/adapter.json)
  for (const folderName of folderNames) {
    const folderPath = path.resolve(resolvedRoot, folderName)
    scannedDirs.add(folderPath)
    const validated = await validateAgentPluginFolder(folderPath, {
      pluginSource: 'managed',
      seenIds,
      hostApiVersion,
      minSupportedMajor,
      harborVersion,
      trustedPlugins,
      trustedPluginsPath,
      reloadGen,
      drivers: options?.drivers,
      onLog: options?.onLog
    })
    if (!validated.ok) {
      recordRejection(validated.diagnostic)
      continue
    }
    seenIds.add(validated.adapter.kind)
    loaded.push(validated.adapter)
  }

  // 2. Backward-compatible single-file plugins (<agentsDir>/*.mjs | *.js)
  for (const fileName of singleFileNames) {
    const filePath = path.join(resolvedRoot, fileName)
    const stemId = fileName.replace(/\.(?:mjs|js)$/i, '')
    const migrationHint = `请迁移至目录型包 <agentsDir>/${stemId}/adapter.json 并在 trusted-plugins.json 中显式授权`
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
      if (trustFileError) {
        recordRejection(
          {
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'load_error',
            message: `未加载：信任登记表校验失败（${trustFileError}）。${migrationHint}`
          },
          filePath
        )
        continue
      }
      const fileDigest = await computeFileSha256(filePath)
      const trustEntry = trustedPlugins[stemId] ?? trustedPlugins[fileName]
      if (!trustEntry) {
        const msg = `未加载：兼容单文件插件 "${fileName}" 未在 trusted-plugins.json 中显式授权（sha256=${fileDigest}），已阻断 import()。${migrationHint}`
        options?.onLog?.('warn', stemId, msg)
        recordRejection(
          {
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'load_error',
            message: msg
          },
          filePath
        )
        continue
      }
      if (trustEntry.sha256 !== fileDigest) {
        const msg = `未加载：兼容单文件插件 "${fileName}" 内容哈希已变更（可能被篡改），拒绝加载！expected=${trustEntry.sha256}, actual=${fileDigest}。${migrationHint}`
        console.error(`[SECURITY ALERT][agent-plugin] ${msg}`)
        options?.onLog?.('error', stemId, msg)
        recordRejection(
          {
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'load_error',
            message: msg
          },
          filePath
        )
        continue
      }
      options?.onLog?.('warn', stemId, `单文件插件 "${fileName}" 为兼容模式，${migrationHint}`)
      const mod = await importPluginFile(filePath, reloadGen)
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
      if (isBuiltinAgentKind(kind)) {
        recordRejection(
          {
            id: kind,
            displayName: plugin.manifest.displayName,
            adapterApiVersion: '1.0',
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'invalid_manifest',
            message: `未加载：清单配置无效（id "${kind}" 与内置核心引擎冲突，禁止覆盖内置适配器）`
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

      const hostCtx = createAdapterHostContext({
        apiVersion: hostApiVersion,
        harborVersion,
        pluginDir: resolvedRoot,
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
      if (isBuiltinAgentKind(baseManifest.kind) || seenIds.has(baseManifest.kind)) {
        recordRejection(
          {
            id: baseManifest.kind,
            displayName: baseManifest.displayName,
            adapterApiVersion: '1.0',
            pluginDir: filePath,
            pluginSource: 'single-file',
            reason: 'invalid_manifest',
            message: `未加载：清单配置无效（id "${baseManifest.kind}" 与内置核心引擎或已加载适配器冲突）`
          },
          filePath
        )
        continue
      }

      const wrapped = wrapCustomPluginAdapter(baseManifest, rawAdapter as unknown as Record<string, unknown>)
      seenIds.add(wrapped.kind)
      loaded.push(wrapped)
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
    const validated = await validateAgentPluginFolder(linkedPath, {
      pluginSource: 'linked',
      seenIds,
      hostApiVersion,
      minSupportedMajor,
      harborVersion,
      trustedPlugins,
      trustedPluginsPath,
      reloadGen,
      drivers: options?.drivers,
      onLog: options?.onLog
    })
    if (!validated.ok) {
      recordRejection(validated.diagnostic)
      continue
    }
    seenIds.add(validated.adapter.kind)
    loaded.push(validated.adapter)
  }

  return { loaded, errors, rejected }
}
