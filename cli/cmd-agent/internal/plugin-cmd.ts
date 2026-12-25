import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign,
  verify,
  type KeyObject
} from 'node:crypto'
import { constants as fsConstants, existsSync, readFileSync } from 'node:fs'
import {
  access,
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { builtinModules, createRequire } from 'node:module'
import { isIPv4 } from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { pathToFileURL } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  ADAPTER_API_VERSION,
  AgentPluginManifestJsonSchema,
  AgentsIndexV1Schema,
  BUILTIN_AGENT_KINDS,
  canonicalizeAgentJson,
  compareSemver,
  createHarborError,
  CUSTOM_ADAPTER_ID_REGEX,
  evaluateAdapterCompatibility,
  HARBOR_AGENT_PACKAGE_FORMAT,
  HARBOR_AGENTS_INDEX_FORMAT,
  HARBOR_VERSION,
  HarborAgentPackageV1Schema,
  isBuiltinAgentKind,
  isValidCustomAdapterId,
  MAX_AGENTS_INDEX_BYTES,
  MAX_HARBOR_AGENT_PACKAGE_BYTES,
  MAX_HARBOR_AGENT_UNPACKED_BYTES,
  MIN_SUPPORTED_ADAPTER_API_MAJOR,
  OFFICIAL_AGENT_PLUGIN_PUBLIC_KEY_PEM,
  RPC_METHOD,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type AgentPackageSignature,
  type AgentPluginDiagnostic,
  type AgentPluginDriver,
  type AgentPluginManifestJson,
  type AgentPluginOnlineUpdateEntry,
  type AgentPluginsResult,
  type AgentPluginSource,
  type AgentsIndexV1,
  type HarborAgentPackageV1,
  type HarborError
} from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'

const DEFAULT_ONLINE_AGENTS_INDEX_URL = 'https://itharbors.github.io/plugins/agents-index.json'
const MAX_PLUGIN_TREE_ENTRIES = 2048
const MAX_PLUGIN_TREE_DEPTH = 16
const NODE_BUILTIN_SET = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`))
])

export interface PluginCommandInput {
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly harborHome?: string
  readonly importModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
  readonly esbuildLoader?: () => Promise<unknown>
}

export interface PluginCommandResult {
  readonly exitCode: number
  readonly data?: unknown
  readonly text?: string
  readonly error?: HarborError
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const value = flags[name]
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return undefined
}

function resolveHarborHomePath(override?: string): string {
  const raw = override?.trim() || process.env.HARBOR_HOME?.trim()
  if (raw && raw.length > 0) {
    return path.resolve(raw)
  }
  return path.join(homedir(), '.harbor')
}

function sha256Hex(bytes: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function computeEd25519Fingerprint(pubKey: KeyObject): string {
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Agent plugin publisher key must be Ed25519')
  }
  const spkiDer = pubKey.export({ type: 'spki', format: 'der' })
  return sha256Hex(spkiDer)
}

function resolveTrustedKeyring(): readonly {
  readonly keyFingerprint: string
  readonly publicKey: KeyObject
}[] {
  const rawPems: string[] = [OFFICIAL_AGENT_PLUGIN_PUBLIC_KEY_PEM]
  const envInline = process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEYS?.trim()
  if (envInline) {
    const blocks = envInline.match(
      /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g
    )
    if (blocks) rawPems.push(...blocks.map((b) => b.trim()))
  }
  const envFile = process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEY_FILE?.trim()
  if (envFile) {
    const pem = readFileSync(path.resolve(envFile), 'utf8').trim()
    if (pem) rawPems.push(pem)
  }
  const byFp = new Map<string, { readonly keyFingerprint: string; readonly publicKey: KeyObject }>()
  for (const pem of rawPems) {
    const publicKey = createPublicKey(pem)
    const keyFingerprint = computeEd25519Fingerprint(publicKey)
    if (!byFp.has(keyFingerprint)) {
      byFp.set(keyFingerprint, { keyFingerprint, publicKey })
    }
  }
  return [...byFp.values()]
}

function signPayloadEd25519(
  payloadWithoutSig: Record<string, unknown>,
  privateKeyPem: string
): AgentPackageSignature {
  const priv = createPrivateKey(privateKeyPem)
  if (priv.asymmetricKeyType !== 'ed25519') {
    throw new Error('Signing private key must be Ed25519')
  }
  const pub = createPublicKey(priv)
  const keyFingerprint = computeEd25519Fingerprint(pub)
  const canonical = canonicalizeAgentJson(payloadWithoutSig)
  const sig = sign(null, Buffer.from(canonical, 'utf8'), priv).toString('base64')
  return { keyFingerprint, alg: 'ed25519', sig }
}

function verifyPayloadEd25519(
  payloadWithoutSig: Record<string, unknown>,
  signature: AgentPackageSignature
): { readonly ok: true } | { readonly ok: false; readonly error: HarborError } {
  let keyring: ReturnType<typeof resolveTrustedKeyring>
  try {
    keyring = resolveTrustedKeyring()
  } catch (cause) {
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `公钥环加载失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    }
  }
  const matched = keyring.find((k) => k.keyFingerprint === signature.keyFingerprint)
  if (!matched) {
    return {
      ok: false,
      error: createHarborError(
        'UNAUTHORIZED',
        `签名公钥指纹不在受信任官方公钥环中（fingerprint=${signature.keyFingerprint}）`
      )
    }
  }
  const canonical = canonicalizeAgentJson(payloadWithoutSig)
  let valid = false
  try {
    valid = verify(
      null,
      Buffer.from(canonical, 'utf8'),
      matched.publicKey,
      Buffer.from(signature.sig, 'base64')
    )
  } catch {
    valid = false
  }
  if (!valid) {
    return {
      ok: false,
      error: createHarborError('UNAUTHORIZED', 'Ed25519 数字签名校验失败，拒绝加载被篡改产物')
    }
  }
  return { ok: true }
}

