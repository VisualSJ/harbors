import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
  type KeyObject
} from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  ADAPTER_API_VERSION,
  AgentPluginManifestJsonSchema,
  AgentsIndexV1Schema,
  canonicalizeAgentJson,
  compareSemver,
  createHarborError,
  CUSTOM_ADAPTER_ID_REGEX,
  err,
  evaluateAdapterCompatibility,
  HARBOR_AGENT_PACKAGE_FORMAT,
  HARBOR_AGENTS_INDEX_FORMAT,
  HARBOR_VERSION,
  HarborAgentPackageV1Schema,
  MAX_AGENTS_INDEX_BYTES,
  MAX_HARBOR_AGENT_PACKAGE_BYTES,
  MAX_HARBOR_AGENT_UNPACKED_BYTES,
  MIN_SUPPORTED_ADAPTER_API_MAJOR,
  OFFICIAL_AGENT_PLUGIN_PUBLIC_KEY_PEM,
  ok,
  type AgentCatalogEntry,
  type AgentPackageSignature,
  type AgentPluginManifestJson,
  type AgentPluginOnlineUpdateEntry,
  type AgentsIndexPluginEntry,
  type AgentsIndexV1,
  type HarborAgentPackageV1,
  type Result
} from '@harbor/contracts'
import { validateAgentPluginFolder } from './loader.js'

export const DEFAULT_ONLINE_AGENTS_INDEX_URL =
  'https://itharbors.github.io/plugins/agents-index.json'

export function computeBufferSha256(bytes: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function computeEd25519KeyFingerprint(publicKeyPemOrObj: string | Buffer | KeyObject): string {
  const pubKey =
    typeof publicKeyPemOrObj === 'string' || Buffer.isBuffer(publicKeyPemOrObj)
      ? createPublicKey(publicKeyPemOrObj)
      : publicKeyPemOrObj
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Agent plugin publisher key must be Ed25519')
  }
  const spkiDer = pubKey.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(spkiDer).digest('hex')
}

export function resolveOfficialAgentKeyring(extraPublicKeyPems?: readonly string[]): readonly {
  readonly keyFingerprint: string
  readonly publicKey: KeyObject
  readonly pem: string
}[] {
  const rawPems: string[] = [OFFICIAL_AGENT_PLUGIN_PUBLIC_KEY_PEM]
  if (extraPublicKeyPems) {
    for (const pem of extraPublicKeyPems) {
      if (typeof pem === 'string' && pem.trim()) rawPems.push(pem.trim())
    }
  }
  const envInline = process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEYS?.trim()
  if (envInline) {
    const blocks = envInline.match(
      /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g
    )
    if (blocks) {
      rawPems.push(...blocks.map((b) => b.trim()))
    }
  }
  const envFile = process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEY_FILE?.trim()
  if (envFile) {
    const content = readFileSync(path.resolve(envFile), 'utf8').trim()
    if (content) rawPems.push(content)
  }

  const byFp = new Map<string, { readonly keyFingerprint: string; readonly publicKey: KeyObject; readonly pem: string }>()
  for (const pem of rawPems) {
    const publicKey = createPublicKey(pem)
    const keyFingerprint = computeEd25519KeyFingerprint(publicKey)
    if (!byFp.has(keyFingerprint)) {
      byFp.set(keyFingerprint, { keyFingerprint, publicKey, pem })
    }
  }
  return [...byFp.values()]
}

export function signAgentPayloadEd25519(
  payloadWithoutSig: Record<string, unknown>,
  privateKeyPem: string
): AgentPackageSignature {
  const privKey = createPrivateKey(privateKeyPem)
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Agent plugin signing key must be Ed25519')
  }
  const pubKey = createPublicKey(privKey)
  const keyFingerprint = computeEd25519KeyFingerprint(pubKey)
  const canonical = canonicalizeAgentJson(payloadWithoutSig)
  const sig = sign(null, Buffer.from(canonical, 'utf8'), privKey).toString('base64')
  return {
    keyFingerprint,
    alg: 'ed25519',
    sig
  }
}

