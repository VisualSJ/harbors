import { randomBytes } from 'node:crypto'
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
import { homedir } from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { pathToFileURL } from 'node:url'
import {
  ADAPTER_API_VERSION,
  AgentPluginManifestJsonSchema,
  AgentPluginManifestStrictJsonSchema,
  evaluateAdapterCompatibility,
  HARBOR_VERSION,
  isValidAdapterId,
  MIN_SUPPORTED_ADAPTER_API_MAJOR,
  normalizePluginManifestJson,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type AgentPluginDiagnostic,
  type AgentPluginManifestJson,
  type AgentPluginSource
} from '@harbor/contracts'

const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_PLUGIN_TREE_ENTRIES = 2048
const MAX_PLUGIN_TREE_DEPTH = 16

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function resolveHarborHomePath(override?: string): string {
  const raw = override?.trim() || process.env.HARBOR_HOME?.trim()
  if (raw && raw.length > 0) {
    return path.resolve(raw)
  }
  return path.join(homedir(), '.harbor')
}

export async function readLinksFile(linksPath: string): Promise<string[]> {
  try {
    const raw = await readFile(linksPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const arr = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.links)
        ? parsed.links
        : []
    return [
      ...new Set(
        arr
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => path.resolve(x.trim()))
      )
    ]
  } catch {
    return []
  }
}

