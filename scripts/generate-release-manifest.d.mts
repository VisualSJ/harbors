export const DEFAULT_ARTIFACT_DIRS: readonly string[]
export const RELEASE_MANIFEST_SCHEMA_VERSION: 1

export interface ReleaseArtifactEntry {
  path: string
  sha256: string
  size: number
}

export interface ReleaseManifest {
  schemaVersion: 1
  version: string
  createdAt: string
  publisherKeyId: string
  publisherPublicKeyFingerprint: string
  artifactDirs: string[]
  buildMetadata: Record<string, unknown>
  frontendSri: Record<string, string>
  artifacts: ReleaseArtifactEntry[]
}

export interface ReleaseManifestEnvelope {
  manifest: ReleaseManifest
  signature: string
  signatureAlgorithm: 'ed25519'
}

export interface GenerateReleaseManifestOptions {
  rootDir?: string
  artifactDirs?: readonly string[]
  version?: string
  privateKeyPem?: string | Buffer
  privateKeyPath?: string
  publisherKeyId?: string
  createdAt?: string
  gitCommit?: string
  builder?: string
  buildMetadata?: Record<string, unknown>
  outPath?: string
  sigOutPath?: string
  excludePaths?: readonly string[]
  includeFrontendSri?: boolean
  requireSriAttributes?: boolean
}

export interface GenerateReleaseManifestResult {
  manifest: ReleaseManifest
  canonicalPayload: string
  signature: string
  envelope: ReleaseManifestEnvelope
  publisherPublicKeyPem: string
}

export function canonicalizeJson(value: unknown): string
export function computeKeyFingerprint(publicKeyPemOrObject: string | Buffer): string
export function sha256Hex(buffer: Buffer): string
export function sriSha384(buffer: Buffer): string
export function extractFrontendSri(
  frontendDistDir: string,
  options?: { requireSriAttributes?: boolean }
): Record<string, string>
export function collectArtifactEntries(
  rootDir: string,
  artifactDirs?: readonly string[],
  excludedRelPaths?: readonly string[]
): ReleaseArtifactEntry[]
export function generateReleaseManifest(
  options?: GenerateReleaseManifestOptions
): GenerateReleaseManifestResult
