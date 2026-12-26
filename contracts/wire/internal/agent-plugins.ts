import { z } from 'zod'
import type {
  AgentAdapterManifest,
  AgentCatalogEntry,
  AgentCliCompatibility,
  AgentCliCompatibilityProfile,
  AgentPluginDiagnostic,
  AgentPluginDriver,
  AgentPluginSource
} from '../../events/index.js'

export const ADAPTER_API_VERSION = '1.0' as const
export const MIN_SUPPORTED_ADAPTER_API_MAJOR = 1 as const
export const HARBOR_VERSION = '0.1.0' as const

export const DEFAULT_ONLINE_AGENTS_INDEX_URL =
  'https://itharbors.github.io/plugins/agents-index.json' as const
export const FALLBACK_ONLINE_AGENTS_INDEX_URL =
  'https://github.com/itharbors/harbors/releases/download/agent-plugins/agents-index.json' as const
export const DEFAULT_ONLINE_AGENTS_INDEX_URLS = Object.freeze([
  DEFAULT_ONLINE_AGENTS_INDEX_URL,
  FALLBACK_ONLINE_AGENTS_INDEX_URL
] as const)

export const HARBOR_AGENT_PACKAGE_FORMAT = 'harbor-agent-v1' as const
export const HARBOR_AGENTS_INDEX_FORMAT = 'harbor-agents-index-v1' as const
/**
 * Compressed `.harbor-agent` package size ceiling (2 MiB) so Base64-encoded
 * `installPackage` RPC payloads (~2.67 MiB) always fit comfortably inside the
 * 4 MiB Hub / Peer E2EE WebSocket frame ceiling.
 */
export const MAX_HARBOR_AGENT_PACKAGE_BYTES = 2 * 1024 * 1024
export const MAX_HARBOR_AGENT_PACKAGE_BASE64_CHARS =
  Math.ceil((MAX_HARBOR_AGENT_PACKAGE_BYTES * 4) / 3) + 64
export const MAX_HARBOR_AGENT_UNPACKED_BYTES = 16 * 1024 * 1024
export const MAX_AGENTS_INDEX_BYTES = 1 * 1024 * 1024
export const MAX_ONLINE_PLUGIN_REDIRECT_HOPS = 5 as const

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

export const ADAPTER_ID_REGEX = /^[a-z0-9][a-z0-9-_]{1,47}$/
export const CUSTOM_ADAPTER_ID_REGEX = ADAPTER_ID_REGEX
const MAJOR_MINOR_REGEX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const SEMVER_REGEX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export function isBuiltinAgentKind(id: string): id is BuiltinAgentKind {
  return BUILTIN_AGENT_KIND_SET.has(id)
}

/**
 * Validates any adapter ID (both built-in engine overrides and external custom adapters).
 */
export function isValidAdapterId(id: string): boolean {
  return ADAPTER_ID_REGEX.test(id)
}

/**
 * Validates that an ID is a legal external custom adapter ID (not a built-in engine ID).
 */
export function isValidCustomAdapterId(id: string): boolean {
  return ADAPTER_ID_REGEX.test(id) && !BUILTIN_AGENT_KIND_SET.has(id)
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

const CLI_VERSION_TOKEN_RE =
  /(?:^|[^0-9A-Za-z._-])v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?=$|[^0-9A-Za-z._-])/

/**
 * Normalizes a SemVer string (stripping leading `v` and any `-prerelease` / `+build` suffix),
 * e.g. `"v0.180.0-alpha.5.1"` -> `"0.180.0"`.
 */
export function normalizeCliSemver(raw: string): string | null {
  const cleaned = raw.trim().replace(/^v/i, '')
  const triplet = parseSemverTriplet(cleaned)
  if (!triplet) return null
  return `${triplet.major}.${triplet.minor}.${triplet.patch}`
}

/**
 * Extracts and normalizes a CLI SemVer triplet (`<major>.<minor>.<patch>`) from `--version`
 * stdout/stderr output (e.g. `"codex-cli 0.180.0-alpha.5.1"` -> `"0.180.0"`, `"1.6.4"` -> `"1.6.4"`).
 * Ignores JSON payload lines starting with `{` or `[` so non-version JSONL streams never false-match.
 */
