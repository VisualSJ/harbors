import { z } from 'zod'
import type { AgentCatalogEntry, AgentPluginDiagnostic } from '../../events/index.js'

export const ADAPTER_API_VERSION = '1.0' as const
export const MIN_SUPPORTED_ADAPTER_API_MAJOR = 1 as const
export const HARBOR_VERSION = '0.1.0' as const

export const HARBOR_AGENT_PACKAGE_FORMAT = 'harbor-agent-v1' as const
export const HARBOR_AGENTS_INDEX_FORMAT = 'harbor-agents-index-v1' as const
export const MAX_HARBOR_AGENT_PACKAGE_BYTES = 4 * 1024 * 1024
export const MAX_HARBOR_AGENT_PACKAGE_BASE64_CHARS = 5_592_480
export const MAX_HARBOR_AGENT_UNPACKED_BYTES = 16 * 1024 * 1024
export const MAX_AGENTS_INDEX_BYTES = 1 * 1024 * 1024

/**
 * Built-in official Harbors Ed25519 publisher public key (SPKI PEM) and its
 * SHA-256 DER fingerprint for verifying online `agents-index.json` and
 * `.harbor-agent` hot-update packages.
 */
export const OFFICIAL_AGENT_PLUGIN_PUBLIC_KEY_PEM =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAwKxq93SRjyFnqLE+fKDYuf+zx+Q5RfXR1+opOF9WfvU=\n-----END PUBLIC KEY-----' as const
export const OFFICIAL_AGENT_PLUGIN_KEY_FINGERPRINT =
  '879f304ae65e2b93b03486f0752386f2303bc9826348422acfb13f13e547d270' as const

export function canonicalizeAgentJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalizeAgentJson(item)).join(',') + ']'
  }
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec)
    .filter((key) => rec[key] !== undefined)
    .sort()
  return (
    '{' +
    keys.map((key) => JSON.stringify(key) + ':' + canonicalizeAgentJson(rec[key])).join(',') +
    '}'
  )
}

export const BUILTIN_AGENT_KINDS = ['antigravity', 'codex', 'claude', 'acp', 'generic'] as const
export type BuiltinAgentKind = (typeof BUILTIN_AGENT_KINDS)[number]

const BUILTIN_AGENT_KIND_SET: ReadonlySet<string> = new Set(BUILTIN_AGENT_KINDS)

export const CUSTOM_ADAPTER_ID_REGEX = /^[a-z0-9][a-z0-9-_]{1,47}$/
const MAJOR_MINOR_REGEX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const SEMVER_REGEX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export function isBuiltinAgentKind(id: string): id is BuiltinAgentKind {
  return BUILTIN_AGENT_KIND_SET.has(id)
}

export function isValidCustomAdapterId(id: string): boolean {
  return CUSTOM_ADAPTER_ID_REGEX.test(id) && !BUILTIN_AGENT_KIND_SET.has(id)
}

export function parseMajorMinorVersion(raw: string): { readonly major: number; readonly minor: number } | null {
  const match = MAJOR_MINOR_REGEX.exec(raw.trim())
  if (!match) return null
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10)
  }
}

export function parseSemverTriplet(
  raw: string
): { readonly major: number; readonly minor: number; readonly patch: number } | null {
  const match = SEMVER_REGEX.exec(raw.trim())
  if (!match) return null
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10)
  }
}

export function compareSemver(a: string, b: string): number | null {
  const va = parseSemverTriplet(a)
  const vb = parseSemverTriplet(b)
  if (!va || !vb) return null
  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1
  return 0
}

export type AdapterCompatibilityEvaluation =
  | { readonly compatible: true }
  | {
      readonly compatible: false
      readonly reason: 'invalid_manifest' | 'incompatible_plugin_too_old' | 'incompatible_host_too_old'
      readonly message: string
    }

