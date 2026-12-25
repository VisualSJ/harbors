import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject
} from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  AgentPluginManifestStrictJsonSchema,
  buildHarborAgentPackageContentCanonical,
  buildUnsignedAgentPackagePayload,
  canonicalizeAgentJson,
  createHarborError,
  HARBOR_AGENT_PACKAGE_FORMAT,
  HarborAgentPackageV1Schema,
  isValidAdapterId,
  MAX_HARBOR_AGENT_PACKAGE_BYTES,
  MAX_HARBOR_AGENT_UNPACKED_BYTES,
  normalizePluginManifestForPackage,
  OFFICIAL_AGENT_PLUGIN_PUBLIC_KEY_PEM,
  type AgentPackageSignature,
  type AgentPluginManifestJson,
  type HarborAgentPackageV1,
  type HarborError
} from '@harbor/contracts'

export function sha256Hex(bytes: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function computeEd25519Fingerprint(pubKey: KeyObject): string {
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Agent plugin publisher key must be Ed25519')
  }
  const spkiDer = pubKey.export({ type: 'spki', format: 'der' })
  return sha256Hex(spkiDer)
}

export function resolveTrustedKeyring(extraPublicKeyPems?: readonly string[]): readonly {
  readonly keyFingerprint: string
  readonly publicKey: KeyObject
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

export function signPayloadEd25519(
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

export function verifyPayloadEd25519(
  payloadWithoutSig: Record<string, unknown>,
  signature: AgentPackageSignature,
  extraPublicKeyPems?: readonly string[]
): { readonly ok: true } | { readonly ok: false; readonly error: HarborError } {
  let keyring: ReturnType<typeof resolveTrustedKeyring>
  try {
    keyring = resolveTrustedKeyring(extraPublicKeyPems)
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

export function computePackageContentSha256(
  manifest: AgentPluginManifestJson,
  bundle?: string
): string {
  return sha256Hex(Buffer.from(buildHarborAgentPackageContentCanonical(manifest, bundle), 'utf8'))
}

export function encodePackageBytes(input: {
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
  const parsedManifest = AgentPluginManifestStrictJsonSchema.safeParse(input.manifest)
  if (!parsedManifest.success) {
    const issue = parsedManifest.error.issues[0]
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `打包清单校验失败：${issue?.path.join('.') || 'manifest'}: ${issue?.message ?? 'invalid'}`
      )
    }
  }
  const strictManifest = parsedManifest.data
  if (!isValidAdapterId(strictManifest.id)) {
    return {
      ok: false,
      error: createHarborError(
        'INVALID_ARGUMENT',
        `插件 id "${strictManifest.id}" 须匹配 /^[a-z0-9][a-z0-9-_]{1,47}$/`
      )
    }
  }

  const driver = strictManifest.driver ?? 'custom'
  const normalizedManifest = normalizePluginManifestForPackage(strictManifest)
  const bundle = driver === 'custom' ? input.bundle : undefined
  if (driver === 'custom' && (!bundle || bundle.trim().length === 0)) {
    return {
      ok: false,
      error: createHarborError('INVALID_ARGUMENT', 'custom 驱动插件打包缺少 bundle 代码载荷')
    }
  }
  if (driver !== 'custom' && input.bundle !== undefined) {
    return {
      ok: false,
      error: createHarborError('INVALID_ARGUMENT', `${driver} 零代码驱动插件不应包含 JS bundle 载荷`)
    }
  }

  const sha256 = computePackageContentSha256(normalizedManifest, bundle)
  const unsigned = buildUnsignedAgentPackagePayload({
    manifest: normalizedManifest,
    bundle,
    sha256
  })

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
      error: createHarborError('INVALID_ARGUMENT', '插件包压缩体积超出 2 MiB 上限')
    }
  }

  return {
    ok: true,
    bytes: compressed,
    pkg,
    fileSha256: sha256Hex(compressed)
  }
}

export function decodePackageBytes(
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
        `插件包体积 (${compressedBytes.byteLength} bytes) 超出 2 MiB 上限`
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
  if (!isValidAdapterId(pkg.manifest.id)) {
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
      buildUnsignedAgentPackagePayload({
        manifest: pkg.manifest,
        bundle: pkg.bundle,
        sha256: pkg.sha256
      }),
      pkg.signature
    )
    if (!sigRes.ok) return sigRes
  }

  return { ok: true, pkg }
}