function computePackageContentSha256(manifest: AgentPluginManifestJson, bundle?: string): string {
  const canonical = canonicalizeAgentJson({
    format: HARBOR_AGENT_PACKAGE_FORMAT,
    manifest,
    ...(bundle !== undefined ? { bundle } : {})
  })
  return sha256Hex(Buffer.from(canonical, 'utf8'))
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

async function assertSafePluginTreeLocal(
  resolvedDir: string,
  manifestPath: string,
  enforcePermissions: boolean
): Promise<string | null> {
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
  const walk = async (dirPath: string, depth: number): Promise<string | null> => {
    if (depth > MAX_PLUGIN_TREE_DEPTH) {
      return `未加载：插件目录层级过深（超过 ${MAX_PLUGIN_TREE_DEPTH} 层）：${dirPath}`
    }
    const children = await readdir(dirPath)
    for (const childName of children) {
      if (childName === '.git' || childName === 'node_modules') continue
      visited += 1
      if (visited > MAX_PLUGIN_TREE_ENTRIES) {
        return `未加载：插件目录文件数量超出安全上限（>${MAX_PLUGIN_TREE_ENTRIES}）：${resolvedDir}`
      }
      const childPath = path.join(dirPath, childName)
      const childLst = await lstat(childPath)
      if (childLst.isSymbolicLink()) {
        return `未加载：插件目录内禁止包含软链接：${childPath}`
      }
      if (childLst.isDirectory()) {
        if (enforcePermissions) {
          const permErr = checkPosixOwnerAndWriteBits(childPath, childLst, '插件子目录 ')
          if (permErr) return permErr
        }
        const subErr = await walk(childPath, depth + 1)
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

  return walk(resolvedDir, 1)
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

async function validateFolderLocally(
  targetDir: string,
  pluginSource: AgentPluginSource = 'managed',
  options?: {
    readonly execProbe?: boolean
    readonly allowTypeScriptEntry?: boolean
    readonly enforcePermissions?: boolean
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
    const treeErr = await assertSafePluginTreeLocal(
      resolvedDir,
      manifestPath,
      options?.enforcePermissions ?? true
    )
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
    ...(typeof rawRec?.upgradeHint === 'string' && rawRec.upgradeHint.trim()
      ? { upgradeHint: rawRec.upgradeHint.trim() }
      : {})
  }

  const parsed = AgentPluginManifestJsonSchema.safeParse(rawJson)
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
  if (!CUSTOM_ADAPTER_ID_REGEX.test(m.id)) {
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

  const driver: AgentPluginDriver = m.driver ?? 'custom'
  const supportsStructured = driver === 'pty' ? false : m.supportsStructured ?? true
  const supportsPty = driver === 'pty' ? true : m.supportsPty ?? true
  if (!supportsStructured && !supportsPty) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
        pluginDir: resolvedDir,
        pluginSource,
        reason: 'invalid_manifest',
        message: '未加载：清单配置无效（supportsStructured 与 supportsPty 不能同时为 false）'
      }
    }
  }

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
    ...(m.supportsResume !== undefined ? { supportsResume: m.supportsResume } : {}),
    ...(m.supportsInterrupt !== undefined ? { supportsInterrupt: m.supportsInterrupt } : {}),
    ...(m.supportsConfig !== undefined ? { supportsConfig: m.supportsConfig } : {}),
    ...(m.attachmentCapabilities ? { attachmentCapabilities: m.attachmentCapabilities } : {}),
    ...(m.modelInput ? { modelInput: m.modelInput } : {}),
    ...(m.icon ? { icon: m.icon } : {}),
    ...(m.installHint ? { installHint: m.installHint } : {}),
    ...(m.upgradeHint ? { upgradeHint: m.upgradeHint } : {}),
    ...(m.homepage ? { homepage: m.homepage } : {}),
    source: 'plugin',
    pluginSource,
    pluginDir: resolvedDir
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

function resolveInRepoContractsEntry(pluginDir: string, pluginId: string): string | null {
  if (!isBuiltinAgentKind(pluginId)) return null
  const parent = path.dirname(pluginDir)
  if (path.basename(parent) !== 'agent-adapters') return null
  const repoRoot = path.dirname(parent)
  const tsEntry = path.join(repoRoot, 'contracts', 'index.ts')
  if (existsSync(tsEntry)) return tsEntry
  const jsEntry = path.join(repoRoot, 'contracts', 'dist', 'index.js')
  if (existsSync(jsEntry)) return jsEntry
  return null
}

function extractStaticModuleSpecifiers(code: string): readonly string[] {
  const specs: string[] = []
  const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const match of code.matchAll(staticRe)) {
    if (match[1]) specs.push(match[1])
  }
  for (const match of code.matchAll(dynamicRe)) {
    if (match[1]) specs.push(match[1])
  }
  return specs
}

interface MinimalEsbuildModule {
  build(options: Record<string, unknown>): Promise<{
    readonly outputFiles?: readonly { readonly text: string }[]
  }>
}

async function loadEsbuildOptional(
  customLoader?: () => Promise<unknown>
): Promise<MinimalEsbuildModule | null> {
  try {
    const pkgName = 'esbuild'
    const mod = customLoader ? await customLoader() : await import(pkgName)
    if (isRecord(mod) && typeof mod.build === 'function') {
      return mod as unknown as MinimalEsbuildModule
    }
    if (isRecord(mod) && isRecord(mod.default) && typeof mod.default.build === 'function') {
      return mod.default as unknown as MinimalEsbuildModule
    }
    return null
  } catch {
    return null
  }
}

async function bundleCustomPluginEntry(input: {
  readonly pluginDir: string
  readonly pluginId: string
  readonly entryRealPath: string
  readonly esbuildLoader?: () => Promise<unknown>
}): Promise<{ readonly ok: true; readonly bundle: string } | { readonly ok: false; readonly error: HarborError }> {
  const contractsEntry = resolveInRepoContractsEntry(input.pluginDir, input.pluginId)
  const entrySource = await readFile(input.entryRealPath, 'utf8')

  if (!contractsEntry) {
    const forbidden = extractStaticModuleSpecifiers(entrySource).find((s) =>
      s.startsWith('@harbor/')
    )
    if (forbidden) {
      return {
        ok: false,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `外部第三方插件禁止导入宿主内部包 "${forbidden}"（仅允许 Node 标准库与 AdapterHostContext）`
        )
      }
    }
  }

  const esbuild = await loadEsbuildOptional(input.esbuildLoader)
  if (esbuild) {
    try {
      const boundaryPlugin = {
        name: 'harbor-agent-boundary',
        setup(build: {
          onResolve(
            opts: { readonly filter: RegExp },
            cb: (args: { readonly path: string }) => unknown
          ): void
        }) {
          if (contractsEntry) {
            build.onResolve({ filter: /^@harbor\/contracts$/ }, () => ({
              path: contractsEntry
            }))
            build.onResolve({ filter: /^@harbor\// }, (args) => ({
              errors: [
                {
                  text: `内置适配器打包仅允许内联 @harbor/contracts 纯常量/辅助函数，禁止导入 "${args.path}"`
                }
              ]
            }))
          } else {
            build.onResolve({ filter: /^@harbor\// }, (args) => ({
              errors: [
                {
                  text: `外部第三方插件禁止导入宿主内部包 "${args.path}"（仅允许 Node 标准库与 AdapterHostContext）`
                }
              ]
            }))
          }
        }
      }

      const built = await esbuild.build({
        entryPoints: [input.entryRealPath],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
        target: 'node22',
        logLevel: 'silent',
        external: ['node:*', ...builtinModules],
        plugins: [boundaryPlugin]
      })
      const text = built.outputFiles?.[0]?.text
      if (!text || text.trim().length === 0) {
        return {
          ok: false,
          error: createHarborError('INTERNAL', 'esbuild 打包未生成有效 ESM 代码输出')
        }
      }
      return { ok: true, bundle: text }
    } catch (cause) {
      return {
        ok: false,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `esbuild 打包失败：${cause instanceof Error ? cause.message : String(cause)}`
        )
      }
    }
  }

  // Fallback when esbuild is unavailable: accept single-file .mjs/.js with zero external/relative imports
  if (!/\.(?:mjs|js)$/i.test(input.entryRealPath)) {
    return {
      ok: false,
      error: createHarborError(
        'UNAVAILABLE',
        `当前环境未安装 esbuild，无法编译 "${path.basename(input.entryRealPath)}"；请安装 esbuild 或提供零相对导入的单文件 .mjs`
      )
    }
  }
  const nonBuiltinImport = extractStaticModuleSpecifiers(entrySource).find(
    (spec) => !NODE_BUILTIN_SET.has(spec)
  )
  if (nonBuiltinImport) {
    return {
      ok: false,
      error: createHarborError(
        'UNAVAILABLE',
        `当前环境未安装 esbuild，且入口包含外部或相对导入 "${nonBuiltinImport}"；请安装 esbuild 或预编译为零外部依赖单文件 .mjs`
      )
    }
  }
  return { ok: true, bundle: entrySource }
}

