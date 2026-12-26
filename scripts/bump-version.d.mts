export const WORKSPACE_PACKAGES: readonly string[]
export const BUILTIN_ADAPTER_MANIFESTS: readonly string[]
export const SEMVER_REGEX: RegExp

export interface VersionEntry {
  readonly file: string
  readonly version: string | null
}

export interface CheckVersionsAlignedResult {
  readonly ok: boolean
  readonly version: string | null | undefined
  readonly entries: readonly VersionEntry[]
  readonly adapterEntries: readonly VersionEntry[]
  readonly errors: readonly string[]
}

export function isValidSemver(version: unknown): boolean
export function readAllVersions(rootDir?: string): VersionEntry[]
export function readBuiltinAdapterVersions(rootDir?: string): VersionEntry[]
export function checkVersionsAligned(
  rootDir?: string,
  expectedVersion?: string
): CheckVersionsAlignedResult
export function bumpVersion(
  newVersion: string,
  rootDir?: string
): {
  readonly version: string
  readonly updated: readonly string[]
}