export function extractCliSemver(rawOutput: string): string | null {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) return null
  const lines = rawOutput.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('{') || line.startsWith('[')) continue
    const direct = normalizeCliSemver(line)
    if (direct) return direct
    const match = CLI_VERSION_TOKEN_RE.exec(line)
    if (match) {
      return `${Number.parseInt(match[1]!, 10)}.${Number.parseInt(match[2]!, 10)}.${Number.parseInt(match[3]!, 10)}`
    }
  }
  return null
}

function compareTriplets(
  a: { readonly major: number; readonly minor: number; readonly patch: number },
  b: { readonly major: number; readonly minor: number; readonly patch: number }
): number {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1
  return 0
}

function evaluateSingleComparator(
  ver: { readonly major: number; readonly minor: number; readonly patch: number },
  token: string
): boolean {
  const trimmed = token.trim()
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'x') return true

  if (trimmed.startsWith('^')) {
    const base = parseSemverTriplet(trimmed.slice(1).replace(/^v/i, ''))
    if (!base) return false
    if (compareTriplets(ver, base) < 0) return false
    if (base.major > 0) return ver.major === base.major
    if (base.minor > 0) return ver.major === 0 && ver.minor === base.minor
    return ver.major === 0 && ver.minor === 0 && ver.patch === base.patch
  }

  if (trimmed.startsWith('~')) {
    const base = parseSemverTriplet(trimmed.slice(1).replace(/^v/i, ''))
    if (!base) return false
    return compareTriplets(ver, base) >= 0 && ver.major === base.major && ver.minor === base.minor
  }

  const wildcardMatch = /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*|[xX*]))?(?:\.([xX*]))?$/.exec(trimmed)
  if (wildcardMatch && (trimmed.includes('x') || trimmed.includes('X') || trimmed.includes('*'))) {
    const maj = Number.parseInt(wildcardMatch[1]!, 10)
    const minRaw = wildcardMatch[2]
    if (!minRaw || /^[xX*]$/.test(minRaw)) {
      return ver.major === maj
    }
    const min = Number.parseInt(minRaw, 10)
    return ver.major === maj && ver.minor === min
  }

  const opMatch = /^(>=|<=|>|<|=)?\s*v?(.+)$/.exec(trimmed)
  if (!opMatch) return false
  const op = opMatch[1] ?? '='
  const target = parseSemverTriplet(opMatch[2]!)
  if (!target) return false
  const cmp = compareTriplets(ver, target)
  switch (op) {
    case '>=':
      return cmp >= 0
    case '<=':
      return cmp <= 0
    case '>':
      return cmp > 0
    case '<':
      return cmp < 0
    case '=':
      return cmp === 0
    default:
      return false
  }
}

/**
 * Checks whether a CLI version string (including pre-release suffixes like `"0.180.0-alpha.5.1"`)
 * satisfies a SemVer range expression (`">=0.110.0"`, `"<0.110.0"`, `">=1.0.0 <2.0.0"`, `"^1.6.0"`, `"a || b"`).
 */
export function satisfiesCliSemverRange(versionRaw: string, rangeRaw: string): boolean {
  const normalized = normalizeCliSemver(versionRaw) ?? extractCliSemver(versionRaw)
  if (!normalized) return false
  const ver = parseSemverTriplet(normalized)
  if (!ver) return false

  const trimmedRange = rangeRaw.trim()
  if (!trimmedRange || trimmedRange === '*') return true

  const orBranches = trimmedRange.split('||').map((s) => s.trim()).filter(Boolean)
  if (orBranches.length === 0) return false

  return orBranches.some((branch) => {
    const normalizedBranch = branch.replace(/([<>]=?|=|\^|~)\s+/g, '$1')
    const tokens = normalizedBranch.split(/\s+/).filter(Boolean)
    return tokens.length > 0 && tokens.every((tok) => evaluateSingleComparator(ver, tok))
  })
}

/**
 * Matches a detected CLI version against `cliCompatibility.profiles` (ordered newest-to-oldest).
 * If a future higher CLI version exceeds all declared profile ranges, defaults to `profiles[0]`
 * (the newest generation profile).
 */
