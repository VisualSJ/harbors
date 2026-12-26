import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AgentPluginManifestJsonSchema,
  AgentsIndexV1Schema,
  buildUnsignedAgentsIndexPayload,
  BUILTIN_AGENT_KINDS,
  createHarborError,
  DEFAULT_ONLINE_AGENTS_INDEX_URLS,
  HARBOR_VERSION,
  MAX_AGENTS_INDEX_BYTES,
  MAX_HARBOR_AGENT_PACKAGE_BYTES,
  MAX_ONLINE_PLUGIN_REDIRECT_HOPS,
  parseSemverTriplet,
  validateSafeOnlinePluginUrl,
  type AgentPluginOnlineUpdateEntry,
  type AgentsIndexV1,
  type BuiltinAgentKind,
  type HarborAgentPackageV1,
  type HarborError
} from '@harbor/contracts'
import { decodePackageBytes, sha256Hex, verifyPayloadEd25519 } from './plugin-crypto.js'
import { readLinksFile } from './plugin-validate.js'

const BUILTIN_ADAPTER_REL_DIRS: Readonly<Record<BuiltinAgentKind, string>> = {
  antigravity: 'antigravity-adapter',
  codex: 'codex-adapter',
  claude: 'claude-adapter',
  acp: 'acp-adapter',
  generic: 'generic-pty-adapter'
}

export async function fetchBoundedOnlineBytes(
  rawUrl: string,
  maxBytes: number,
  options?: {
    readonly allowLoopback?: boolean
    readonly fetchImpl?: typeof fetch
  }
): Promise<
  { readonly ok: true; readonly bytes: Buffer } | { readonly ok: false; readonly error: HarborError }