function encodePackageBytes(input: {
  readonly manifest: AgentPluginManifestJson
  readonly bundle?: string
  readonly privateKeyPem?: string
}):
  | {
      readonly ok: true
      readonly bytes: Buffer
      readonly pkg: HarborAgentPackageV1
      readonly fileSha256: string
    }
  | { readonly ok: false; readonly error: HarborError } {
  const driver = input.manifest.driver ?? 'custom'
  const normalizedManifest: AgentPluginManifestJson =
    driver === 'custom'
      ? { ...input.manifest, driver: 'custom', entry: './index.mjs' }
      : (() => {
          const copy = { ...input.manifest, driver } as Record<string, unknown>
          delete copy.entry
          return copy as AgentPluginManifestJson
        })()

  const bundle = driver === 'custom' ? input.bundle : undefined
  if (driver === 'custom' && (!bundle || bundle.trim().length === 0)) {
    return {
      ok: false,
      error: createHarborError('INVALID_ARGUMENT', 'custom 驱动插件打包缺少 bundle 代码载荷')
    }
  }

  const sha256 = computePackageContentSha256(normalizedManifest, bundle)
  const unsigned: Record<string, unknown> = {
    format: HARBOR_AGENT_PACKAGE_FORMAT,
    manifest: normalizedManifest,
    ...(bundle !== undefined ? { bundle } : {}),
    sha256
  }

  let signature: AgentPackageSignature | undefined
  if (input.privateKeyPem) {
    try {
      signature = signPayloadEd25519(unsigned, input.privateKeyPem)
    } catch (cause) {
      return {
        ok: false,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Ed25519 签名失败：${cause instanceof Error ? cause.message : String(cause)}`
        )
      }
    }
  }

  const pkg: HarborAgentPackageV1 = {
    format: HARBOR_AGENT_PACKAGE_FORMAT,
    manifest: normalizedManifest,
    ...(bundle !== undefined ? { bundle } : {}),
    sha256,
    ...(signature ? { signature } : {})
  }

  const jsonBytes = Buffer.from(JSON.stringify(pkg), 'utf8')
  if (jsonBytes.byteLength > MAX_HARBOR_AGENT_UNPACKED_BYTES) {
    return {
      ok: false,
      error: createHarborError('INVALID_ARGUMENT', '插件包解压体积超出 16 MiB 上限')
    }
  }
  const compressed = gzipSync(jsonBytes, { level: 9 })
  if (compressed.byteLength > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
    return {
      ok: false,
      error: createHarborError('INVALID_ARGUMENT', '插件包压缩体积超出 4 MiB 上限')
    }
  }

  return {
    ok: true,
    bytes: compressed,
    pkg,
    fileSha256: sha256Hex(compressed)
  }
}

function decodePackageBytes(
  compressedBytes: Buffer,
  requireSignature: boolean
): { readonly ok: true; readonly pkg: HarborAgentPackageV1 } | { readonly ok: false; readonly error: HarborError } {
  if (compressedBytes.byteLength === 0) {
    return { ok: false, error: createHarborError('INVALID_ARGUMENT', '插件包为空') }
  }
  if (compressedBytes.byteLength > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `插件包体积 (${compressedBytes.byteLength} bytes) 超出 4 MiB 上限`
      )
    }
  }

  let unpacked: Buffer
  try {
    unpacked = gunzipSync(compressedBytes, {
      maxOutputLength: MAX_HARBOR_AGENT_UNPACKED_BYTES
    })
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        code === 'ERR_BUFFER_TOO_LARGE'
          ? '插件包解压体积超出 16 MiB 安全上限'
          : `插件包 Gzip 解压失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    }
  }

  let rawJson: unknown
  try {
    rawJson = JSON.parse(unpacked.toString('utf8'))
  } catch (cause) {
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `插件包 JSON 解析失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    }
  }

  const parsed = HarborAgentPackageV1Schema.safeParse(rawJson)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `插件包格式校验失败（${issue?.path.join('.') || 'package'}: ${issue?.message ?? 'invalid'}）`
      )
    }
  }

  const pkg = parsed.data
  if (!CUSTOM_ADAPTER_ID_REGEX.test(pkg.manifest.id)) {
    return {
      ok: false,
      error: createHarborError('INVALID_ARGUMENT', `插件包 id "${pkg.manifest.id}" 非法`)
    }
  }
  const driver = pkg.manifest.driver ?? 'custom'
  if (driver === 'custom' && (!pkg.bundle || pkg.bundle.trim().length === 0)) {
    return {
      ok: false,
      error: createHarborError('INVALID_ARGUMENT', `custom 插件包 "${pkg.manifest.id}" 缺少 bundle 代码`)
    }
  }
  if (driver !== 'custom' && pkg.bundle !== undefined) {
    return {
      ok: false,
      error: createHarborError('INVALID_ARGUMENT', `${driver} 零代码插件包不应携带 bundle 代码`)
    }
  }

  const expectedHash = computePackageContentSha256(pkg.manifest, pkg.bundle)
  if (pkg.sha256 !== expectedHash) {
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `插件包内容 SHA-256 校验失败：expected=${pkg.sha256}, actual=${expectedHash}`
      )
    }
  }

  if (requireSignature) {
    if (!pkg.signature) {
      return {
        ok: false,
        error: createHarborError('UNAUTHORIZED', `线上插件包 "${pkg.manifest.id}" 缺少官方 Ed25519 签名`)
      }
    }
    const sigRes = verifyPayloadEd25519(
      {
        format: pkg.format,
        manifest: pkg.manifest,
        ...(pkg.bundle !== undefined ? { bundle: pkg.bundle } : {}),
        sha256: pkg.sha256
      },
      pkg.signature
    )
    if (!sigRes.ok) return sigRes
  }

  return { ok: true, pkg }
}

async function stagePackageIntoAgentsDir(
  agentsDir: string,
  pkg: HarborAgentPackageV1
): Promise<
  | { readonly ok: true; readonly destDir: string; readonly entryFile?: string }
  | { readonly ok: false; readonly error: HarborError }
> {
  const id = pkg.manifest.id
  await mkdir(agentsDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await chmod(agentsDir, 0o700).catch(() => {})
  }
  const stagingDir = path.join(agentsDir, `.staging-${id}-${randomUUID()}`)
  const destDir = path.join(agentsDir, id)
  let entryFile: string | undefined

  try {
    await mkdir(stagingDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(stagingDir, 0o700)
    }

    const driver = pkg.manifest.driver ?? 'custom'
    let diskManifest: Record<string, unknown>
    if (driver === 'custom') {
      const bundle = pkg.bundle ?? ''
      const bundleHash = sha256Hex(Buffer.from(bundle, 'utf8'))
      entryFile = `./${bundleHash}.mjs`
      const entryAbs = path.join(stagingDir, `${bundleHash}.mjs`)
      await writeFile(entryAbs, bundle, { encoding: 'utf8', mode: 0o600 })
      if (process.platform !== 'win32') {
        await chmod(entryAbs, 0o600)
      }
      diskManifest = { ...pkg.manifest, driver: 'custom', entry: entryFile }
    } else {
      diskManifest = { ...pkg.manifest, driver }
      delete diskManifest.entry
    }

    const manifestAbs = path.join(stagingDir, 'adapter.json')
    await writeFile(manifestAbs, `${JSON.stringify(diskManifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    if (process.platform !== 'win32') {
      await chmod(manifestAbs, 0o600)
    }

    const validated = await validateFolderLocally(stagingDir, 'managed', {
      enforcePermissions: true
    })
    if (!validated.ok) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      return {
        ok: false,
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message)
      }
    }

    const backupDir = path.join(agentsDir, `.backup-${id}-${randomUUID()}`)
    let movedOld = false
    try {
      await rename(destDir, backupDir)
      movedOld = true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw cause
    }

    try {
      await rename(stagingDir, destDir)
    } catch (cause) {
      if (movedOld) {
        await rename(backupDir, destDir).catch(() => {})
      }
      throw cause
    }
    if (movedOld) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    }

    return { ok: true, destDir, ...(entryFile ? { entryFile } : {}) }
  } catch (cause) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    return {
      ok: false,
      error: createHarborError(
        'INTERNAL',
        `写入受管插件目录失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    }
  }
}

async function normalizeDirectoryPermissionsRecursive(dirPath: string): Promise<void> {
  if (process.platform === 'win32') return
  await chmod(dirPath, 0o700)
  const entries = await readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const childPath = path.join(dirPath, entry.name)
    const lst = await lstat(childPath)
    if (lst.isSymbolicLink()) {
      throw new Error(`插件目录内禁止包含软链接：${childPath}`)
    }
    if (lst.isDirectory()) {
      await normalizeDirectoryPermissionsRecursive(childPath)
    } else if (lst.isFile()) {
      await chmod(childPath, 0o600)
    }
  }
}

function assertSafeOnlineUrl(rawUrl: string): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly error: HarborError } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, error: createHarborError('INVALID_ARGUMENT', `无效的线上插件源 URL：${rawUrl}`) }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: createHarborError('INVALID_ARGUMENT', '线上插件源 URL 禁止内嵌凭据') }
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const isLoopback = host === 'localhost' || host === '::1' || (isIPv4(host) && host.startsWith('127.'))
  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopback)) {
    return { ok: true, url: parsed }
  }
  return {
    ok: false,
    error: createHarborError('INVALID_ARGUMENT', `线上插件源必须使用 HTTPS：${rawUrl}`)
  }
}

async function fetchBoundedOnlineBytes(
  rawUrl: string,
  maxBytes: number
): Promise<{ readonly ok: true; readonly bytes: Buffer } | { readonly ok: false; readonly error: HarborError }> {
  const checked = assertSafeOnlineUrl(rawUrl)
  if (!checked.ok) return checked

  let res: Response
  try {
    res = await fetch(checked.url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000)
    })
  } catch (cause) {
    return {
      ok: false,
      error: createHarborError(
        'UNAVAILABLE',
        `请求线上插件源失败（${rawUrl}）：${cause instanceof Error ? cause.message : String(cause)}`
      )
    }
  }
  if (res.url) {
    const finalCheck = assertSafeOnlineUrl(res.url)
    if (!finalCheck.ok) return finalCheck
  }
  if (!res.ok) {
    return {
      ok: false,
      error: createHarborError('UNAVAILABLE', `线上插件源返回 HTTP ${res.status}（${rawUrl}）`)
    }
  }
  const cl = res.headers.get('content-length')
  if (cl) {
    const len = Number.parseInt(cl, 10)
    if (Number.isFinite(len) && len > maxBytes) {
      return {
        ok: false,
        error: createHarborError('INVALID_ARGUMENT', `线上响应体积 (${len} bytes) 超出上限 (${maxBytes} bytes)`)
      }
    }
  }
  if (!res.body) return { ok: true, bytes: Buffer.alloc(0) }
  const chunks: Buffer[] = []
  let total = 0
  const reader = res.body.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value && value.byteLength > 0) {
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return {
          ok: false,
          error: createHarborError('INVALID_ARGUMENT', `线上响应体积超出安全上限 (${maxBytes} bytes)`)
        }
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  }
  return { ok: true, bytes: Buffer.concat(chunks, total) }
}

async function fetchAndVerifyOnlineIndexLocal(
  overrideUrl?: string
): Promise<{ readonly ok: true; readonly index: AgentsIndexV1; readonly registryUrl: string } | { readonly ok: false; readonly error: HarborError }> {
  const registryUrl =
    overrideUrl?.trim() ||
    process.env.HARBOR_AGENT_PLUGIN_REGISTRY_URL?.trim() ||
    DEFAULT_ONLINE_AGENTS_INDEX_URL
  const fetched = await fetchBoundedOnlineBytes(registryUrl, MAX_AGENTS_INDEX_BYTES)
  if (!fetched.ok) return fetched

  let rawJson: unknown
  try {
    rawJson = JSON.parse(fetched.bytes.toString('utf8'))
  } catch (cause) {
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `线上索引 JSON 解析失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    }
  }

  const parsed = AgentsIndexV1Schema.safeParse(rawJson)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `线上索引格式无效（${issue?.path.join('.') || 'index'}: ${issue?.message ?? 'invalid'}）`
      )
    }
  }
  const index = parsed.data
  const sigRes = verifyPayloadEd25519(
    {
      format: HARBOR_AGENTS_INDEX_FORMAT,
      ...(index.generatedAt !== undefined ? { generatedAt: index.generatedAt } : {}),
      plugins: index.plugins
    },
    index.signature
  )
  if (!sigRes.ok) return sigRes
  return { ok: true, index, registryUrl }
}