export function matchCliCompatibilityProfile(
  compat: AgentCliCompatibility | undefined,
  detectedVersion: string | null | undefined
): AgentCliCompatibilityProfile | null {
  if (!compat || compat.profiles.length === 0 || !detectedVersion) {
    return null
  }
  const normalized = normalizeCliSemver(detectedVersion) ?? extractCliSemver(detectedVersion)
  if (!normalized) return null

  for (const profile of compat.profiles) {
    if (satisfiesCliSemverRange(normalized, profile.range)) {
      return profile
    }
  }

  // Higher future versions above all bounded ranges route to the top-most (newest) driver profile.
  const ver = parseSemverTriplet(normalized)
  if (ver) {
    let highestReferenced: { major: number; minor: number; patch: number } | null = null
    for (const profile of compat.profiles) {
      const matches = profile.range.matchAll(/(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)/g)
      for (const m of matches) {
        const candidate = {
          major: Number.parseInt(m[1]!, 10),
          minor: Number.parseInt(m[2]!, 10),
          patch: Number.parseInt(m[3]!, 10)
        }
        if (!highestReferenced || compareTriplets(candidate, highestReferenced) > 0) {
          highestReferenced = candidate
        }
      }
    }
    if (highestReferenced && compareTriplets(ver, highestReferenced) >= 0) {
      return compat.profiles[0] ?? null
    }
  }

  return null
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

export const AgentCliCompatibilityProfileSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    range: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(160),
    labelZh: z.string().trim().min(1).max(160).optional(),
    legacy: z.boolean().optional()
  })
  .strict()

export const AgentCliCompatibilitySchema = z
  .object({
    recommended: z.string().trim().min(1).max(64).optional(),
    profiles: z.array(AgentCliCompatibilityProfileSchema).min(1).max(16)
  })
  .strict()

const AGENT_PLUGIN_MANIFEST_SHAPE = {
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
  cliCompatibility: AgentCliCompatibilitySchema.optional(),
  modelInput: z.enum(['text', 'catalog']).optional(),
  effortLevels: z.array(z.string().regex(/^[a-z_]{1,32}$/)).max(16).optional(),
  icon: z.string().trim().min(1).max(64).optional(),
  installHint: z.string().trim().min(1).max(500).optional(),
  upgradeHint: z.string().trim().min(1).max(500).optional(),
  homepage: z.string().trim().min(1).max(500).optional()
} as const

/**
 * Strict manifest schema for authoring-time `harbor agent validate` and `harbor agent pack`
 * ("Be conservative in what you send": catches misspelled fields immediately).
 */
export const AgentPluginManifestStrictJsonSchema = z.object(AGENT_PLUGIN_MANIFEST_SHAPE).strict()

/**
 * Forward-compatible runtime manifest schema ("Be liberal in what you accept":
 * tolerates future optional manifest fields when loading installed/decoded packages).
 */
export const AgentPluginManifestJsonSchema = z.object(AGENT_PLUGIN_MANIFEST_SHAPE).passthrough()

export type AgentPluginManifestJson = z.infer<typeof AgentPluginManifestJsonSchema>

export type NormalizedPluginManifestResult =
  | {
      readonly ok: true
      readonly driver: AgentPluginDriver
      readonly supportsStructured: boolean
      readonly supportsPty: boolean
      readonly manifest: AgentAdapterManifest
    }
  | {
      readonly ok: false
      readonly message: string
    }

/**
 * Unified pure manifest normalizer shared by Daemon `loader.ts` and CLI `validate`
 * so `supportsExternalDiscovery`, `supportsQuota`, `quotaMode`, `attachmentCapabilities`,
 * and `acp`/`pty` driver defaults never diverge.
 */
