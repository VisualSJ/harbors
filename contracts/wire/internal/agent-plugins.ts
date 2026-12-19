import { z } from 'zod'
import type { AgentCatalogEntry, AgentPluginDiagnostic } from '../../events/index.js'

export const ADAPTER_API_VERSION = '1.0' as const
export const MIN_SUPPORTED_ADAPTER_API_MAJOR = 1 as const
export const HARBOR_VERSION = '0.1.0' as const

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
    modelInput: z.enum(['text', 'catalog']).optional(),
    icon: z.string().trim().min(1).max(64).optional(),
    installHint: z.string().trim().min(1).max(500).optional(),
    upgradeHint: z.string().trim().min(1).max(500).optional(),
    homepage: z.string().trim().min(1).max(500).optional()
  })
  .passthrough()

export type AgentPluginManifestJson = z.infer<typeof AgentPluginManifestJsonSchema>

export const AgentPluginsParamsSchema = z
  .object({
    action: z.enum(['list', 'reload', 'installLink', 'uninstall']).optional(),
    targetPath: z.string().trim().min(1).max(4096).optional(),
    dir: z.string().trim().min(1).max(4096).optional(),
    pluginId: z.string().trim().min(1).max(128).optional(),
    id: z.string().trim().min(1).max(128).optional()
  })
  .strict()

export type AgentPluginsParams = z.infer<typeof AgentPluginsParamsSchema>

export interface AgentPluginsResult {
  readonly catalog: readonly AgentCatalogEntry[]
  readonly rejected: readonly AgentPluginDiagnostic[]
  readonly agentsDir: string
  readonly linkedDirs: readonly string[]
  readonly hostApiVersion: string
  readonly harborVersion: string
  readonly canManageLocal: boolean
}
