export const DEFAULT_ONLINE_PLUGINS_BASE_URL: string
export const BUILTIN_ADAPTER_DIRS: Readonly<
  Record<'antigravity' | 'codex' | 'claude' | 'acp' | 'generic', string>
>

export interface PackedOnlinePackageInfo {
  readonly id: string
  readonly version: string
  readonly fileName: string
  readonly outPath: string
  readonly size: number
  readonly sha256: string
}

export interface PackOnlineAgentsOptions {
  readonly rootDir?: string
  readonly outDir?: string
  readonly plugin?: string
  readonly version?: string
  readonly baseUrl?: string
  readonly privateKeyPem?: string
  readonly privateKeyPath?: string
  readonly existingIndexPath?: string
  readonly trustedPublicKeyPems?: readonly string[]
  readonly generatedAt?: string
}

export interface PackOnlineAgentsResult {
  readonly outDir: string
  readonly indexPath: string
  readonly index: {
    readonly format: 'harbor-agents-index-v1'
    readonly generatedAt: string
    readonly plugins: readonly {
      readonly id: string
      readonly displayName: string
      readonly description: string
      readonly descriptionZh?: string
      readonly version: string
      readonly adapterApiVersion: string
      readonly minHarborVersion?: string
      readonly driver?: 'custom' | 'acp' | 'pty'
      readonly icon?: string
      readonly downloadUrl: string
      readonly sha256: string
      readonly size: number
    }[]
    readonly signature: {
      readonly keyFingerprint: string
      readonly alg: 'ed25519'
      readonly sig: string
    }
  }
  readonly packages: readonly PackedOnlinePackageInfo[]
  readonly keyFingerprint: string
  readonly publicKeyPem: string
}

export function packSingleBuiltinAdapter(input: {
  readonly rootDir: string
  readonly adapterRelDir: string
  readonly versionOverride?: string
  readonly privateKeyPem: string
  readonly baseUrl?: string
}): Promise<{
  readonly id: string
  readonly version: string
  readonly fileName: string
  readonly bytes: Buffer
  readonly fileSha256: string
  readonly pkg: unknown
  readonly indexEntry: PackOnlineAgentsResult['index']['plugins'][number]
}>

export function packOnlineAgents(options?: PackOnlineAgentsOptions): Promise<PackOnlineAgentsResult>
