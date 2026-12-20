import type { ReleaseManifestEnvelope } from './generate-release-manifest.mjs'

export interface KeyringEntry {
  keyId?: string
  publicKeyPem: string
  revoked?: boolean
}

export interface VerifyReleaseIntegrityOptions {
  rootDir?: string
  manifestPath?: string
  manifestEnvelope?: ReleaseManifestEnvelope
  signature?: string
  signaturePath?: string
  publicKeyPem?: string | Buffer
  publicKeyPath?: string
  keyring?: readonly (string | KeyringEntry)[]
  keyringPath?: string
  expectedFingerprint?: string
  expectedVersion?: string
  minVersion?: string
  excludePaths?: readonly string[]
  verifyFrontendSri?: boolean
}

export interface VerifyReleaseIntegrityResult {
  ok: boolean
  version?: string
  publisherKeyId?: string
  publisherPublicKeyFingerprint?: string
  verifiedFiles: number
  extraFiles?: string[]
  errors: string[]
}

export function compareSemver(a: string, b: string): number
export function verifyReleaseIntegrity(
  options?: VerifyReleaseIntegrityOptions
): VerifyReleaseIntegrityResult