export function verifyAgentPayloadEd25519(
  payloadWithoutSig: Record<string, unknown>,
  signature: AgentPackageSignature,
  trustedPublicKeyPems?: readonly string[]
): Result<{ readonly keyFingerprint: string }> {
  let keyring: ReturnType<typeof resolveOfficialAgentKeyring>
  try {
    keyring = resolveOfficialAgentKeyring(trustedPublicKeyPems)
  } catch (cause) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `公钥环加载失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    )
  }
  const matched = keyring.find((k) => k.keyFingerprint === signature.keyFingerprint)
  if (!matched) {
    return err(
      createHarborError(
        'UNAUTHORIZED',
        `签名公钥指纹不在受信任官方公钥环中（fingerprint=${signature.keyFingerprint}）`
      )
    )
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
    return err(createHarborError('UNAUTHORIZED', 'Ed25519 数字签名校验失败，拒绝加载可能被篡改的产物'))
  }
  return ok({ keyFingerprint: matched.keyFingerprint })
}

export function computeHarborAgentPackageContentSha256(
  manifest: AgentPluginManifestJson,
  bundle?: string
): string {
  const canonical = canonicalizeAgentJson({
    format: HARBOR_AGENT_PACKAGE_FORMAT,
    manifest,
    ...(bundle !== undefined ? { bundle } : {})
  })
  return computeBufferSha256(Buffer.from(canonical, 'utf8'))
}

export function encodeHarborAgentPackage(input: {
  readonly manifest: AgentPluginManifestJson
  readonly bundle?: string
  readonly privateKeyPem?: string
}): Result<{
  readonly bytes: Buffer
  readonly pkg: HarborAgentPackageV1
  readonly fileSha256: string
}> {
  const parsedManifest = AgentPluginManifestJsonSchema.safeParse(input.manifest)
  if (!parsedManifest.success) {
    const issue = parsedManifest.error.issues[0]
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `打包清单校验失败：${issue?.path.join('.') || 'manifest'}: ${issue?.message ?? 'invalid'}`
      )
    )
  }
  const manifest = parsedManifest.data
  if (!CUSTOM_ADAPTER_ID_REGEX.test(manifest.id)) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件 id "${manifest.id}" 须匹配 /^[a-z0-9][a-z0-9-_]{1,47}$/`
      )
    )
  }
  const driver = manifest.driver ?? 'custom'
  if (driver === 'custom') {
    if (typeof input.bundle !== 'string' || input.bundle.trim().length === 0) {
      return err(
        createHarborError('INVALID_ARGUMENT', `custom 驱动插件 "${manifest.id}" 打包缺少 bundle 代码载荷`)
      )
    }
  } else if (input.bundle !== undefined) {
    return err(
      createHarborError('INVALID_ARGUMENT', `${driver} 零代码驱动插件不应包含 JS bundle 载荷`)
    )
  }

  const normalizedManifest: AgentPluginManifestJson =
    driver === 'custom'
      ? { ...manifest, driver: 'custom', entry: './index.mjs' }
      : (() => {
          const copy = { ...manifest, driver } as Record<string, unknown>
          delete copy.entry
          return copy as AgentPluginManifestJson
        })()

  const bundle = driver === 'custom' ? input.bundle : undefined
  const sha256 = computeHarborAgentPackageContentSha256(normalizedManifest, bundle)
  const unsignedPayload: Record<string, unknown> = {
    format: HARBOR_AGENT_PACKAGE_FORMAT,
    manifest: normalizedManifest,
    ...(bundle !== undefined ? { bundle } : {}),
    sha256
  }

  let signature: AgentPackageSignature | undefined
  if (input.privateKeyPem) {
    try {
      signature = signAgentPayloadEd25519(unsignedPayload, input.privateKeyPem)
    } catch (cause) {
      return err(
        createHarborError(
          'INVALID_ARGUMENT',
          `Ed25519 签名失败：${cause instanceof Error ? cause.message : String(cause)}`
        )
      )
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
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包解压体积 (${jsonBytes.byteLength} bytes) 超出 16 MiB 上限`
      )
    )
  }
  const compressed = gzipSync(jsonBytes, { level: 9 })
  if (compressed.byteLength > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包压缩体积 (${compressed.byteLength} bytes) 超出 4 MiB 上限`
      )
    )
  }
  return ok({
    bytes: compressed,
    pkg,
    fileSha256: computeBufferSha256(compressed)
  })
}