> {
  const initialCheck = validateSafeOnlinePluginUrl(rawUrl, {
    allowLoopback: options?.allowLoopback
  })
  if (!initialCheck.ok) {
    return { ok: false, error: createHarborError('INVALID_ARGUMENT', initialCheck.message) }
  }

  const allowLoopback =
    options?.allowLoopback !== undefined
      ? options.allowLoopback && initialCheck.isLoopback
      : initialCheck.isLoopback
  const fetchFn = options?.fetchImpl ?? fetch

  let currentUrl = initialCheck.url
  let res: Response | undefined

  for (let hop = 0; hop <= MAX_ONLINE_PLUGIN_REDIRECT_HOPS; hop += 1) {
    try {
      res = await fetchFn(currentUrl, {
        redirect: 'manual',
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

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {})
      if (hop >= MAX_ONLINE_PLUGIN_REDIRECT_HOPS) {
        return {
          ok: false,
          error: createHarborError(
            'INVALID_ARGUMENT',
            `线上插件源重定向次数超出 ${MAX_ONLINE_PLUGIN_REDIRECT_HOPS} 跳上限（${rawUrl}）`
          )
        }
      }
      const location = res.headers.get('location')?.trim()
      if (!location) {
        return {
          ok: false,
          error: createHarborError('UNAVAILABLE', `线上插件源返回 HTTP ${res.status} 但缺少 Location 头`)
        }
      }
      let nextHref: string
      try {
        nextHref = new URL(location, currentUrl).href
      } catch {
        return {
          ok: false,
          error: createHarborError('INVALID_ARGUMENT', `无效的重定向目标 URL：${location}`)
        }
      }
      const hopCheck = validateSafeOnlinePluginUrl(nextHref, { allowLoopback })
      if (!hopCheck.ok) {
        return { ok: false, error: createHarborError('INVALID_ARGUMENT', hopCheck.message) }
      }
      currentUrl = hopCheck.url
      continue
    }

    break
  }

  if (!res) {
    return {
      ok: false,
      error: createHarborError('UNAVAILABLE', `请求线上插件源未收到响应（${rawUrl}）`)
    }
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
      await res.body?.cancel().catch(() => {})
      return {
        ok: false,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `线上响应体积 (${len} bytes) 超出上限 (${maxBytes} bytes)`
        )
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

export async function fetchAndVerifyOnlineIndexLocal(
  overrideUrl?: string,
  fetchImpl?: typeof fetch
): Promise<
  | {
      readonly ok: true
      readonly index: AgentsIndexV1
      readonly registryUrl: string
      readonly allowLoopback: boolean
    }
  | { readonly ok: false; readonly error: HarborError }
> {
  const explicitUrl =
    overrideUrl?.trim() || process.env.HARBOR_AGENT_PLUGIN_REGISTRY_URL?.trim() || ''
  const candidateUrls: readonly string[] = explicitUrl
    ? [explicitUrl]
    : DEFAULT_ONLINE_AGENTS_INDEX_URLS
  const isExplicit = Boolean(explicitUrl)

  let registryUrl = candidateUrls[0]!
  let allowLoopback = false
  let fetchedBytes: Buffer | undefined

  for (let idx = 0; idx < candidateUrls.length; idx += 1) {
    const candidateUrl = candidateUrls[idx]!
    const initialCheck = validateSafeOnlinePluginUrl(candidateUrl)
    if (!initialCheck.ok) {
      return { ok: false, error: createHarborError('INVALID_ARGUMENT', initialCheck.message) }
    }
    const fetched = await fetchBoundedOnlineBytes(candidateUrl, MAX_AGENTS_INDEX_BYTES, {
      allowLoopback: initialCheck.isLoopback,
      fetchImpl
    })
    if (fetched.ok) {
      registryUrl = candidateUrl
      allowLoopback = initialCheck.isLoopback
      fetchedBytes = fetched.bytes
      break
    }
    const hasMoreFallbacks = !isExplicit && idx < candidateUrls.length - 1
    if (!hasMoreFallbacks || fetched.error.code !== 'UNAVAILABLE') {
      return fetched
    }
  }

  if (!fetchedBytes) {
    return {
      ok: false,
      error: createHarborError('UNAVAILABLE', `请求线上插件源失败（${registryUrl}）`)
    }
  }

  let rawJson: unknown
  try {
    rawJson = JSON.parse(fetchedBytes.toString('utf8'))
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
    buildUnsignedAgentsIndexPayload({
      generatedAt: index.generatedAt,
      plugins: index.plugins
    }),
    index.signature
  )
  if (!sigRes.ok) return sigRes

  for (const entry of index.plugins) {
    const dlCheck = validateSafeOnlinePluginUrl(entry.downloadUrl, { allowLoopback })
    if (!dlCheck.ok) {
      return {
        ok: false,
        error: createHarborError(
          'INVALID_ARGUMENT',
          `线上索引插件 "${entry.id}" downloadUrl 不安全：${dlCheck.message}`
        )
      }
    }
  }

  return { ok: true, index, registryUrl, allowLoopback }
}

export async function downloadAndVerifyOnlinePackageLocal(
  item: AgentPluginOnlineUpdateEntry,
  options?: {
    readonly allowLoopback?: boolean
    readonly fetchImpl?: typeof fetch
  }
): Promise<
  { readonly ok: true; readonly pkg: HarborAgentPackageV1 } | { readonly ok: false; readonly error: HarborError }
> {
  const dl = await fetchBoundedOnlineBytes(item.downloadUrl, MAX_HARBOR_AGENT_PACKAGE_BYTES, {
    allowLoopback: options?.allowLoopback,
    fetchImpl: options?.fetchImpl
  })
  if (!dl.ok) return dl
  if (dl.bytes.byteLength !== item.size) {
    return {
      ok: false,
      error: createHarborError(
        'UNAUTHORIZED',
        `插件包 "${item.id}" 字节数不匹配（expected=${item.size}, actual=${dl.bytes.byteLength}）`
      )
    }
  }
  const actualHash = sha256Hex(dl.bytes)
  if (actualHash !== item.sha256) {
    return {
      ok: false,
      error: createHarborError(
        'UNAUTHORIZED',
        `插件包 "${item.id}" SHA-256 校验失败（expected=${item.sha256}, actual=${actualHash}）`
      )
    }
  }
  const decoded = decodePackageBytes(dl.bytes, true)
  if (!decoded.ok) return decoded
  if (
    decoded.pkg.manifest.id !== item.id ||
    decoded.pkg.manifest.version !== item.remoteVersion
  ) {
    return {
      ok: false,
      error: createHarborError('UNAUTHORIZED', '插件包内清单版本与签名索引不一致')
    }
  }
  return decoded
}

async function readBundledBuiltinVersions(): Promise<ReadonlyMap<BuiltinAgentKind, string>> {
  const out = new Map<BuiltinAgentKind, string>()
  const selfDir = path.dirname(fileURLToPath(import.meta.url))
  const searchRoots: string[] = []
  let cursor = selfDir
  for (let depth = 0; depth < 6; depth += 1) {
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    searchRoots.push(parent)
    cursor = parent
  }

  for (const builtinId of BUILTIN_AGENT_KINDS) {
    const subDir = BUILTIN_ADAPTER_REL_DIRS[builtinId]
    let resolvedVersion: string | undefined
    for (const rootCandidate of searchRoots) {
      for (const candidatePath of [
        path.join(rootCandidate, 'agent-adapters', 'dist', subDir, 'adapter.json'),
        path.join(rootCandidate, 'agent-adapters', subDir, 'adapter.json')
      ]) {
        try {
          const raw = JSON.parse(await readFile(candidatePath, 'utf8')) as { version?: unknown }
          if (typeof raw?.version === 'string' && parseSemverTriplet(raw.version) !== null) {
            resolvedVersion = raw.version.trim()
            break
          }
        } catch {
          // continue searching candidate roots
        }
      }
      if (resolvedVersion) break
    }
    out.set(builtinId, resolvedVersion ?? HARBOR_VERSION)
  }
  return out
}

export async function readOfflineLocalVersions(
  agentsDir: string,
  linksFilePath: string
): Promise<ReadonlyMap<string, string>> {
  const versions = new Map<string, string>()
  const builtinVersions = await readBundledBuiltinVersions()
  for (const builtinId of BUILTIN_AGENT_KINDS) {
    versions.set(builtinId, builtinVersions.get(builtinId) ?? HARBOR_VERSION)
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
