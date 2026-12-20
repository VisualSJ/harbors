import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import {
  access,
  chmod,
  cp,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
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
  createHarborError,
  CUSTOM_ADAPTER_ID_REGEX,
  evaluateAdapterCompatibility,
  HARBOR_VERSION,
  isBuiltinAgentKind,
  isValidCustomAdapterId,
  MIN_SUPPORTED_ADAPTER_API_MAJOR,
  RPC_METHOD,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type AgentPluginDiagnostic,
  type AgentPluginDriver,
  type AgentPluginsResult,
  type AgentPluginSource,
  type HarborError
} from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'

export interface PluginCommandInput {
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly harborHome?: string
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

function createCliHostContext(pluginDir: string): AdapterHostContext {
  return {
    apiVersion: ADAPTER_API_VERSION,
    harborVersion: HARBOR_VERSION,
    pluginDir,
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
  options?: { readonly execProbe?: boolean }
): Promise<
  | {
      readonly ok: true
      readonly manifest: AgentAdapterManifest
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
  if (isBuiltinAgentKind(m.id)) {
    return {
      ok: false,
      diagnostic: {
        ...hintBase,
        id: m.id,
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

  if (driver === 'custom') {
    const entryRel = m.entry ?? './index.mjs'
    if (!/\.(?:mjs|js|cjs)$/i.test(entryRel)) {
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
    let entryReal: string
    let entryMtime = 0
    try {
      const entryStat = await stat(candidateEntry)
      if (!entryStat.isFile()) {
        return {
          ok: false,
          diagnostic: {
            ...hintBase,
            id: m.id,
            pluginDir: resolvedDir,
            pluginSource,
            reason: 'invalid_manifest',
            message: `未加载：清单配置无效（入口文件 "${entryRel}" 不是普通文件）`
          }
        }
      }
      entryMtime = Math.trunc(entryStat.mtimeMs)
      entryReal = await realpath(candidateEntry)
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
    if (!entryReal.startsWith(prefix)) {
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
      try {
        const moduleUrl = `${pathToFileURL(entryReal).href}?mtime=${entryMtime}&validate=${Date.now()}`
        let importer: (url: string) => Promise<Record<string, unknown>>
        if (!process.env.VITEST) {
          importer = (u: string) => import(u) as Promise<Record<string, unknown>>
        } else {
          const req = createRequire(import.meta.url)
          const Mod = req('node:module') as {
            new (id: string): { _compile(code: string, filename: string): void; exports: unknown }
          }
          const helper = new Mod('harbor-cli-esm-loader.cjs')
          helper._compile('module.exports = (u) => import(u)', path.join(process.cwd(), 'harbor-cli-esm-loader.cjs'))
          importer = helper.exports as (url: string) => Promise<Record<string, unknown>>
        }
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
          (createFn as (ctx: AdapterHostContext) => unknown)(createCliHostContext(resolvedDir))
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
    manifest,
    binaryInstalled: resolvedBinaryPath !== null,
    resolvedBinaryPath
  }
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
    return [...new Set(arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => path.resolve(x.trim())))]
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
        ? 'builtin'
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

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

interface LocalTrustedPluginEntry {
  readonly sha256: string
  readonly entrySha256?: string
  readonly source?: AgentPluginSource
  readonly trustedAt?: string
}

function checkTrustedFileOwnerAndMode(targetPath: string, info: import('node:fs').Stats): string | null {
  if (process.platform === 'win32') return null
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && info.uid !== uid) {
    return `trusted-plugins.json 属主 UID 不匹配（uid=${info.uid}, expected=${uid}）：${targetPath}`
  }
  if ((info.mode & 0o022) !== 0) {
    return `trusted-plugins.json 存在 group/world 写权限（mode=0o${(info.mode & 0o777).toString(8)}）：${targetPath}`
  }
  return null
}

async function computeFolderTrustSha256(pluginDir: string): Promise<{
  readonly sha256: string
  readonly entrySha256: string
  readonly entryPath: string
}> {
  const manifestPath = path.join(pluginDir, 'adapter.json')
  const manifestRaw = await readFile(manifestPath, 'utf8')
  const parsed = JSON.parse(manifestRaw) as { entry?: unknown }
  const entryRel =
    typeof parsed.entry === 'string' && parsed.entry.trim().length > 0
      ? parsed.entry.trim()
      : './index.mjs'
  const entryPath = path.resolve(pluginDir, entryRel)
  const entryBytes = await readFile(entryPath)
  const manifestHash = createHash('sha256').update(manifestRaw, 'utf8').digest('hex')
  const entryHash = createHash('sha256').update(entryBytes).digest('hex')
  const sha256 = createHash('sha256').update(`${manifestHash}:${entryHash}`, 'utf8').digest('hex')
  return { sha256, entrySha256: entryHash, entryPath }
}

async function readTrustedPluginsLocal(
  trustedPath: string
): Promise<
  | { readonly ok: true; readonly plugins: Record<string, LocalTrustedPluginEntry> }
  | { readonly ok: false; readonly error: string }
> {
  let st: import('node:fs').Stats
  try {
    st = await lstat(trustedPath)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { ok: true, plugins: {} }
    }
    return {
      ok: false,
      error: `无法读取 trusted-plugins.json：${cause instanceof Error ? cause.message : String(cause)}`
    }
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, error: `trusted-plugins.json 禁止为软链接或非常规文件：${trustedPath}` }
  }
  const permErr = checkTrustedFileOwnerAndMode(trustedPath, st)
  if (permErr) return { ok: false, error: permErr }
  try {
    const parsed: unknown = JSON.parse(await readFile(trustedPath, 'utf8'))
    if (!isRecord(parsed) || !isRecord(parsed.plugins)) {
      return { ok: false, error: 'trusted-plugins.json 格式无效（缺少 plugins 对象）' }
    }
    const out: Record<string, LocalTrustedPluginEntry> = {}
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

async function writeTrustedPluginsLocalAtomic(
  trustedPath: string,
  plugins: Readonly<Record<string, LocalTrustedPluginEntry>>
): Promise<void> {
  const dir = path.dirname(trustedPath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tempPath = path.join(dir, `.trusted-plugins-${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tempPath, `${JSON.stringify({ version: 1, plugins }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600)
    }
    await rename(tempPath, trustedPath)
  } catch (cause) {
    await unlink(tempPath).catch(() => {})
    throw cause
  }
}

async function trustFolderPluginLocal(
  trustedPath: string,
  pluginId: string,
  pluginDir: string,
  source: AgentPluginSource
): Promise<
  | { readonly ok: true; readonly sha256: string; readonly entrySha256: string; readonly trustedPath: string }
  | { readonly ok: false; readonly error: string }
> {
  const existing = await readTrustedPluginsLocal(trustedPath)
  if (!existing.ok) return existing
  const digest = await computeFolderTrustSha256(pluginDir)
  await writeTrustedPluginsLocalAtomic(trustedPath, {
    ...existing.plugins,
    [pluginId]: {
      sha256: digest.sha256,
      entrySha256: digest.entrySha256,
      source,
      trustedAt: new Date().toISOString()
    }
  })
  return { ok: true, sha256: digest.sha256, entrySha256: digest.entrySha256, trustedPath }
}

export async function runAgentPluginSubcommand(
  input: PluginCommandInput,
  isManagedEnv: boolean
): Promise<PluginCommandResult> {
  const sub = input.subcommand!

  if (isManagedEnv && (sub === 'install' || sub === 'uninstall' || sub === 'trust')) {
    return {
      exitCode: 1,
      error: createHarborError(
        'UNAUTHORIZED',
        '受管 Agent 进程无权安装、挂载、信任授权或卸载自定义 Agent 适配器'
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
    if (isBuiltinAgentKind(slug)) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `Adapter id "${slug}" is reserved by a built-in Harbor engine; choose another slug.`
        )
      }
    }
    if (!isValidCustomAdapterId(slug)) {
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
    const force = Boolean(input.flags.force)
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
    await mkdir(absDir, { recursive: true })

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
      upgradeHint: `git -C ${absDir} pull`
    }

    await writeFile(manifestPath, `${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8')
    const filesCreated = [manifestPath]
    if (driverRaw === 'custom') {
      const entryPath = path.join(absDir, 'index.mjs')
      await writeFile(entryPath, renderCustomEntryTemplate(defaultCommand), 'utf8')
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
    const validated = await validateFolderLocally(targetDir, 'managed', { execProbe })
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

  if (sub === 'trust') {
    const target = input.positionals[0] ?? stringFlag(input.flags, 'id', 'dir', 'path', 'plugin')
    if (!target) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing adapter ID or directory. Usage: harbor agent trust <id|dir>'
        )
      }
    }
    const harborHome = resolveHarborHomePath(input.harborHome)
    const agentsDir = path.join(harborHome, 'config', 'agents')
    const linksFilePath = path.join(harborHome, 'config', 'agent-links.json')
    const trustedPluginsPath = path.join(harborHome, 'config', 'trusted-plugins.json')

    let pluginDir: string | undefined
    let source: AgentPluginSource = 'managed'
    const asPath = path.resolve(target)
    const targetIsDir = await stat(asPath)
      .then((s) => s.isDirectory())
      .catch(() => false)

    if (targetIsDir && (await stat(path.join(asPath, 'adapter.json')).then((s) => s.isFile()).catch(() => false))) {
      pluginDir = asPath
      const agentsPrefix = agentsDir.endsWith(path.sep) ? agentsDir : agentsDir + path.sep
      source = asPath.startsWith(agentsPrefix) ? 'managed' : 'linked'
    } else {
      const managedCandidate = path.join(agentsDir, target)
      const managedExists = await stat(path.join(managedCandidate, 'adapter.json'))
        .then((s) => s.isFile())
        .catch(() => false)
      if (managedExists) {
        pluginDir = managedCandidate
        source = 'managed'
      } else {
        const linkedDirs = await readLinksFile(linksFilePath)
        for (const linkedDir of linkedDirs) {
          try {
            const raw = JSON.parse(await readFile(path.join(linkedDir, 'adapter.json'), 'utf8')) as unknown
            if (isRecord(raw) && raw.id === target) {
              pluginDir = linkedDir
              source = 'linked'
              break
            }
          } catch {
            // Skip invalid linked manifests
          }
        }
      }
    }

    if (!pluginDir) {
      return {
        exitCode: 1,
        error: createHarborError(
          'NOT_FOUND',
          `未找到自定义 Agent 适配器 "${target}"（请检查 ${agentsDir}、${linksFilePath} 或传入插件目录路径）`
        )
      }
    }

    const validated = await validateFolderLocally(pluginDir, source)
    if (!validated.ok) {
      return {
        exitCode: 1,
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          reason: validated.diagnostic.reason,
          pluginDir: validated.diagnostic.pluginDir
        })
      }
    }

    const { kind, driver } = validated.manifest
    if (driver !== 'custom') {
      return {
        exitCode: 0,
        data: { id: kind, driver, pluginDir, trusted: true, trustRequired: false },
        text: `Adapter "${kind}" (driver=${driver}, path=${pluginDir}) does not require script trust in trusted-plugins.json.`
      }
    }

    const trusted = await trustFolderPluginLocal(trustedPluginsPath, kind, pluginDir, source)
    if (!trusted.ok) {
      return { exitCode: 1, error: createHarborError('INTERNAL', trusted.error) }
    }

    let hotReloaded = false
    let rejectedDiag: AgentPluginDiagnostic | undefined
    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (clientRes.ok) {
      try {
        const reloadRes = await clientRes.value.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, {
          action: 'reload'
        })
        if (reloadRes.ok) {
          rejectedDiag = reloadRes.value.rejected.find(
            (r) => r.id === kind || path.resolve(r.pluginDir) === path.resolve(pluginDir!)
          )
          hotReloaded = !rejectedDiag && reloadRes.value.catalog.some((c) => c.kind === kind)
        }
      } finally {
        await clientRes.value.close()
      }
    }

    const summaryLines = [
      `Trusted Agent Adapter "${kind}"`,
      `  driver: ${driver}`,
      `  path:   ${pluginDir}`,
      `  sha256: ${trusted.sha256}`,
      `  store:  ${trusted.trustedPath}`
    ]
    if (rejectedDiag) {
      summaryLines.push(`  status: rejected on daemon reload (${rejectedDiag.message})`)
      return {
        exitCode: 1,
        data: {
          id: kind,
          driver,
          pluginDir,
          sha256: trusted.sha256,
          trustedPluginsPath: trusted.trustedPath,
          trusted: true,
          hotReloaded: false,
          rejected: rejectedDiag
        },
        text: summaryLines.join('\n'),
        error: createHarborError('INVALID_ARGUMENT', rejectedDiag.message, {
          reason: rejectedDiag.reason,
          pluginDir: rejectedDiag.pluginDir
        })
      }
    }
    if (hotReloaded) {
      summaryLines.push('  status: loaded into running daemon')
    }
    return {
      exitCode: 0,
      data: {
        id: kind,
        driver,
        pluginDir,
        sha256: trusted.sha256,
        trustedPluginsPath: trusted.trustedPath,
        trusted: true,
        hotReloaded
      },
      text: summaryLines.join('\n')
    }
  }

  if (sub === 'install') {
    const targetDir = input.positionals[0] ?? stringFlag(input.flags, 'dir', 'path')
    if (!targetDir) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing adapter directory. Usage: harbor agent install <dir> [--link] [--trust]'
        )
      }
    }
    const absDir = path.resolve(targetDir)
    const linkMode = Boolean(input.flags.link)
    const explicitTrust = Boolean(input.flags.trust)
    const validated = await validateFolderLocally(absDir, linkMode ? 'linked' : 'managed')
    if (!validated.ok) {
      return {
        exitCode: 1,
        error: createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          reason: validated.diagnostic.reason,
          pluginDir: validated.diagnostic.pluginDir
        })
      }
    }

    const harborHome = resolveHarborHomePath(input.harborHome)
    const agentsDir = path.join(harborHome, 'config', 'agents')
    const linksFilePath = path.join(harborHome, 'config', 'agent-links.json')
    const trustedPluginsPath = path.join(harborHome, 'config', 'trusted-plugins.json')
    const needsTrust = validated.manifest.driver === 'custom'

    if (linkMode) {
      const clientRes = await connectRpcClient({ harborHome, autoStart: false })
      if (clientRes.ok) {
        try {
          const rpcRes = await clientRes.value.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, {
            action: 'installLink',
            targetPath: absDir
          })
          if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
          const rejectedDiag = rpcRes.value.rejected.find(
            (r) => r.id === validated.manifest.kind || path.resolve(r.pluginDir) === absDir
          )
          const loadedOk = !rejectedDiag && rpcRes.value.catalog.some((c) => c.kind === validated.manifest.kind)
          return {
            exitCode: rejectedDiag ? 1 : 0,
            data: {
              id: validated.manifest.kind,
              mode: 'linked',
              pluginDir: absDir,
              hotReloaded: loadedOk,
              ...(rejectedDiag ? { rejected: rejectedDiag } : {})
            },
            text: rejectedDiag
              ? `Linked Agent Adapter "${validated.manifest.kind}" -> ${absDir}, but NOT loaded: ${rejectedDiag.message}`
              : `Linked Agent Adapter "${validated.manifest.kind}" -> ${absDir} (hot-loaded into running daemon)`,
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
      if (absDir === agentsDir || absDir.startsWith(agentsPrefix)) {
        return {
          exitCode: 1,
          error: createHarborError(
            'INVALID_ARGUMENT',
            `Directory ${absDir} is already inside ${agentsDir}; --link is only for external folders.`
          )
        }
      }
      const existing = await readLinksFile(linksFilePath)
      if (!existing.includes(absDir)) {
        await writeLinksFileAtomic(linksFilePath, [...existing, absDir])
      }
      let trustedSha256: string | undefined
      if (needsTrust && explicitTrust) {
        const trusted = await trustFolderPluginLocal(
          trustedPluginsPath,
          validated.manifest.kind,
          absDir,
          'linked'
        )
        if (!trusted.ok) {
          return { exitCode: 1, error: createHarborError('INTERNAL', trusted.error) }
        }
        trustedSha256 = trusted.sha256
      }
      const trustHint =
        needsTrust && !explicitTrust
          ? `\n  NOTE: Not yet trusted; daemon will skip loading until you run: harbor agent trust ${validated.manifest.kind} (or re-run with --trust)`
          : trustedSha256
            ? `\n  trusted sha256: ${trustedSha256}`
            : ''
      return {
        exitCode: 0,
        data: {
          id: validated.manifest.kind,
          mode: 'linked',
          pluginDir: absDir,
          trusted: !needsTrust || explicitTrust,
          ...(trustedSha256 ? { sha256: trustedSha256 } : {}),
          hotReloaded: false
        },
        text: `Linked Agent Adapter "${validated.manifest.kind}" -> ${absDir} in ${linksFilePath}${trustHint}`
      }
    }

    // Managed copy install into $HARBOR_HOME/config/agents/<id>
    await mkdir(agentsDir, { recursive: true, mode: 0o700 })
    const destDir = path.join(agentsDir, validated.manifest.kind)
    if (path.resolve(destDir) !== absDir) {
      await rm(destDir, { recursive: true, force: true })
      await cp(absDir, destDir, {
        recursive: true,
        force: true,
        filter: (src) => path.basename(src) !== '.git'
      })
    }

    let trustedSha256: string | undefined
    if (needsTrust && explicitTrust) {
      const trusted = await trustFolderPluginLocal(
        trustedPluginsPath,
        validated.manifest.kind,
        destDir,
        'managed'
      )
      if (!trusted.ok) {
        return { exitCode: 1, error: createHarborError('INTERNAL', trusted.error) }
      }
      trustedSha256 = trusted.sha256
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
            (r) => r.id === validated.manifest.kind || path.resolve(r.pluginDir) === path.resolve(destDir)
          )
          hotReloaded =
            !rejectedDiag && reloadRes.value.catalog.some((c) => c.kind === validated.manifest.kind)
        }
      } finally {
        await clientRes.value.close()
      }
    }

    if (rejectedDiag) {
      const trustNeededMsg =
        needsTrust && !explicitTrust
          ? `\n  Run: harbor agent trust ${validated.manifest.kind} (or re-run install with --trust)`
          : ''
      return {
        exitCode: 0,
        data: {
          id: validated.manifest.kind,
          mode: 'managed',
          pluginDir: destDir,
          trusted: !needsTrust || explicitTrust,
          ...(trustedSha256 ? { sha256: trustedSha256 } : {}),
          hotReloaded: false,
          rejected: rejectedDiag
        },
        text: `Installed Agent Adapter "${validated.manifest.kind}" to ${destDir}, NOT loaded by daemon:\n  ${rejectedDiag.message}${trustNeededMsg}`
      }
    }

    const offlineTrustHint =
      !hotReloaded && needsTrust && !explicitTrust
        ? `\n  NOTE: Not yet trusted; daemon will skip loading until you run: harbor agent trust ${validated.manifest.kind} (or re-run with --trust)`
        : trustedSha256
          ? `\n  trusted sha256: ${trustedSha256}`
          : ''

    return {
      exitCode: 0,
      data: {
        id: validated.manifest.kind,
        mode: 'managed',
        pluginDir: destDir,
        trusted: !needsTrust || explicitTrust,
        ...(trustedSha256 ? { sha256: trustedSha256 } : {}),
        hotReloaded
      },
      text: `Installed Agent Adapter "${validated.manifest.kind}" to ${destDir}${hotReloaded ? ' (hot-loaded into running daemon)' : ''}${offlineTrustHint}`
    }
  }

  if (sub === 'uninstall') {
    const targetId = input.positionals[0] ?? stringFlag(input.flags, 'id', 'plugin')
    if (!targetId) {
      return {
        exitCode: 2,
        error: createHarborError(
          'INVALID_ARGUMENT',
          'Missing adapter ID. Usage: harbor agent uninstall <id>'
        )
      }
    }
    if (isBuiltinAgentKind(targetId)) {
      return {
        exitCode: 1,
        error: createHarborError('INVALID_ARGUMENT', `内置核心适配器 "${targetId}" 不可卸载`)
      }
    }

    const harborHome = resolveHarborHomePath(input.harborHome)
    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (clientRes.ok) {
      try {
        const rpcRes = await clientRes.value.call<AgentPluginsResult>(RPC_METHOD.AGENT_PLUGINS, {
          action: 'uninstall',
          pluginId: targetId
        })
        if (!rpcRes.ok) return { exitCode: 1, error: rpcRes.error }
        return {
          exitCode: 0,
          data: { id: targetId, removed: true, hotReloaded: true },
          text: `Uninstalled Agent Adapter "${targetId}" (hot-unloaded from running daemon)`
        }
      } finally {
        await clientRes.value.close()
      }
    }

    // Offline uninstall fallback
    const agentsDir = path.join(harborHome, 'config', 'agents')
    const linksFilePath = path.join(harborHome, 'config', 'agent-links.json')
    const currentLinks = await readLinksFile(linksFilePath)
    const remainingLinks: string[] = []
    let unlinked = false

    for (const linkedDir of currentLinks) {
      if (path.isAbsolute(targetId) && path.resolve(targetId) === linkedDir) {
        unlinked = true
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
        continue
      }
      remainingLinks.push(linkedDir)
    }

    if (unlinked) {
      await writeLinksFileAtomic(linksFilePath, remainingLinks)
      return {
        exitCode: 0,
        data: { id: targetId, removed: true, mode: 'linked', hotReloaded: false },
        text: `Unlinked external Agent Adapter "${targetId}"`
      }
    }

    if (CUSTOM_ADAPTER_ID_REGEX.test(targetId)) {
      const managedTarget = path.join(agentsDir, targetId)
      const exists = await stat(managedTarget)
        .then(() => true)
        .catch(() => false)
      if (exists) {
        await rm(managedTarget, { recursive: true, force: true })
        return {
          exitCode: 0,
          data: { id: targetId, removed: true, mode: 'managed', hotReloaded: false },
          text: `Removed managed Agent Adapter "${targetId}" from ${managedTarget}`
        }
      }
    }

    return {
      exitCode: 1,
      error: createHarborError('NOT_FOUND', `未找到自定义 Agent 适配器 "${targetId}"`)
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