export function decodeHarborAgentPackage(
  compressedBytes: Buffer,
  options?: {
    readonly requireSignature?: boolean
    readonly trustedPublicKeyPems?: readonly string[]
  }
): Result<HarborAgentPackageV1> {
  if (!Buffer.isBuffer(compressedBytes) || compressedBytes.byteLength === 0) {
    return err(createHarborError('INVALID_ARGUMENT', '插件包为空'))
  }
  if (compressedBytes.byteLength > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包体积 (${compressedBytes.byteLength} bytes) 超出 4 MiB 上限`
      )
    )
  }

  let unpacked: Buffer
  try {
    unpacked = gunzipSync(compressedBytes, {
      maxOutputLength: MAX_HARBOR_AGENT_UNPACKED_BYTES
    })
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      return err(createHarborError('INVALID_ARGUMENT', '插件包解压体积超出 16 MiB 安全上限'))
    }
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包 Gzip 解压失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    )
  }

  let rawJson: unknown
  try {
    rawJson = JSON.parse(unpacked.toString('utf8'))
  } catch (cause) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包 JSON 解析失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    )
  }

  const parsed = HarborAgentPackageV1Schema.safeParse(rawJson)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包格式校验失败（${issue?.path.join('.') || 'package'}: ${issue?.message ?? 'invalid'}）`
      )
    )
  }

  const pkg = parsed.data
  if (!CUSTOM_ADAPTER_ID_REGEX.test(pkg.manifest.id)) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包 id "${pkg.manifest.id}" 非法，须匹配 /^[a-z0-9][a-z0-9-_]{1,47}$/`
      )
    )
  }

  const driver = pkg.manifest.driver ?? 'custom'
  if (driver === 'custom') {
    if (typeof pkg.bundle !== 'string' || pkg.bundle.trim().length === 0) {
      return err(
        createHarborError('INVALID_ARGUMENT', `custom 驱动插件包 "${pkg.manifest.id}" 缺少 bundle 代码载荷`)
      )
    }
  } else if (pkg.bundle !== undefined) {
    return err(
      createHarborError('INVALID_ARGUMENT', `${driver} 零代码驱动插件包不应携带 bundle 代码载荷`)
    )
  }

  const expectedSha256 = computeHarborAgentPackageContentSha256(pkg.manifest, pkg.bundle)
  if (pkg.sha256 !== expectedSha256) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包内容 SHA-256 校验失败（可能已损坏或被篡改）：expected=${pkg.sha256}, actual=${expectedSha256}`
      )
    )
  }

  if (options?.requireSignature) {
    if (!pkg.signature) {
      return err(createHarborError('UNAUTHORIZED', `线上插件包 "${pkg.manifest.id}" 缺少官方 Ed25519 签名`))
    }
    const sigCheck = verifyAgentPayloadEd25519(
      {
        format: pkg.format,
        manifest: pkg.manifest,
        ...(pkg.bundle !== undefined ? { bundle: pkg.bundle } : {}),
        sha256: pkg.sha256
      },
      pkg.signature,
      options.trustedPublicKeyPems
    )
    if (!sigCheck.ok) return sigCheck
  }

  return ok(pkg)
}

export async function installHarborAgentPackageToDirectory(
  agentsDir: string,
  pkg: HarborAgentPackageV1,
  options?: {
    readonly hostApiVersion?: string
    readonly minSupportedMajor?: number
    readonly harborVersion?: string
  }
): Promise<
  Result<{
    readonly pluginId: string
    readonly version: string
    readonly destDir: string
    readonly entryFile?: string
  }>