export function normalizePluginManifestJson(
  m: AgentPluginManifestJson,
  context: {
    readonly pluginSource: AgentPluginSource
    readonly pluginDir: string
  }
): NormalizedPluginManifestResult {
  const driver: AgentPluginDriver = m.driver ?? 'custom'
  const supportsStructured = driver === 'pty' ? false : m.supportsStructured ?? true
  const supportsPty = driver === 'pty' ? true : m.supportsPty ?? true

  if (!supportsStructured && !supportsPty) {
    return {
      ok: false,
      message: '未加载：清单配置无效（supportsStructured 与 supportsPty 不能同时为 false）'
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
    ...(m.attachmentCapabilities ? { attachmentCapabilities: m.attachmentCapabilities } : {}),
    ...(m.cliCompatibility ? { cliCompatibility: m.cliCompatibility } : {}),
    ...(m.modelInput ? { modelInput: m.modelInput } : {}),
    ...(m.effortLevels?.length ? { effortLevels: m.effortLevels } : {}),
    ...(m.icon ? { icon: m.icon } : {}),
    ...(m.installHint ? { installHint: m.installHint } : {}),
    ...(m.upgradeHint ? { upgradeHint: m.upgradeHint } : {}),
    ...(m.homepage ? { homepage: m.homepage } : {}),
    source: 'plugin',
    pluginSource: context.pluginSource,
    pluginDir: context.pluginDir
  }

  return {
    ok: true,
    driver,
    supportsStructured,
    supportsPty,
    manifest
  }
}

export function normalizePluginManifestForPackage(
  manifest: AgentPluginManifestJson
): AgentPluginManifestJson {
  const driver: AgentPluginDriver = manifest.driver ?? 'custom'
  if (driver === 'custom') {
    return { ...manifest, driver: 'custom', entry: './index.mjs' }
  }
  const copy = { ...manifest, driver } as Record<string, unknown>
  delete copy.entry
  return copy as AgentPluginManifestJson
}

export function buildHarborAgentPackageContentCanonical(
  manifest: AgentPluginManifestJson,
  bundle?: string
): string {
  return canonicalizeAgentJson({
    format: HARBOR_AGENT_PACKAGE_FORMAT,
    manifest,
    ...(bundle !== undefined ? { bundle } : {})
  })
}

export function buildUnsignedAgentPackagePayload(input: {
  readonly manifest: AgentPluginManifestJson
  readonly bundle?: string
  readonly sha256: string
}): Record<string, unknown> {
  return {
    format: HARBOR_AGENT_PACKAGE_FORMAT,
    manifest: input.manifest,
    ...(input.bundle !== undefined ? { bundle: input.bundle } : {}),
    sha256: input.sha256
  }
}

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

export function buildUnsignedAgentsIndexPayload(input: {
  readonly generatedAt?: string
  readonly plugins: readonly AgentsIndexPluginEntry[]
}): Record<string, unknown> {
  return {
    format: HARBOR_AGENTS_INDEX_FORMAT,
    ...(input.generatedAt !== undefined ? { generatedAt: input.generatedAt } : {}),
    plugins: input.plugins
  }
}

function parseDottedIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number.parseInt(part, 10)
    if (n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function extractIpv4Octets(cleanHost: string): readonly [number, number, number, number] | null {
  const direct = parseDottedIpv4Octets(cleanHost)
  if (direct) return direct

  const mappedDotted = /^(?:::ffff|(?:0{1,4}:){5}ffff):(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(
    cleanHost
  )
  if (mappedDotted) {
    return parseDottedIpv4Octets(mappedDotted[1]!)
  }

  const mappedHex = /^(?:::ffff|(?:0{1,4}:){5}ffff):([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(
    cleanHost
  )
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1]!, 16)
    const lo = Number.parseInt(mappedHex[2]!, 16)
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]
  }

  return null
}

export function isLoopbackPluginHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (clean === 'localhost' || clean.endsWith('.localhost')) return true
  if (clean === '::1' || clean === '0:0:0:0:0:0:0:1') return true
  const v4 = extractIpv4Octets(clean)
  return v4 !== null && v4[0] === 127
}

function isLinkLocalOrUnspecifiedHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (clean === '::' || clean === '0:0:0:0:0:0:0:0') return true
  if (/^fe[89ab][0-9a-f]:/.test(clean)) {
    return true
  }
  const v4 = extractIpv4Octets(clean)
  if (!v4) return false
  if (v4[0] === 0) return true
  if (v4[0] === 169 && v4[1] === 254) return true
  return false
}

export type SafeOnlinePluginUrlCheck =
  | {
      readonly ok: true
      readonly url: URL
      readonly isLoopback: boolean
    }
  | {
      readonly ok: false
      readonly message: string
    }