export function evaluateAdapterCompatibility(input: {
  readonly adapterApiVersion: string
  readonly minHarborVersion?: string
  readonly hostApiVersion?: string
  readonly minSupportedMajor?: number
  readonly harborVersion?: string
}): AdapterCompatibilityEvaluation {
  const hostApiRaw = input.hostApiVersion ?? ADAPTER_API_VERSION
  const minMajor = input.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR
  const hostVer = input.harborVersion ?? HARBOR_VERSION

  const pluginApi = parseMajorMinorVersion(input.adapterApiVersion)
  if (!pluginApi) {
    return {
      compatible: false,
      reason: 'invalid_manifest',
      message: `未加载：清单配置无效（adapterApiVersion "${input.adapterApiVersion}" 须为 <Major>.<Minor> 格式，如 "1.0"）`
    }
  }

  const hostApi = parseMajorMinorVersion(hostApiRaw) ?? { major: 1, minor: 0 }

  if (pluginApi.major < minMajor) {
    return {
      compatible: false,
      reason: 'incompatible_plugin_too_old',
      message: `未加载：插件版本过旧（插件 API v${input.adapterApiVersion}，当前 Harbors 需要 API v${minMajor}.0+），请升级该 Adapter 插件`
    }
  }

  if (
    pluginApi.major > hostApi.major ||
    (pluginApi.major === hostApi.major && pluginApi.minor > hostApi.minor)
  ) {
    return {
      compatible: false,
      reason: 'incompatible_host_too_old',
      message: `未加载：当前 Harbors 版本过旧（插件需要 API v${input.adapterApiVersion}，当前为 API v${hostApiRaw}），请升级 Harbors`
    }
  }

  if (input.minHarborVersion !== undefined) {
    const cmp = compareSemver(input.minHarborVersion, hostVer)
    if (cmp === null) {
      return {
        compatible: false,
        reason: 'invalid_manifest',
        message: `未加载：清单配置无效（minHarborVersion "${input.minHarborVersion}" 须为有效 SemVer 格式，如 "0.1.0"）`
      }
    }
    if (cmp > 0) {
      return {
        compatible: false,
        reason: 'incompatible_host_too_old',
        message: `未加载：当前 Harbors 版本过旧（插件需要 Harbors >= ${input.minHarborVersion}，当前为 ${hostVer}），请升级 Harbors`
      }
    }
  }

  return { compatible: true }
}

export const AgentPluginManifestJsonSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    displayName: z.string().trim().min(1).max(120),
    version: z
      .string()
      .trim()
      .refine((v) => parseSemverTriplet(v) !== null, {
        message: 'version must be a valid SemVer string (e.g. "0.1.0")'
      }),
    adapterApiVersion: z.string().trim().min(1).max(32),
    minHarborVersion: z.string().trim().min(1).max(64).optional(),
    description: z.string().trim().min(1).max(500),
    descriptionZh: z.string().trim().min(1).max(500).optional(),
    driver: z.enum(['custom', 'acp', 'pty']).optional(),
    entry: z.string().trim().min(1).max(512).optional(),
    defaultCommand: z.string().trim().min(1).max(512),
    defaultArgs: z.array(z.string().max(1024)).max(64).optional(),
    supportsStructured: z.boolean().optional(),
    supportsPty: z.boolean().optional(),
    supportsResume: z.boolean().optional(),
    supportsInterrupt: z.boolean().optional(),
    supportsConfig: z.boolean().optional(),
    supportsExternalDiscovery: z.boolean().optional(),
    supportsQuota: z.boolean().optional(),
    quotaMode: z.enum(['active', 'passive', 'both']).optional(),
    attachmentCapabilities: z
      .object({
        images: z.boolean(),
        files: z.boolean()
      })
      .strict()
      .optional(),
    modelInput: z.enum(['text', 'catalog']).optional(),
    icon: z.string().trim().min(1).max(64).optional(),
    installHint: z.string().trim().min(1).max(500).optional(),
    upgradeHint: z.string().trim().min(1).max(500).optional(),
    homepage: z.string().trim().min(1).max(500).optional()
  })
  .passthrough()

export type AgentPluginManifestJson = z.infer<typeof AgentPluginManifestJsonSchema>