async function readOfflineLocalVersions(
  agentsDir: string,
  linksFilePath: string
): Promise<ReadonlyMap<string, string>> {
  const versions = new Map<string, string>()
  for (const builtinId of BUILTIN_AGENT_KINDS) {
    versions.set(builtinId, HARBOR_VERSION)
  }
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const manifestPath = path.join(agentsDir, entry.name, 'adapter.json')
      try {
        const parsed = AgentPluginManifestJsonSchema.safeParse(
          JSON.parse(await readFile(manifestPath, 'utf8'))
        )
        if (parsed.success) {
          versions.set(parsed.data.id, parsed.data.version)
        }
      } catch {
        // Ignore broken folder during offline version scan
      }
    }
  } catch {
    // Ignore missing agentsDir
  }
  const linked = await readLinksFile(linksFilePath)
  for (const linkedDir of linked) {
    try {
      const parsed = AgentPluginManifestJsonSchema.safeParse(
        JSON.parse(await readFile(path.join(linkedDir, 'adapter.json'), 'utf8'))
      )
      if (parsed.success && !versions.has(parsed.data.id)) {
        versions.set(parsed.data.id, parsed.data.version)
      }
    } catch {
      // Ignore broken link
    }
  }
  return versions
}

function evaluateUpdatesAgainstLocalMap(
  index: AgentsIndexV1,
  localVersions: ReadonlyMap<string, string>
): readonly AgentPluginOnlineUpdateEntry[] {
  return index.plugins.map((plugin): AgentPluginOnlineUpdateEntry => {
    const localVersion = localVersions.get(plugin.id) ?? null
    const compat = evaluateAdapterCompatibility({
      adapterApiVersion: plugin.adapterApiVersion,
      minHarborVersion: plugin.minHarborVersion,
      hostApiVersion: ADAPTER_API_VERSION,
      minSupportedMajor: MIN_SUPPORTED_ADAPTER_API_MAJOR,
      harborVersion: HARBOR_VERSION
    })
    if (!compat.compatible) {
      return {
        id: plugin.id,
        displayName: plugin.displayName,
        description: plugin.description,
        ...(plugin.descriptionZh ? { descriptionZh: plugin.descriptionZh } : {}),
        localVersion,
        remoteVersion: plugin.version,
        adapterApiVersion: plugin.adapterApiVersion,
        ...(plugin.minHarborVersion ? { minHarborVersion: plugin.minHarborVersion } : {}),
        ...(plugin.icon ? { icon: plugin.icon } : {}),
        downloadUrl: plugin.downloadUrl,
        sha256: plugin.sha256,
        size: plugin.size,
        status:
          compat.reason === 'incompatible_plugin_too_old'
            ? 'incompatible_plugin_too_old'
            : 'incompatible_host_too_old',
        message: compat.message
      }
    }
    if (!localVersion) {
      return {
        id: plugin.id,
        displayName: plugin.displayName,
        description: plugin.description,
        ...(plugin.descriptionZh ? { descriptionZh: plugin.descriptionZh } : {}),
        localVersion: null,
        remoteVersion: plugin.version,
        adapterApiVersion: plugin.adapterApiVersion,
        ...(plugin.minHarborVersion ? { minHarborVersion: plugin.minHarborVersion } : {}),
        ...(plugin.icon ? { icon: plugin.icon } : {}),
        downloadUrl: plugin.downloadUrl,
        sha256: plugin.sha256,
        size: plugin.size,
        status: 'available_install'
      }
    }
    const cmp = compareSemver(plugin.version, localVersion)
    return {
      id: plugin.id,
      displayName: plugin.displayName,
      description: plugin.description,
      ...(plugin.descriptionZh ? { descriptionZh: plugin.descriptionZh } : {}),
      localVersion,
      remoteVersion: plugin.version,
      adapterApiVersion: plugin.adapterApiVersion,
      ...(plugin.minHarborVersion ? { minHarborVersion: plugin.minHarborVersion } : {}),
      ...(plugin.icon ? { icon: plugin.icon } : {}),
      downloadUrl: plugin.downloadUrl,
      sha256: plugin.sha256,
      size: plugin.size,
      status: cmp !== null && cmp > 0 ? 'update_available' : 'up_to_date'
    }
  })
}

