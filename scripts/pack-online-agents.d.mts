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

export function canonicalizeAgentJson(value: unknown): string
export function sha256Hex(bytes: Buffer | Uint8Array | string): string
export function computeEd25519KeyFingerprint(publicKeyPemOrObj: unknown): string
export function signPayloadEd25519(
  payloadWithoutSig: Record<string, unknown>,
  privateKeyPem: string
): {
  readonly keyFingerprint: string
  readonly alg: 'ed25519'
  readonly sig: string
}
export function packOnlineAgents(options?: PackOnlineAgentsOptions): Promise<PackOnlineAgentsResult>