export const AgentPackageSignatureSchema = z
  .object({
    keyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    alg: z.literal('ed25519'),
    sig: z.string().min(1).max(512)
  })
  .strict()

export type AgentPackageSignature = z.infer<typeof AgentPackageSignatureSchema>

export const HarborAgentPackageV1Schema = z
  .object({
    format: z.literal(HARBOR_AGENT_PACKAGE_FORMAT),
    manifest: AgentPluginManifestJsonSchema,
    bundle: z.string().max(MAX_HARBOR_AGENT_UNPACKED_BYTES).optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    signature: AgentPackageSignatureSchema.optional()
  })
  .strict()

export type HarborAgentPackageV1 = z.infer<typeof HarborAgentPackageV1Schema>

export const AgentsIndexPluginEntrySchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    displayName: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(500),
    descriptionZh: z.string().trim().min(1).max(500).optional(),
    version: z
      .string()
      .trim()
      .refine((v) => parseSemverTriplet(v) !== null, {
        message: 'version must be a valid SemVer string'
      }),
    adapterApiVersion: z.string().trim().min(1).max(32),
    minHarborVersion: z.string().trim().min(1).max(64).optional(),
    driver: z.enum(['custom', 'acp', 'pty']).optional(),
    icon: z.string().trim().min(1).max(64).optional(),
    downloadUrl: z.string().trim().url().max(2048),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    size: z.number().int().positive().max(MAX_HARBOR_AGENT_PACKAGE_BYTES)
  })
  .strict()

export type AgentsIndexPluginEntry = z.infer<typeof AgentsIndexPluginEntrySchema>

export const AgentsIndexV1Schema = z
  .object({
    format: z.literal(HARBOR_AGENTS_INDEX_FORMAT),
    generatedAt: z.string().trim().min(1).max(128).optional(),
    plugins: z.array(AgentsIndexPluginEntrySchema).max(256),
    signature: AgentPackageSignatureSchema
  })
  .strict()

export type AgentsIndexV1 = z.infer<typeof AgentsIndexV1Schema>

export const AgentPluginsParamsSchema = z
  .object({
    action: z
      .enum([
        'list',
        'reload',
        'installLink',
        'installPackage',
        'uninstall',
        'checkUpdates',
        'installOnline'
      ])
      .optional(),
    targetPath: z.string().trim().min(1).max(4096).optional(),
    dir: z.string().trim().min(1).max(4096).optional(),
    pluginId: z.string().trim().min(1).max(128).optional(),
    id: z.string().trim().min(1).max(128).optional(),
    purgeData: z.boolean().optional(),
    packageBase64: z.string().trim().min(1).max(MAX_HARBOR_AGENT_PACKAGE_BASE64_CHARS).optional(),
    registryUrl: z.string().trim().url().max(2048).optional()
  })
  .strict()

export type AgentPluginsParams = z.infer<typeof AgentPluginsParamsSchema>

export type AgentPluginUpdateStatus =
  | 'up_to_date'
  | 'update_available'
  | 'available_install'
  | 'incompatible_host_too_old'
  | 'incompatible_plugin_too_old'

export interface AgentPluginOnlineUpdateEntry {
  readonly id: string
  readonly displayName: string
  readonly description: string
  readonly descriptionZh?: string
  readonly localVersion: string | null
  readonly remoteVersion: string
  readonly adapterApiVersion: string
  readonly minHarborVersion?: string
  readonly icon?: string
  readonly downloadUrl: string
  readonly sha256: string
  readonly size: number
  readonly status: AgentPluginUpdateStatus
  readonly message?: string
}

export interface AgentPluginsResult {
  readonly catalog: readonly AgentCatalogEntry[]
  readonly rejected: readonly AgentPluginDiagnostic[]
  readonly agentsDir: string
  readonly linkedDirs: readonly string[]
  readonly hostApiVersion: string
  readonly harborVersion: string
  readonly canManageLocal: boolean
  readonly updates?: readonly AgentPluginOnlineUpdateEntry[]
  readonly checkedAt?: string
  readonly registryUrl?: string
}