async function readLinksFile(linksPath: string): Promise<string[]> {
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

async function writeLinksFileAtomic(linksPath: string, links: readonly string[]): Promise<void> {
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

function deriveDefaultSlug(dirPath: string): string {
  const base = path
    .basename(path.resolve(dirPath))
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (base.length >= 2 && CUSTOM_ADAPTER_ID_REGEX.test(base) && !isBuiltinAgentKind(base)) {
    return base
  }
  return 'my-custom-agent'
}

function titleFromSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(' ')
}

function renderCustomEntryTemplate(defaultCommand: string): string {
  return `import { spawn } from 'node:child_process'

export function createAdapter(ctx) {
  return {
    async spawnStructured(options) {
      const bin = options.commandOverride ?? ${JSON.stringify(defaultCommand)}
      const args = options.argsOverride ?? ['--json']
      const child = spawn(bin, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ['pipe', 'pipe', 'pipe']
      })

      let turnSeq = 0
      let activeTurnId = 'turn-1'
      const feedLine = ctx.createJsonlLineReader((msg) => {
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'text' || msg.type === 'delta') {
          options.onEvent({
            type: 'message.delta',
            turnId: activeTurnId,
            messageId: \`\${activeTurnId}-msg\`,
            role: 'assistant',
            delta: String(msg.delta ?? msg.text ?? '')
          })
        } else if (msg.type === 'done') {
          options.onEvent({
            type: 'turn.finished',
            turnId: activeTurnId,
            outcome: 'completed'
          })
          options.onEvent({ type: 'session.status', status: 'idle' })
        }
      })

      child.stdout.on('data', feedLine)
      child.on('error', (err) => {
        ctx.logger.warn(\`spawn failed: \${err.message}\`)
        options.onEvent({ type: 'session.status', status: 'error', reason: err.message })
      })
      child.on('close', (code) => {
        feedLine.flush()
        options.onEvent({ type: 'agent.exited', exitCode: code, confirmed: true })
        options.onEvent({ type: 'session.status', status: 'exited' })
      })

      options.onEvent({ type: 'agent.detected', mode: 'structured', confidence: 1, detectedBy: 'adapter' })

      const session = {
        async sendTurn(prompt) {
          turnSeq += 1
          activeTurnId = \`turn-\${turnSeq}\`
          options.onEvent({ type: 'turn.started', turnId: activeTurnId, userPrompt: prompt })
          options.onEvent({ type: 'session.status', status: 'running' })
          child.stdin.write(JSON.stringify({ prompt }) + '\\n')
          return { ok: true, value: undefined }
        },
        async resolveApproval() {
          return { ok: true, value: undefined }
        },
        async stop() {
          child.kill('SIGTERM')
          return { ok: true, value: undefined }
        }
      }

      if (options.initialPrompt) {
        await session.sendTurn(options.initialPrompt)
      }

      return { ok: true, value: session }
    }
  }
}
`
}

function formatPluginsReport(snap: AgentPluginsResult): string {
  const lines: string[] = []
  lines.push(
    `Harbors ${snap.harborVersion} · Adapter API v${snap.hostApiVersion} · Managed dir: ${snap.agentsDir}`
  )
  if (snap.rejected.length > 0) {
    lines.push('')
    lines.push(`Rejected / Incompatible Adapters (${snap.rejected.length}):`)
    for (const r of snap.rejected) {
      const title = r.displayName
        ? `${r.displayName}${r.id ? ` (${r.id})` : ''}`
        : r.id ?? path.basename(r.pluginDir)
      const ver = r.version ? ` v${r.version}` : ''
      lines.push(`  ⚠ ${title}${ver} [${r.reason}] — ${r.message}`)
      lines.push(`    path: ${r.pluginDir}`)
      if (r.upgradeHint) {
        lines.push(`    upgrade: ${r.upgradeHint}`)
      }
    }
  }
  lines.push('')
  lines.push(`Loaded Adapters (${snap.catalog.length}):`)
  for (const entry of snap.catalog) {
    const sourceBadge =
      entry.source === 'builtin'
        ? entry.hasOverride
          ? `hot-updated v${entry.version ?? HARBOR_VERSION} (builtin v${entry.builtinVersion ?? HARBOR_VERSION})`
          : `builtin v${entry.version ?? HARBOR_VERSION}`
        : entry.pluginSource === 'linked'
          ? `linked v${entry.version ?? '0.0.0'} (API ${entry.adapterApiVersion ?? '1.0'})`
          : `custom v${entry.version ?? '0.0.0'} (API ${entry.adapterApiVersion ?? '1.0'})`
    const modes = [
      entry.supportsStructured ? 'structured' : null,
      entry.supportsPty ? 'pty' : null
    ]
      .filter(Boolean)
      .join('+')
    const cliStatus = entry.installed
      ? `installed (${entry.resolvedBinaryPath})`
      : `missing "${entry.defaultCommand}"${entry.installHint ? ` — ${entry.installHint}` : ''}`
    lines.push(`  • ${entry.kind}\t${entry.displayName}\t[${sourceBadge}] (${modes})\t${cliStatus}`)
  }
  return lines.join('\n')
}

function formatUpdatesReport(updates: readonly AgentPluginOnlineUpdateEntry[]): string {
  if (updates.length === 0) {
    return '线上索引暂无可用 Agent 插件条目。'
  }
  const lines: string[] = ['Online Agent Plugin Updates:']
  for (const item of updates) {
    const localLabel = item.localVersion ? `v${item.localVersion}` : 'not installed'
    const statusLabel =
      item.status === 'update_available'
        ? `UPDATE AVAILABLE -> v${item.remoteVersion}`
        : item.status === 'available_install'
          ? `AVAILABLE -> v${item.remoteVersion}`
          : item.status === 'up_to_date'
            ? `up-to-date (v${item.remoteVersion})`
            : `INCOMPATIBLE (v${item.remoteVersion}): ${item.message ?? ''}`
    lines.push(`  • ${item.id}\t${item.displayName}\t[${localLabel}] ${statusLabel}`)
  }
  return lines.join('\n')
}

export async function runAgentPluginSubcommand(
  input: PluginCommandInput,
  isManagedEnv: boolean
): Promise<PluginCommandResult> {
  const sub = input.subcommand!

  if (
    isManagedEnv &&
    (sub === 'install' || sub === 'uninstall' || sub === 'pack' || sub === 'update')
  ) {
    return {
      exitCode: 1,
      error: createHarborError(
        'UNAUTHORIZED',
        '受管 Agent 进程无权打包、安装、热更或卸载 Agent 适配器'
      )
    }
  }

  if (sub === 'init') {
    const targetDir = input.positionals[0] ?? stringFlag(input.flags, 'dir', 'path')
    if (!targetDir) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing target directory. Usage: harbor agent init <dir> [--driver custom|acp|pty] [--id <slug>]'
        )
      }
    }
    const driverRaw = stringFlag(input.flags, 'driver') ?? 'custom'
    if (driverRaw !== 'custom' && driverRaw !== 'acp' && driverRaw !== 'pty') {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Invalid --driver "${driverRaw}". Expected "custom", "acp", or "pty".`
        )
      }
    }
    const slug = stringFlag(input.flags, 'id') ?? deriveDefaultSlug(targetDir)
    const force = Boolean(input.flags.force)
    if (isBuiltinAgentKind(slug) && !force) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Adapter id "${slug}" matches a built-in Harbor engine; choose another slug (or pass --force to create an override template).`
        )
      }
    }
    if (!CUSTOM_ADAPTER_ID_REGEX.test(slug) || (!isBuiltinAgentKind(slug) && !isValidCustomAdapterId(slug))) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Invalid adapter id "${slug}". Expected 2..48 lowercase alphanumeric, "-" or "_" characters.`
        )
      }
    }

    const absDir = path.resolve(targetDir)
    const manifestPath = path.join(absDir, 'adapter.json')
    if (!force) {
      const exists = await stat(manifestPath)
        .then(() => true)
        .catch(() => false)
      if (exists) {
        return {
          exitCode: 1,
          error: createHarborError(
            'CONFLICT',
            `adapter.json already exists in ${absDir} (pass --force to overwrite)`
          )
        }
      }
    }

    const displayName = stringFlag(input.flags, 'name') ?? titleFromSlug(slug)
    const defaultCommand = stringFlag(input.flags, 'command') ?? slug
    await mkdir(absDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(absDir, 0o700).catch(() => {})
    }

    const manifestObj: Record<string, unknown> = {
      id: slug,
      displayName,
      version: '0.1.0',
      adapterApiVersion: ADAPTER_API_VERSION,
      minHarborVersion: HARBOR_VERSION,
      description: `${displayName} CLI coding agent adapter`,
      descriptionZh: `${displayName} CLI 编程代理适配器`,
      driver: driverRaw,
      ...(driverRaw === 'custom' ? { entry: './index.mjs' } : {}),
      defaultCommand,
      defaultArgs: driverRaw === 'acp' ? ['acp'] : [],
      supportsStructured: driverRaw !== 'pty',
      supportsPty: true,
      ...(driverRaw !== 'pty'
        ? {
            supportsResume: false,
            supportsInterrupt: driverRaw === 'acp',
            supportsConfig: driverRaw === 'acp',
            modelInput: 'text'
          }
        : {}),
      installHint: `Install "${defaultCommand}" and ensure it is available on PATH`,
      upgradeHint: `harbor agent pack ${absDir}`
    }

    await writeFile(manifestPath, `${JSON.stringify(manifestObj, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    if (process.platform !== 'win32') {
      await chmod(manifestPath, 0o600).catch(() => {})
    }
    const filesCreated = [manifestPath]
    if (driverRaw === 'custom') {
      const entryPath = path.join(absDir, 'index.mjs')
      await writeFile(entryPath, renderCustomEntryTemplate(defaultCommand), {
        encoding: 'utf8',
        mode: 0o600
      })
      if (process.platform !== 'win32') {
        await chmod(entryPath, 0o600).catch(() => {})
      }
      filesCreated.push(entryPath)
    }

    return {
      exitCode: 0,
      data: { id: slug, driver: driverRaw, pluginDir: absDir, files: filesCreated },
      text: `Initialized ${driverRaw} Agent Adapter "${slug}" in ${absDir}`
    }
  }

  if (sub === 'validate') {
    const targetDir = input.positionals[0] ?? stringFlag(input.flags, 'dir', 'path') ?? '.'
    const execProbe = Boolean(input.flags['exec-probe'])
    const validated = await validateFolderLocally(targetDir, 'managed', {
      execProbe,
      allowTypeScriptEntry: !execProbe,
      enforcePermissions: true,
      harborHome: input.harborHome,
      importModule: input.importModule
    })
    if (!validated.ok) {
      return {
        exitCode: 1,
        data: { valid: false, diagnostic: validated.diagnostic },
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          reason: validated.diagnostic.reason,
          pluginDir: validated.diagnostic.pluginDir,
          ...(validated.diagnostic.upgradeHint ? { upgradeHint: validated.diagnostic.upgradeHint } : {})
        })
      }
    }
    const cliLine = validated.binaryInstalled
      ? `CLI binary "${validated.manifest.defaultCommand}" found at ${validated.resolvedBinaryPath}`
      : `CLI binary "${validated.manifest.defaultCommand}" not currently on PATH (adapter will load with installed=false)`
    const modeLabel = execProbe ? 'static+exec-probe' : 'static-only (no code executed)'
    return {
      exitCode: 0,
      data: {
        valid: true,
        validationMode: execProbe ? 'exec-probe' : 'static',
        manifest: validated.manifest,
        binaryInstalled: validated.binaryInstalled,
        resolvedBinaryPath: validated.resolvedBinaryPath
      },
      text: `✓ Valid Agent Adapter "${validated.manifest.displayName}" (${validated.manifest.kind} v${validated.manifest.version}, API v${validated.manifest.adapterApiVersion}, driver=${validated.manifest.driver}, ${modeLabel})\n  ${cliLine}`
    }
  }

  if (sub === 'pack') {
    const targetDir = input.positionals[0] ?? stringFlag(input.flags, 'dir', 'path') ?? '.'
    const absDir = path.resolve(targetDir)
    const signKeyPath = stringFlag(input.flags, 'sign')
    const outFlag = stringFlag(input.flags, 'out')

    const validated = await validateFolderLocally(absDir, 'managed', {
      execProbe: false,
      allowTypeScriptEntry: true,
      enforcePermissions: false
    })
    if (!validated.ok) {
      return {
        exitCode: 1,
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          reason: validated.diagnostic.reason,
          pluginDir: validated.diagnostic.pluginDir
        })
      }
    }

    let bundle: string | undefined
    if ((validated.manifestJson.driver ?? 'custom') === 'custom') {
      const bundled = await bundleCustomPluginEntry({
        pluginDir: absDir,
        pluginId: validated.manifestJson.id,
        entryRealPath: validated.entryRealPath!,
        esbuildLoader: input.esbuildLoader
      })
      if (!bundled.ok) {
        return { exitCode: 1, error: bundled.error }
      }
      bundle = bundled.bundle
    }

    let privateKeyPem: string | undefined
    if (signKeyPath) {
      try {
        privateKeyPem = await readFile(path.resolve(signKeyPath), 'utf8')
      } catch (cause) {
        return {
          exitCode: 1,
          error: createHarborError(
            'INVALID_ARGUMENT',
            `无法读取签名私钥 "${signKeyPath}"：${cause instanceof Error ? cause.message : String(cause)}`
          )
        }
      }
    }

    const encoded = encodePackageBytes({
      manifest: validated.manifestJson,
      bundle,
      privateKeyPem
    })
    if (!encoded.ok) {
      return { exitCode: 1, error: encoded.error }
    }

    const defaultFileName = `${encoded.pkg.manifest.id}-${encoded.pkg.manifest.version}.harbor-agent`
    let outPath: string
    if (!outFlag) {
      outPath = path.resolve(process.cwd(), defaultFileName)
    } else {
      const candidate = path.resolve(outFlag)
      const isDir = await stat(candidate)
        .then((s) => s.isDirectory())
        .catch(() => false)
      outPath = isDir ? path.join(candidate, defaultFileName) : candidate
    }

    await mkdir(path.dirname(outPath), { recursive: true })
    await writeFile(outPath, encoded.bytes)

    return {
      exitCode: 0,
      data: {
        id: encoded.pkg.manifest.id,
        version: encoded.pkg.manifest.version,
        driver: encoded.pkg.manifest.driver ?? 'custom',
        outPath,
        size: encoded.bytes.byteLength,
        sha256: encoded.fileSha256,
        contentSha256: encoded.pkg.sha256,
        signed: Boolean(encoded.pkg.signature),
        ...(encoded.pkg.signature
          ? { keyFingerprint: encoded.pkg.signature.keyFingerprint }
          : {})
      },
      text: `Packed Agent Adapter "${encoded.pkg.manifest.id}" v${encoded.pkg.manifest.version} -> ${outPath} (${encoded.bytes.byteLength} bytes${encoded.pkg.signature ? `, signed ${encoded.pkg.signature.keyFingerprint.slice(0, 16)}` : ''})`
    }
  }

  if (sub === 'install') {
    const targetRaw = input.positionals[0] ?? stringFlag(input.flags, 'dir', 'path', 'file')
    if (!targetRaw) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing adapter directory or .harbor-agent package file. Usage: harbor agent install <dir|file.harbor-agent> [--link]'
        )
      }
    }
    const absTarget = path.resolve(targetRaw)
    const linkMode = Boolean(input.flags.link)
    const harborHome = resolveHarborHomePath(input.harborHome)
    const agentsDir = path.join(harborHome, 'config', 'agents')
    const linksFilePath = path.join(harborHome, 'config', 'agent-links.json')

    let targetStats: import('node:fs').Stats
    try {
      targetStats = await stat(absTarget)
    } catch {
      return {
        exitCode: 1,
        error: createHarborError('NOT_FOUND', `路径不存在：${absTarget}`)
      }
    }

    // 1. Single-file .harbor-agent package installation
    if (targetStats.isFile()) {
      if (linkMode) {
        return {
          exitCode: 2,
          error: createHarborError(
            'INVALID_ARGUMENT',
            '--link 仅适用于挂载本地开发文件夹；安装 .harbor-agent 插件包请勿传 --link'
          )
        }
      }
      if (targetStats.size > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
        return {
          exitCode: 1,
          error: createHarborError('INVALID_ARGUMENT', '插件包体积超出 4 MiB 安全上限')
        }
      }
      const bytes = await readFile(absTarget)
      const decoded = decodePackageBytes(bytes, false)
      if (!decoded.ok) {
        return { exitCode: 1, error: decoded.error }
      }
      const pkg = decoded.pkg

      const clientRes = await connectRpcClient({ harborHome, autoStart: false })
      if (clientRes.ok) {
        try {
          const rpcRes = await clientRes.value.call<AgentPluginsResult>(
            RPC_METHOD.AGENT_PLUGINS,
            {
              action: 'installPackage',
              packageBase64: bytes.toString('base64')
            }
          )
          if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
          const destDir = path.join(agentsDir, pkg.manifest.id)
          return {
            exitCode: 0,
            data: {
              id: pkg.manifest.id,
              version: pkg.manifest.version,
              mode: 'package',
              pluginDir: destDir,
              hotReloaded: true
            },
            text: `Installed Agent Adapter "${pkg.manifest.id}" v${pkg.manifest.version} from ${absTarget} (hot-loaded into running daemon)`
          }
        } finally {
          await clientRes.value.close()
        }
      }

      const staged = await stagePackageIntoAgentsDir(agentsDir, pkg)
      if (!staged.ok) return { exitCode: 1, error: staged.error }
      return {
        exitCode: 0,
        data: {
          id: pkg.manifest.id,
          version: pkg.manifest.version,
          mode: 'package',
          pluginDir: staged.destDir,
          ...(staged.entryFile ? { entry: staged.entryFile } : {}),
          hotReloaded: false
        },
        text: `Installed Agent Adapter "${pkg.manifest.id}" v${pkg.manifest.version} -> ${staged.destDir}`
      }
    }

    // 2. Directory installation (either --link or managed staging)
    if (linkMode) {
      const validated = await validateFolderLocally(absTarget, 'linked', {
        enforcePermissions: true
      })
      if (!validated.ok) {
        return {
          exitCode: 1,
          error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
            reason: validated.diagnostic.reason,
            pluginDir: validated.diagnostic.pluginDir
          })
        }
      }

      const clientRes = await connectRpcClient({ harborHome, autoStart: false })
      if (clientRes.ok) {
        try {
          const rpcRes = await clientRes.value.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, {
            action: 'installLink',
            targetPath: absTarget
          })
          if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
          const rejectedDiag = rpcRes.value.rejected.find(
            (r) => r.id === validated.manifest.kind || path.resolve(r.pluginDir) === absTarget
          )
          const loadedOk =
            !rejectedDiag && rpcRes.value.catalog.some((c) => c.kind === validated.manifest.kind)
          return {
            exitCode: rejectedDiag ? 1 : 0,
            data: {
              id: validated.manifest.kind,
              mode: 'linked',
              pluginDir: absTarget,
              hotReloaded: loadedOk,
              ...(rejectedDiag ? { rejected: rejectedDiag } : {})
            },
            text: rejectedDiag
              ? `Linked Agent Adapter "${validated.manifest.kind}" -> ${absTarget}, but NOT loaded: ${rejectedDiag.message}`
              : `Linked Agent Adapter "${validated.manifest.kind}" -> ${absTarget} (hot-loaded into running daemon)`,
            ...(rejectedDiag
              ? {
                  error: createHarborError('INVALID_ARGUMENT', rejectedDiag.message, {
                    reason: rejectedDiag.reason,
                    pluginDir: rejectedDiag.pluginDir
                  })
                }
              : {})
          }
        } finally {
          await clientRes.value.close()
        }
      }

      const agentsPrefix = agentsDir.endsWith(path.sep) ? agentsDir : agentsDir + path.sep
      if (absTarget === agentsDir || absTarget.startsWith(agentsPrefix)) {
        return {
          exitCode: 1,
          error: createHarborError(
            'INVALID_ARGUMENT',
            `Directory ${absTarget} is already inside ${agentsDir}; --link is only for external folders.`
          )
        }
      }
      const existing = await readLinksFile(linksFilePath)
      if (!existing.includes(absTarget)) {
        await writeLinksFileAtomic(linksFilePath, [...existing, absTarget])
      }
      return {
        exitCode: 0,
        data: {
          id: validated.manifest.kind,
          mode: 'linked',
          pluginDir: absTarget,
          hotReloaded: false
        },
        text: `Linked Agent Adapter "${validated.manifest.kind}" -> ${absTarget} in ${linksFilePath}`
      }
    }

    // Managed folder install: pack to single-file content-hashed <bundleSha256>.mjs whenever possible!
    const validated = await validateFolderLocally(absTarget, 'managed', {
      allowTypeScriptEntry: true,
      enforcePermissions: true
    })
    if (!validated.ok) {
      return {
        exitCode: 1,
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          reason: validated.diagnostic.reason,
          pluginDir: validated.diagnostic.pluginDir
        })
      }
    }

    let packedForInstall:
      | { readonly bytes: Buffer; readonly pkg: HarborAgentPackageV1 }
      | null = null
    if ((validated.manifestJson.driver ?? 'custom') !== 'custom') {
      const enc = encodePackageBytes({ manifest: validated.manifestJson })
      if (enc.ok) packedForInstall = { bytes: enc.bytes, pkg: enc.pkg }
    } else if (validated.entryRealPath) {
      const bundled = await bundleCustomPluginEntry({
        pluginDir: absTarget,
        pluginId: validated.manifestJson.id,
        entryRealPath: validated.entryRealPath,
        esbuildLoader: input.esbuildLoader
      })
      if (bundled.ok) {
        const enc = encodePackageBytes({
          manifest: validated.manifestJson,
          bundle: bundled.bundle
        })
        if (enc.ok) packedForInstall = { bytes: enc.bytes, pkg: enc.pkg }
      } else if (bundled.error.code === 'INVALID_ARGUMENT') {
        return { exitCode: 1, error: bundled.error }
      }
    }

    if (packedForInstall) {
      const clientRes = await connectRpcClient({ harborHome, autoStart: false })
      if (clientRes.ok) {
        try {
          const rpcRes = await clientRes.value.call<AgentPluginsResult>(
            RPC_METHOD.AGENT_PLUGINS,
            {
              action: 'installPackage',
              packageBase64: packedForInstall.bytes.toString('base64')
            }
          )
          if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
          const destDir = path.join(agentsDir, validated.manifest.kind)
          return {
            exitCode: 0,
            data: {
              id: validated.manifest.kind,
              version: validated.manifest.version,
              mode: 'managed',
              pluginDir: destDir,
              hotReloaded: true
            },
            text: `Installed Agent Adapter "${validated.manifest.kind}" v${validated.manifest.version} to ${destDir} (hot-loaded into running daemon)`
          }
        } finally {
          await clientRes.value.close()
        }
      }

      const staged = await stagePackageIntoAgentsDir(agentsDir, packedForInstall.pkg)
      if (!staged.ok) return { exitCode: 1, error: staged.error }
      return {
        exitCode: 0,
        data: {
          id: validated.manifest.kind,
          version: validated.manifest.version,
          mode: 'managed',
          pluginDir: staged.destDir,
          ...(staged.entryFile ? { entry: staged.entryFile } : {}),
          hotReloaded: false
        },
        text: `Installed Agent Adapter "${validated.manifest.kind}" v${validated.manifest.version} to ${staged.destDir}`
      }
    }

    // Fallback directory staging when esbuild is unavailable on a multi-file JS folder
    await mkdir(agentsDir, { recursive: true, mode: 0o700 })
    const destDir = path.join(agentsDir, validated.manifest.kind)
    const stagingDir = path.join(agentsDir, `.staging-${validated.manifest.kind}-${randomUUID()}`)
    try {
      await cp(absTarget, stagingDir, {
        recursive: true,
        force: true,
        verbatimSymlinks: true,
        filter: (src) => path.basename(src) !== '.git'
      })
      await normalizeDirectoryPermissionsRecursive(stagingDir)
      const recheck = await validateFolderLocally(stagingDir, 'managed', {
        enforcePermissions: true
      })
      if (!recheck.ok) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
        return {
          exitCode: 1,
          error: createHarborError('INVALID_ARGUMENT', recheck.diagnostic.message)
        }
      }
      await rm(destDir, { recursive: true, force: true }).catch(() => {})
      await rename(stagingDir, destDir)
    } catch (cause) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      return {
        exitCode: 1,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `复制插件目录失败：${cause instanceof Error ? cause.message : String(cause)}`
        )
      }
    }

    let hotReloaded = false
    let rejectedDiag: AgentPluginDiagnostic | undefined
    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (clientRes.ok) {
      try {
        const reloadRes = await clientRes.value.call<AgentPluginsResult>(
          RPC_METHOD.AGENT_PLUGINS,
          { action: 'reload' }
        )
        if (reloadRes.ok) {
          rejectedDiag = reloadRes.value.rejected.find(
            (r) =>
              r.id === validated.manifest.kind ||
              path.resolve(r.pluginDir) === path.resolve(destDir)
          )
          hotReloaded =
            !rejectedDiag && reloadRes.value.catalog.some((c) => c.kind === validated.manifest.kind)
        }
      } finally {
        await clientRes.value.close()
      }
    }

    if (rejectedDiag) {
      return {
        exitCode: 1,
        data: {
          id: validated.manifest.kind,
          mode: 'managed',
          pluginDir: destDir,
          hotReloaded: false,
          rejected: rejectedDiag
        },
        error: createHarborError('INVALID_ARGUMENT', rejectedDiag.message)
      }
    }

    return {
      exitCode: 0,
      data: {
        id: validated.manifest.kind,
        version: validated.manifest.version,
        mode: 'managed',
        pluginDir: destDir,
        hotReloaded
      },
      text: `Installed Agent Adapter "${validated.manifest.kind}" to ${destDir}${hotReloaded ? ' (hot-loaded into running daemon)' : ''}`
    }
  }

  if (sub === 'uninstall') {
    const targetId = input.positionals[0] ?? stringFlag(input.flags, 'id', 'plugin')
    if (!targetId) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing adapter ID. Usage: harbor agent uninstall <id> [--purge]'
        )
      }
    }
    const purgeData = Boolean(input.flags.purge)
    const harborHome = resolveHarborHomePath(input.harborHome)
    const isBuiltin = isBuiltinAgentKind(targetId)

    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (clientRes.ok) {
      try {
        const rpcRes = await clientRes.value.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, {
          action: 'uninstall',
          pluginId: targetId,
          ...(purgeData ? { purgeData: true } : {})
        })
        if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
        return {
          exitCode: 0,
          data: {
            id: targetId,
            removed: true,
            restoredBuiltin: isBuiltin,
            purgedData: purgeData,
            hotReloaded: true
          },
          text: isBuiltin
            ? `Restored built-in Agent Adapter "${targetId}" to baseline (hot-reloaded in running daemon)${purgeData ? ' [dataDir purged]' : ''}`
            : `Uninstalled Agent Adapter "${targetId}" (hot-unloaded from running daemon)${purgeData ? ' [dataDir purged]' : ''}`
        }
      } finally {
        await clientRes.value.close()
      }
    }

    // Offline uninstall / built-in restore fallback
    const agentsDir = path.join(harborHome, 'config', 'agents')
    const linksFilePath = path.join(harborHome, 'config', 'agent-links.json')
    const dataRootDir = path.join(harborHome, 'data', 'plugins')
    const currentLinks = await readLinksFile(linksFilePath)
    const remainingLinks: string[] = []
    let unlinked = false
    let resolvedId: string | undefined = CUSTOM_ADAPTER_ID_REGEX.test(targetId)
      ? targetId
      : undefined

    for (const linkedDir of currentLinks) {
      if (path.isAbsolute(targetId) && path.resolve(targetId) === linkedDir) {
        unlinked = true
        try {
          const raw = JSON.parse(
            await readFile(path.join(linkedDir, 'adapter.json'), 'utf8')
          ) as unknown
          if (isRecord(raw) && typeof raw.id === 'string' && CUSTOM_ADAPTER_ID_REGEX.test(raw.id)) {
            resolvedId = raw.id
          }
        } catch {
          // Ignore
        }
        continue
      }
      let linkedId: string | undefined
      try {
        const raw = JSON.parse(await readFile(path.join(linkedDir, 'adapter.json'), 'utf8')) as unknown
        if (isRecord(raw) && typeof raw.id === 'string') linkedId = raw.id.trim()
      } catch {
        // Ignore broken manifest when matching by id
      }
      if (linkedId === targetId) {
        unlinked = true
        resolvedId = linkedId
        continue
      }
      remainingLinks.push(linkedDir)
    }

    const purgeIfRequested = async (id: string | undefined): Promise<void> => {
      if (!purgeData || !id || !CUSTOM_ADAPTER_ID_REGEX.test(id)) return
      const targetDataDir = path.resolve(dataRootDir, id)
      const prefix = dataRootDir.endsWith(path.sep) ? dataRootDir : dataRootDir + path.sep
      if (targetDataDir.startsWith(prefix) && targetDataDir !== dataRootDir) {
        await rm(targetDataDir, { recursive: true, force: true }).catch(() => {})
      }
    }

    if (unlinked) {
      await writeLinksFileAtomic(linksFilePath, remainingLinks)
      await purgeIfRequested(resolvedId)
      return {
        exitCode: 0,
        data: {
          id: resolvedId ?? targetId,
          removed: true,
          restoredBuiltin: isBuiltin,
          purgedData: purgeData,
          mode: 'linked',
          hotReloaded: false
        },
        text: `Unlinked Agent Adapter "${targetId}"${purgeData ? ' [dataDir purged]' : ''}`
      }
    }

    if (CUSTOM_ADAPTER_ID_REGEX.test(targetId)) {
      const managedTarget = path.join(agentsDir, targetId)
      const exists = await stat(managedTarget)
        .then(() => true)
        .catch(() => false)
      if (exists) {
        await rm(managedTarget, { recursive: true, force: true })
        await purgeIfRequested(targetId)
        return {
          exitCode: 0,
          data: {
            id: targetId,
            removed: true,
            restoredBuiltin: isBuiltin,
            purgedData: purgeData,
            mode: 'managed',
            hotReloaded: false
          },
          text: isBuiltin
            ? `Removed hot-update override for built-in "${targetId}" (will use built-in baseline)${purgeData ? ' [dataDir purged]' : ''}`
            : `Removed managed Agent Adapter "${targetId}" from ${managedTarget}${purgeData ? ' [dataDir purged]' : ''}`
        }
      }
    }

    if (isBuiltin) {
      return {
        exitCode: 1,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `内置核心适配器 "${targetId}" 当前未安装热更覆盖版本，不可卸载内置基线`
        )
      }
    }

    return {
      exitCode: 1,
      error: createHarborError('NOT_FOUND', `未找到自定义 Agent 适配器 "${targetId}"`)
    }
  }

  if (sub === 'update') {
    const targetId = input.positionals[0] ?? stringFlag(input.flags, 'id', 'plugin')
    const checkOnly = Boolean(input.flags.check)
    const registryUrl = stringFlag(input.flags, 'registry')
    const harborHome = resolveHarborHomePath(input.harborHome)

    if (targetId && !CUSTOM_ADAPTER_ID_REGEX.test(targetId)) {
      return {
        exitCode: 2,
        error: createHarborError('INVALID_ARGUMENT', `无效的插件 ID "${targetId}"`)
      }
    }

    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (clientRes.ok) {
      try {
        const checkRes = await clientRes.value.call<AgentPluginsResult>(
          RPC_METHOD.AGENT_PLUGINS,
          {
            action: 'checkUpdates',
            ...(registryUrl ? { registryUrl } : {})
          },
          30_000
        )
        if (!checkRes.ok) return { exitCode: 1, error: checkRes.error }
        const allUpdates = checkRes.value.updates ?? []
        const filtered = targetId ? allUpdates.filter((u) => u.id === targetId) : allUpdates
        if (targetId && filtered.length === 0) {
          return {
            exitCode: 1,
            error: createHarborError('NOT_FOUND', `线上索引中未找到适配器 "${targetId}"`)
          }
        }

        if (checkOnly) {
          return {
            exitCode: 0,
            data: { updates: filtered },
            text: formatUpdatesReport(filtered)
          }
        }

        if (targetId) {
          const item = filtered[0]!
          if (
            item.status === 'incompatible_host_too_old' ||
            item.status === 'incompatible_plugin_too_old'
          ) {
            return {
              exitCode: 1,
              error: createHarborError(
                'INVALID_ARGUMENT',
                item.message ?? `线上版本 v${item.remoteVersion} 与当前宿主不兼容`
              )
            }
          }
          if (item.status === 'up_to_date') {
            return {
              exitCode: 0,
              data: { updated: [], updates: filtered },
              text: `"${targetId}" 已是最新版本 (v${item.remoteVersion})`
            }
          }
          const installRes = await clientRes.value.call<AgentPluginsResult>(
            RPC_METHOD.AGENT_PLUGINS,
            {
              action: 'installOnline',
              pluginId: targetId,
              ...(registryUrl ? { registryUrl } : {})
            },
            30_000
          )
          if (!installRes.ok) return { exitCode: 1, error: installRes.error }
          return {
            exitCode: 0,
            data: {
              updated: [{ id: targetId, version: item.remoteVersion }],
              hotReloaded: true,
              snapshot: installRes.value
            },
            text: `Hot-updated "${targetId}" -> v${item.remoteVersion} (zero-restart active in daemon)`
          }
        }

        const candidates = allUpdates.filter((u) => u.status === 'update_available')
        if (candidates.length === 0) {
          return {
            exitCode: 0,
            data: { updated: [], updates: allUpdates },
            text: '所有已安装适配器均已是最新兼容版本。'
          }
        }
        const updatedList: Array<{ readonly id: string; readonly version: string }> = []
        let latestSnap = checkRes.value
        for (const cand of candidates) {
          const installRes = await clientRes.value.call<AgentPluginsResult>(
            RPC_METHOD.AGENT_PLUGINS,
            {
              action: 'installOnline',
              pluginId: cand.id,
              ...(registryUrl ? { registryUrl } : {})
            },
            30_000
          )
          if (!installRes.ok) return { exitCode: 1, error: installRes.error }
          updatedList.push({ id: cand.id, version: cand.remoteVersion })
          latestSnap = installRes.value
        }
        return {
          exitCode: 0,
          data: { updated: updatedList, hotReloaded: true, snapshot: latestSnap },
          text: `Hot-updated ${updatedList.length} adapter(s): ${updatedList.map((u) => `${u.id}@${u.version}`).join(', ')}`
        }
      } finally {
        await clientRes.value.close()
      }
    }

    // Offline update mode
    const agentsDir = path.join(harborHome, 'config', 'agents')
    const linksFilePath = path.join(harborHome, 'config', 'agent-links.json')
    const indexRes = await fetchAndVerifyOnlineIndexLocal(registryUrl)
    if (!indexRes.ok) return { exitCode: 1, error: indexRes.error }

    const localVersions = await readOfflineLocalVersions(agentsDir, linksFilePath)
    const allUpdates = evaluateUpdatesAgainstLocalMap(indexRes.index, localVersions)
    const filtered = targetId ? allUpdates.filter((u) => u.id === targetId) : allUpdates
    if (targetId && filtered.length === 0) {
      return {
        exitCode: 1,
        error: createHarborError('NOT_FOUND', `线上索引中未找到适配器 "${targetId}"`)
      }
    }

    if (checkOnly) {
      return {
        exitCode: 0,
        data: { updates: filtered },
        text: formatUpdatesReport(filtered)
      }
    }

    const toInstall = targetId
      ? filtered.filter(
          (u) => u.status === 'update_available' || u.status === 'available_install'
        )
      : allUpdates.filter((u) => u.status === 'update_available')

    if (targetId) {
      const single = filtered[0]!
      if (
        single.status === 'incompatible_host_too_old' ||
        single.status === 'incompatible_plugin_too_old'
      ) {
        return {
          exitCode: 1,
          error: createHarborError('INVALID_ARGUMENT', single.message ?? '版本不兼容')
        }
      }
      if (single.status === 'up_to_date') {
        return {
          exitCode: 0,
          data: { updated: [], updates: filtered },
          text: `"${targetId}" 已是最新版本 (v${single.remoteVersion})`
        }
      }
    } else if (toInstall.length === 0) {
      return {
        exitCode: 0,
        data: { updated: [], updates: allUpdates },
        text: '所有已安装适配器均已是最新兼容版本。'
      }
    }

    const updatedOffline: Array<{ readonly id: string; readonly version: string }> = []
    for (const item of toInstall) {
      const dl = await fetchBoundedOnlineBytes(item.downloadUrl, MAX_HARBOR_AGENT_PACKAGE_BYTES)
      if (!dl.ok) return { exitCode: 1, error: dl.error }
      if (dl.bytes.byteLength !== item.size) {
        return {
          exitCode: 1,
          error: createHarborError(
            'UNAUTHORIZED',
            `插件包 "${item.id}" 字节数不匹配（expected=${item.size}, actual=${dl.bytes.byteLength}）`
          )
        }
      }
      const actualHash = sha256Hex(dl.bytes)
      if (actualHash !== item.sha256) {
        return {
          exitCode: 1,
          error: createHarborError(
            'UNAUTHORIZED',
            `插件包 "${item.id}" SHA-256 校验失败（expected=${item.sha256}, actual=${actualHash}）`
          )
        }
      }
      const decoded = decodePackageBytes(dl.bytes, true)
      if (!decoded.ok) return { exitCode: 1, error: decoded.error }
      if (
        decoded.pkg.manifest.id !== item.id ||
        decoded.pkg.manifest.version !== item.remoteVersion
      ) {
        return {
          exitCode: 1,
          error: createHarborError('UNAUTHORIZED', '插件包内清单版本与签名索引不一致')
        }
      }
      const staged = await stagePackageIntoAgentsDir(agentsDir, decoded.pkg)
      if (!staged.ok) return { exitCode: 1, error: staged.error }
      updatedOffline.push({ id: item.id, version: item.remoteVersion })
    }

    return {
      exitCode: 0,
      data: { updated: updatedOffline, hotReloaded: false },
      text: `Updated ${updatedOffline.length} adapter(s) offline: ${updatedOffline.map((u) => `${u.id}@${u.version}`).join(', ')}`
    }
  }

  // sub === 'plugins'
  const clientRes = await connectRpcClient({ harborHome: input.harborHome })
  if (!clientRes.ok) return { exitCode: 1, error: clientRes.error }
  try {
    const action = input.flags.reload ? 'reload' : 'list'
    const res = await clientRes.value.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, {
      action
    })
    if (!res.ok) return { exitCode: 1, error: res.error }
    return {
      exitCode: 0,
      data: res.value,
      text: formatPluginsReport(res.value)
    }
  } finally {
    await clientRes.value.close()
  }
}