/**
 * Validates an online plugin index / package / redirect hop URL.
 * - Always blocks embedded credentials, link-local / cloud metadata IPs (`169.254.169.254`, `fe80::`),
 *   unspecified addresses (`0.0.0.0`, `::`), and non-HTTP(S) schemes.
 * - When `options.allowLoopback` is explicitly `false` (i.e. initial `registryUrl` was non-loopback `https:`),
 *   blocks ALL redirects or `downloadUrl`s targeting loopback (`127.0.0.1`, `localhost`, `[::1]`) or `http:`,
 *   preventing cross-protocol downgrade and SSRF to local services.
 */
export function validateSafeOnlinePluginUrl(
  rawUrl: string,
  options?: { readonly allowLoopback?: boolean }
): SafeOnlinePluginUrlCheck {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, message: `无效的线上插件源 URL：${rawUrl}` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: '线上插件源 URL 禁止包含内嵌认证凭据' }
  }
  if (isLinkLocalOrUnspecifiedHostname(parsed.hostname)) {
    return {
      ok: false,
      message: `线上插件源禁止访问链路本地元数据或未指定地址：${rawUrl}`
    }
  }
  const isLoopback = isLoopbackPluginHostname(parsed.hostname)
  const allowLoopback = options?.allowLoopback ?? true

  if (isLoopback) {
    if (!allowLoopback) {
      return {
        ok: false,
        message: `非回环 HTTPS 插件源禁止重定向或指向本机回环地址：${rawUrl}`
      }
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { ok: true, url: parsed, isLoopback: true }
    }
    return { ok: false, message: `无效的线上插件源协议：${rawUrl}` }
  }

  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed, isLoopback: false }
  }

  return {
    ok: false,
    message: `线上插件源必须使用 HTTPS（仅初始本机回环测试允许 http://127.0.0.1）：${rawUrl}`
  }
}

// The CLI installer never interprets a plugin-supplied command or registry.
export function cliInstallArgs(kind: string): string[] | undefined {
  const pkg = kind === 'codex' ? '@openai/codex' : kind === 'claude' ? '@anthropic-ai/claude-code' : undefined
  return pkg ? ['install', '-g', pkg, '--registry=https://registry.npmjs.org'] : undefined
}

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
        'installOnline',
        'installCli'
      ])
      .optional(),
    confirmCli: z.literal(true).optional(),
    expectedPackage: z.object({
      version: z.string().min(1).max(128),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      downloadUrl: z.string().url().max(2048)
    }).strict().optional(),
    targetPath: z.string().trim().min(1).max(4096).optional(),
    dir: z.string().trim().min(1).max(4096).optional(),
    pluginId: z.string().trim().min(1).max(128).optional(),
    id: z.string().trim().min(1).max(128).optional(),
    purgeData: z.boolean().optional(),
    packageBase64: z.string().trim().min(1).max(MAX_HARBOR_AGENT_PACKAGE_BASE64_CHARS).optional(),
    registryUrl: z.string().trim().url().max(2048).optional()
  })
  .strict()
  .refine(p => p.action !== 'installCli' || (p.confirmCli && !!cliInstallArgs(p.pluginId ?? '') &&
    Object.keys(p).every(key => ['action', 'confirmCli', 'pluginId'].includes(key))))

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

export function evaluateOnlineAgentUpdates(
  index: AgentsIndexV1,
  localCatalogOrVersions:
    | readonly Pick<AgentCatalogEntry, 'kind' | 'version'>[]
    | ReadonlyMap<string, string | undefined>,
  options?: {
    readonly hostApiVersion?: string
    readonly minSupportedMajor?: number
    readonly harborVersion?: string
  }
): readonly AgentPluginOnlineUpdateEntry[] {
  const hostApiVersion = options?.hostApiVersion ?? ADAPTER_API_VERSION
  const minSupportedMajor = options?.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR
  const harborVersion = options?.harborVersion ?? HARBOR_VERSION
  const versionByKind: ReadonlyMap<string, string | undefined> = Array.isArray(
    localCatalogOrVersions
  )
    ? new Map(
        (localCatalogOrVersions as readonly Pick<AgentCatalogEntry, 'kind' | 'version'>[]).map(
          (entry) => [entry.kind, entry.version]
        )
      )
    : (localCatalogOrVersions as ReadonlyMap<string, string | undefined>)

  return index.plugins.map((plugin): AgentPluginOnlineUpdateEntry => {
    const localVersion = versionByKind.get(plugin.id) ?? null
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