> {
  const id = pkg.manifest.id
  if (!CUSTOM_ADAPTER_ID_REGEX.test(id)) {
    return err(createHarborError('INVALID_ARGUMENT', `非法插件 id "${id}"`))
  }
  const resolvedAgentsDir = path.resolve(agentsDir)
  await mkdir(resolvedAgentsDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await chmod(resolvedAgentsDir, 0o700).catch(() => {})
  }

  const stagingDir = path.join(resolvedAgentsDir, `.staging-${id}-${randomUUID()}`)
  const destDir = path.join(resolvedAgentsDir, id)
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
      const bundleHash = computeBufferSha256(Buffer.from(bundle, 'utf8'))
      entryFile = `./${bundleHash}.mjs`
      const entryAbs = path.join(stagingDir, `${bundleHash}.mjs`)
      await writeFile(entryAbs, bundle, { encoding: 'utf8', mode: 0o600 })
      if (process.platform !== 'win32') {
        await chmod(entryAbs, 0o600)
      }
      diskManifest = {
        ...pkg.manifest,
        driver: 'custom',
        entry: entryFile
      }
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

    const validated = await validateAgentPluginFolder(stagingDir, {
      pluginSource: 'managed',
      executeEntry: false,
      hostApiVersion: options?.hostApiVersion ?? ADAPTER_API_VERSION,
      minSupportedMajor: options?.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR,
      harborVersion: options?.harborVersion ?? HARBOR_VERSION
    })
    if (!validated.ok) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      return err(
        createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          diagnostic: validated.diagnostic as unknown as Record<string, unknown>
        })
      )
    }

    const backupDir = path.join(resolvedAgentsDir, `.backup-${id}-${randomUUID()}`)
    let movedExisting = false
    try {
      await rename(destDir, backupDir)
      movedExisting = true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw cause
      }
    }

    try {
      await rename(stagingDir, destDir)
    } catch (cause) {
      if (movedExisting) {
        await rename(backupDir, destDir).catch(() => {})
      }
      throw cause
    }

    if (movedExisting) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    }

    return ok({
      pluginId: id,
      version: pkg.manifest.version,
      destDir,
      ...(entryFile ? { entryFile } : {})
    })
  } catch (cause) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    return err(
      createHarborError(
        'INTERNAL',
        `写入插件目录失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    )
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (lower === 'localhost' || lower === '::1') return true
  return isIPv4(lower) && lower.startsWith('127.')
}

export function assertSafeRegistryUrl(rawUrl: string): Result<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return err(createHarborError('INVALID_ARGUMENT', `无效的线上插件源 URL：${rawUrl}`))
  }
  if (parsed.username || parsed.password) {
    return err(createHarborError('INVALID_ARGUMENT', '线上插件源 URL 禁止包含内嵌认证凭据'))
  }
  if (parsed.protocol === 'https:') {
    return ok(parsed)
  }
  if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
    return ok(parsed)
  }
  return err(
    createHarborError(
      'INVALID_ARGUMENT',
      `线上插件源必须使用 HTTPS（仅本机回环测试允许 http://127.0.0.1）：${rawUrl}`
    )
  )
}