export async function writeLinksFileAtomic(
  linksPath: string,
  links: readonly string[]
): Promise<void> {
  const dir = path.dirname(linksPath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tempPath = path.join(dir, `.agent-links-${randomBytes(6).toString('hex')}.tmp`)
  const unique = [...new Set(links.map((x) => path.resolve(x)))]
  try {
    await writeFile(tempPath, `${JSON.stringify({ version: 1, links: unique }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600)
    }
    await rename(tempPath, linksPath)
  } catch (cause) {
    await unlink(tempPath).catch(() => {})
    throw cause
  }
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
 * Unified plugin directory tree safety inspection matching Daemon `loader.ts`:
 * - Uniformly ignores `.git` directories;
 * - Inspects `node_modules` identically to Daemon `loader.ts` (unless `skipNodeModulesForBundling`
 *   is set during `harbor agent pack` source bundling, which compiles into a zero-`node_modules` single file),
 *   emitting the exact same actionable `harbor agent pack` guidance on `node_modules` symlinks.
 */
export async function assertSafePluginTreeLocal(
  resolvedDir: string,
  manifestPath: string,
  options?: {
    readonly enforcePermissions?: boolean
    readonly skipNodeModulesForBundling?: boolean
  }
): Promise<string | null> {
  const enforcePermissions = options?.enforcePermissions ?? true
  const rootLst = await lstat(resolvedDir)
  if (rootLst.isSymbolicLink()) {
    return `未加载：插件目录禁止为软链接：${resolvedDir}`
  }
  if (!rootLst.isDirectory()) {
    return `未加载：插件路径不是普通目录：${resolvedDir}`
  }
  if (enforcePermissions) {
    const rootPermErr = checkPosixOwnerAndWriteBits(resolvedDir, rootLst, '插件目录')
    if (rootPermErr) return rootPermErr
  }

  const manifestLst = await lstat(manifestPath)
  if (manifestLst.isSymbolicLink()) {
    return `未加载：adapter.json 禁止为软链接：${manifestPath}`
  }
  if (!manifestLst.isFile()) {
    return '未加载：清单配置无效（adapter.json 不是普通文件）'
  }
  if (enforcePermissions) {
    const manifestPermErr = checkPosixOwnerAndWriteBits(manifestPath, manifestLst, 'adapter.json ')
    if (manifestPermErr) return manifestPermErr
  }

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
      if (options?.skipNodeModulesForBundling && childName === 'node_modules') continue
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
        if (enforcePermissions) {
          const permErr = checkPosixOwnerAndWriteBits(childPath, childLst, '插件子目录 ')
          if (permErr) return permErr
        }
        const subErr = await walk(childPath, depth + 1, childInNodeModules)
        if (subErr) return subErr
      } else if (childLst.isFile()) {
        if (enforcePermissions) {
          const permErr = checkPosixOwnerAndWriteBits(
            childPath,
            childLst,
            `插件文件 "${childName}" `
          )
          if (permErr) return permErr
        }
      } else {
        return `未加载：插件目录内包含非常规特殊文件：${childPath}`
      }
    }
    return null
  }

  return walk(resolvedDir, 1, false)
}

async function probeBinary(command: string): Promise<string | null> {
  const trimmed = command.trim()
  if (!trimmed) return null
  const isExec = async (p: string): Promise<boolean> => {
    try {
      const info = await stat(p)
      if (!info.isFile()) return false
      await access(p, fsConstants.X_OK)
      return true
    } catch {
      return false
    }
  }
  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    const abs = path.resolve(trimmed)
    return (await isExec(abs)) ? abs : null
  }
  const pathRaw = process.env.PATH ?? process.env.Path ?? ''
  const dirs = [
    ...pathRaw.split(path.delimiter).filter((d) => d.trim().length > 0),
    path.join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  const seen = new Set<string>()
  for (const dir of dirs) {
    const resolved = path.resolve(dir)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    const candidate = path.join(resolved, trimmed)
    if (await isExec(candidate)) return candidate
  }
  return null
}

function createCliHostContext(pluginDir: string, dataDir: string): AdapterHostContext {
  return {
    apiVersion: ADAPTER_API_VERSION,
    harborVersion: HARBOR_VERSION,
    pluginDir,
    dataDir,
    createJsonlLineReader(onLine, onParseError) {
      const decoder = new StringDecoder('utf8')
      let buffer = ''
      const flushLine = (raw: string): void => {
        const trimmed = raw.trim()
        if (!trimmed) return
        try {
          onLine(JSON.parse(trimmed))
        } catch (cause) {
          onParseError?.(trimmed, cause)
        }
      }
      const reader = ((chunk: Buffer | string): void => {
        if (!chunk || chunk.length === 0) return
        buffer += typeof chunk === 'string' ? decoder.end() + chunk : decoder.write(chunk)
        let idx = buffer.indexOf('\n')
        while (idx !== -1) {
          const line = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          flushLine(line)
          idx = buffer.indexOf('\n')
        }
      }) as ((chunk: Buffer | string) => void) & { flush(): void }
      reader.flush = () => {
        buffer += decoder.end()
        if (buffer.length > 0) {
          const rem = buffer
          buffer = ''
          flushLine(rem)
        }
      }
      return reader
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {}
    }
  }
}

export async function validateFolderLocally(
  targetDir: string,
  pluginSource: AgentPluginSource = 'managed',
  options?: {
    readonly execProbe?: boolean
    readonly allowTypeScriptEntry?: boolean
    readonly enforcePermissions?: boolean
    readonly strictManifestSchema?: boolean
    readonly skipNodeModulesForBundling?: boolean
    readonly harborHome?: string
    readonly importModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
  }
): Promise<
  | {
      readonly ok: true
      readonly manifestJson: AgentPluginManifestJson
      readonly manifest: AgentAdapterManifest
      readonly entryRealPath?: string
      readonly binaryInstalled: boolean
      readonly resolvedBinaryPath: string | null
    }
  | {
      readonly ok: false
      readonly diagnostic: AgentPluginDiagnostic
    }
> {
  const resolvedDir = path.resolve(targetDir)
  const manifestPath = path.join(resolvedDir, 'adapter.json')

  let rawText: string
  try {
    const treeErr = await assertSafePluginTreeLocal(resolvedDir, manifestPath, {
      enforcePermissions: options?.enforcePermissions ?? true,
      skipNodeModulesForBundling: options?.skipNodeModulesForBundling
    })
    if (treeErr) {
      return {
        ok: false,
        diagnostic: {
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: treeErr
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
    rawText = await readFile(manifestPath, 'utf8')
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
    rawJson = JSON.parse(rawText)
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
    ...(typeof rawRec?.id === 'string' && rawRec.id.trim() ? { id: rawRec.id.trim() } : {}),
    ...(typeof rawRec?.displayName === 'string' && rawRec.displayName.trim()
      ? { displayName: rawRec.displayName.trim() }
      : {}),
    ...(typeof rawRec?.version === 'string' && rawRec.version.trim()
      ? { version: rawRec.version.trim() }
      : {}),
    ...(typeof rawRec?.adapterApiVersion === 'string' && rawRec.adapterApiVersion.trim()
      ? { adapterApiVersion: rawRec.adapterApiVersion.trim() }
      : {}),
    ...(typeof rawRec?.minHarborVersion === 'string' && rawRec.minHarborVersion.trim()
      ? { minHarborVersion: rawRec.minHarborVersion.trim() }
      : {}),
    ...(typeof rawRec?.upgradeHint === 'string' && rawRec.upgradeHint.trim()
      ? { upgradeHint: rawRec.upgradeHint.trim() }
      : {})
  }

  const schema = options?.strictManifestSchema
    ? AgentPluginManifestStrictJsonSchema
    : AgentPluginManifestJsonSchema
  const parsed = schema.safeParse(rawJson)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const prefix = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（${prefix}${issue?.message ?? 'schema 校验失败'}）`
      }
    }
  }

  const m = parsed.data
  if (!isValidAdapterId(m.id)) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（id "${m.id}" 须匹配 /^[a-z0-9][a-z0-9-_]{1,47}$/）`
      }
    }
  }

  const compat = evaluateAdapterCompatibility({
    adapterApiVersion: m.adapterApiVersion,
    minHarborVersion: m.minHarborVersion,
    hostApiVersion: ADAPTER_API_VERSION,
    minSupportedMajor: MIN_SUPPORTED_ADAPTER_API_MAJOR,
    harborVersion: HARBOR_VERSION
  })
  if (!compat.compatible) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        pluginDir: resolvedDir,
        pluginSource,
        reason: compat.reason,
        message: compat.message
      }
    }
  }

  const normalized = normalizePluginManifestJson(m, {
    pluginSource,
    pluginDir: resolvedDir
  })
  if (!normalized.ok) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: normalized.message
      }
    }
  }
  const { driver, supportsStructured, manifest } = normalized

  let entryRealPath: string | undefined
  if (driver === 'custom') {
    const entryRel = m.entry ?? './index.mjs'
    const extRegex = options?.allowTypeScriptEntry
      ? /\.(?:mjs|js|cjs|ts|mts)$/i
      : /\.(?:mjs|js|cjs)$/i
    if (!extRegex.test(entryRel)) {
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: `未加载：清单配置无效（entry "${entryRel}" 须为 .mjs 或 .js 模块文件）`
        }
      }
    }
    const pluginReal = await realpath(resolvedDir)
    const candidateEntry = path.resolve(pluginReal, entryRel)
    const prefix = pluginReal.endsWith(path.sep) ? pluginReal : pluginReal + path.sep
    if (!candidateEntry.startsWith(prefix)) {
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: `未加载：清单配置无效（entry "${entryRel}" 越出插件目录边界，禁止 .. 路径穿越）`
        }
      }
    }
    let entryMtime = 0
    try {
      const entryLst = await lstat(candidateEntry)
      if (entryLst.isSymbolicLink() || !entryLst.isFile()) {
        return {
          ok: false,
          diagnostic: {
            ...hintBase,
            id: m.id,
            pluginDir: resolvedDir,
            pluginSource,
            reason: 'invalid_manifest',
            message: `未加载：清单配置无效（入口文件 "${entryRel}" 不是普通文件或包含软链接）`
          }
        }
      }
      entryMtime = Math.trunc(entryLst.mtimeMs)
      entryRealPath = await realpath(candidateEntry)
    } catch {
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: `未加载：清单配置无效（入口文件 "${entryRel}" 不存在）`
        }
      }
    }
    if (!entryRealPath.startsWith(prefix)) {
      return {
        ok: false,
        diagnostic: {
          ...hintBase,
          id: m.id,
          pluginDir: resolvedDir,
          pluginSource,
          reason: 'invalid_manifest',
          message: `未加载：清单配置无效（入口文件 "${entryRel}" 软链接指向插件目录外部）`
        }
      }
    }

    if (options?.execProbe === true) {
      if (/\.(?:ts|mts)$/i.test(entryRel)) {
        return {
          ok: false,
          diagnostic: {
            ...hintBase,
            id: m.id,
            pluginDir: resolvedDir,
            pluginSource,
            reason: 'load_error',
            message: `未加载：TypeScript 源码入口 "${entryRel}" 需先执行 harbor agent pack 打包为单文件 .harbor-agent 后再动态探测`
          }
        }
      }
      try {
        const harborHome = resolveHarborHomePath(options.harborHome)
        const dataDir = path.join(harborHome, 'data', 'plugins', m.id)
        await mkdir(dataDir, { recursive: true, mode: 0o700 })
        const moduleUrl = `${pathToFileURL(entryRealPath).href}?mtime=${entryMtime}&validate=${Date.now()}`
        let nativeImport: (moduleUrl: string) => Promise<Record<string, unknown>>
        try {
          const req = createRequire(import.meta.url)
          const Mod = req('node:module') as {
            new (id: string): { _compile(code: string, filename: string): void; exports: unknown }
          }
          const helper = new Mod('harbor-cli-plugin-esm-loader.cjs')
          helper._compile(
            'module.exports = (u) => import(u)',
            path.join(process.cwd(), 'harbor-cli-plugin-esm-loader.cjs')
          )
          nativeImport = helper.exports as (moduleUrl: string) => Promise<Record<string, unknown>>
        } catch {
          nativeImport = (u: string) => import(u) as Promise<Record<string, unknown>>
        }
        const importer = options.importModule ?? nativeImport
        const mod = await importer(moduleUrl)
        const def = mod.default
        const createFn =
          typeof mod.createAdapter === 'function'
            ? mod.createAdapter
            : typeof def === 'function'
              ? def
              : isRecord(def) && typeof def.createAdapter === 'function'
                ? def.createAdapter.bind(def)
                : isRecord(mod.plugin) && typeof mod.plugin.createAdapter === 'function'
                  ? mod.plugin.createAdapter.bind(mod.plugin)
                  : null
        if (!createFn) {
          return {
            ok: false,
            diagnostic: {
              ...hintBase,
              id: m.id,
              pluginDir: resolvedDir,
              pluginSource,
              reason: 'load_error',
              message: `未加载：入口模块 "${entryRel}" 未导出 createAdapter(ctx) 函数`
            }
          }
        }
        const rawAdapter = await Promise.resolve(
          (createFn as (ctx: AdapterHostContext) => unknown)(
            createCliHostContext(resolvedDir, dataDir)
          )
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
              pluginDir: resolvedDir,
              pluginSource,
              reason: 'load_error',
              message: '未加载：createAdapter(ctx) 必须返回包含 spawnStructured(options) 的适配器对象'
            }
          }
        }
      } catch (cause) {
        return {
          ok: false,
          diagnostic: {
            ...hintBase,
            id: m.id,
            pluginDir: resolvedDir,
            pluginSource,
            reason: 'load_error',
            message: `未加载：插件初始化异常（${cause instanceof Error ? cause.message : String(cause)}）`
          }
        }
      }
    }
  }

  const resolvedBinaryPath = await probeBinary(m.defaultCommand)
  return {
    ok: true,
    manifestJson: m,
    manifest,
    ...(entryRealPath ? { entryRealPath } : {}),
    binaryInstalled: resolvedBinaryPath !== null,
    resolvedBinaryPath
  }
}