export async function fetchBoundedBytes(
  rawUrl: string,
  maxBytes: number,
  timeoutMs = 15_000
): Promise<Result<Buffer>> {
  const urlCheck = assertSafeRegistryUrl(rawUrl)
  if (!urlCheck.ok) return urlCheck

  let response: Response
  try {
    response = await fetch(urlCheck.value, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (cause) {
    return err(
      createHarborError(
        'UNAVAILABLE',
        `请求线上插件源失败（${rawUrl}）：${cause instanceof Error ? cause.message : String(cause)}`
      )
    )
  }

  if (response.url) {
    const finalCheck = assertSafeRegistryUrl(response.url)
    if (!finalCheck.ok) return finalCheck
  }

  if (!response.ok) {
    return err(
      createHarborError(
        'UNAVAILABLE',
        `线上插件源返回 HTTP ${response.status}（${rawUrl}）`
      )
    )
  }

  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(declared) && declared > maxBytes) {
      return err(
        createHarborError(
          'INVALID_ARGUMENT',
          `线上响应体积 (${declared} bytes) 超出安全上限 (${maxBytes} bytes)`
        )
      )
    }
  }

  if (!response.body) {
    return ok(Buffer.alloc(0))
  }

  const chunks: Buffer[] = []
  let total = 0
  const reader = response.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          return err(
            createHarborError(
              'INVALID_ARGUMENT',
              `线上响应流超出安全上限 (${maxBytes} bytes)，已中止下载`
            )
          )
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    }
  } catch (cause) {
    return err(
      createHarborError(
        'UNAVAILABLE',
        `读取线上响应失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    )
  }
  return ok(Buffer.concat(chunks, total))
}

export function resolveOnlineRegistryUrl(overrideUrl?: string): string {
  const trimmed = overrideUrl?.trim() || process.env.HARBOR_AGENT_PLUGIN_REGISTRY_URL?.trim()
  return trimmed || DEFAULT_ONLINE_AGENTS_INDEX_URL
}

export async function fetchVerifiedAgentsIndex(options?: {
  readonly registryUrl?: string
  readonly trustedPublicKeyPems?: readonly string[]
  readonly timeoutMs?: number
}): Promise<Result<{ readonly index: AgentsIndexV1; readonly registryUrl: string }>> {
  const registryUrl = resolveOnlineRegistryUrl(options?.registryUrl)
  const fetched = await fetchBoundedBytes(registryUrl, MAX_AGENTS_INDEX_BYTES, options?.timeoutMs)
  if (!fetched.ok) return fetched

  let rawJson: unknown
  try {
    rawJson = JSON.parse(fetched.value.toString('utf8'))
  } catch (cause) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `线上索引 agents-index.json JSON 解析失败：${cause instanceof Error ? cause.message : String(cause)}`
      )
    )
  }

  const parsed = AgentsIndexV1Schema.safeParse(rawJson)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `线上索引格式无效（${issue?.path.join('.') || 'index'}: ${issue?.message ?? 'invalid'}）`
      )
    )
  }

  const index = parsed.data
  const unsignedIndex: Record<string, unknown> = {
    format: HARBOR_AGENTS_INDEX_FORMAT,
    ...(index.generatedAt !== undefined ? { generatedAt: index.generatedAt } : {}),
    plugins: index.plugins
  }

  const sigRes = verifyAgentPayloadEd25519(
    unsignedIndex,
    index.signature,
    options?.trustedPublicKeyPems
  )
  if (!sigRes.ok) return sigRes

  return ok({ index, registryUrl })
}

export function evaluateOnlineAgentUpdates(
  index: AgentsIndexV1,
  catalog: readonly AgentCatalogEntry[],
  options?: {
    readonly hostApiVersion?: string
    readonly minSupportedMajor?: number
    readonly harborVersion?: string
  }
): readonly AgentPluginOnlineUpdateEntry[] {
  const hostApiVersion = options?.hostApiVersion ?? ADAPTER_API_VERSION
  const minSupportedMajor = options?.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR
  const harborVersion = options?.harborVersion ?? HARBOR_VERSION
  const byKind = new Map(catalog.map((entry) => [entry.kind, entry]))

  return index.plugins.map((plugin): AgentPluginOnlineUpdateEntry => {
    const local = byKind.get(plugin.id)
    const localVersion = local?.version ?? null
    const compat = evaluateAdapterCompatibility({
      adapterApiVersion: plugin.adapterApiVersion,
      minHarborVersion: plugin.minHarborVersion,
      hostApiVersion,
      minSupportedMajor,
      harborVersion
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

export async function downloadVerifiedOnlinePackage(
  entry: AgentsIndexPluginEntry,
  options?: {
    readonly trustedPublicKeyPems?: readonly string[]
    readonly timeoutMs?: number
  }
): Promise<Result<HarborAgentPackageV1>> {
  const downloaded = await fetchBoundedBytes(
    entry.downloadUrl,
    MAX_HARBOR_AGENT_PACKAGE_BYTES,
    options?.timeoutMs
  )
  if (!downloaded.ok) return downloaded

  if (downloaded.value.byteLength !== entry.size) {
    return err(
      createHarborError(
        'UNAUTHORIZED',
        `线上插件包 "${entry.id}" 字节大小不匹配（index=${entry.size}, actual=${downloaded.value.byteLength}）`
      )
    )
  }

  const actualFileHash = computeBufferSha256(downloaded.value)
  if (actualFileHash !== entry.sha256) {
    return err(
      createHarborError(
        'UNAUTHORIZED',
        `线上插件包 "${entry.id}" SHA-256 哈希不匹配（expected=${entry.sha256}, actual=${actualFileHash}），拒绝安装`
      )
    )
  }

  const decoded = decodeHarborAgentPackage(downloaded.value, {
    requireSignature: true,
    trustedPublicKeyPems: options?.trustedPublicKeyPems
  })
  if (!decoded.ok) return decoded

  if (decoded.value.manifest.id !== entry.id || decoded.value.manifest.version !== entry.version) {
    return err(
      createHarborError(
        'UNAUTHORIZED',
        `线上插件包内清单 (${decoded.value.manifest.id}@${decoded.value.manifest.version}) 与签名索引 (${entry.id}@${entry.version}) 不一致`
      )
    )
  }

  return decoded
}
