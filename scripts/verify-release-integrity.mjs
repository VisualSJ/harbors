import { createPublicKey, verify } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  canonicalizeJson,
  computeKeyFingerprint,
  DEFAULT_ARTIFACT_DIRS,
  extractFrontendSri,
  RELEASE_MANIFEST_SCHEMA_VERSION,
  sha256Hex
} from './generate-release-manifest.mjs'

function toPosix(input) {
  return String(input).replaceAll('\\', '/')
}

function parseSemver(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z0-9.-]+))?(?:\+[a-zA-Z0-9.-]+)?$/.exec(String(version).trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : []
  }
}

export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) {
    throw new Error(`Invalid semver comparison: "${a}" vs "${b}"`)
  }
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i]
    const ib = pb.prerelease[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    const na = /^\d+$/.test(ia) ? Number(ia) : null
    const nb = /^\d+$/.test(ib) ? Number(ib) : null
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb
    } else if (na !== null) {
      return -1
    } else if (nb !== null) {
      return 1
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1
    }
  }
  return 0
}

function loadKeyringEntries(options) {
  const entries = []
  const addPem = (pem, label) => {
    const pub = createPublicKey(pem)
    if (pub.asymmetricKeyType !== 'ed25519') {
      throw new Error(`Unsupported publisher key type for "${label}": expected ed25519`)
    }
    const fingerprint = computeKeyFingerprint(pub)
    entries.push({ keyId: label ?? `sha256:${fingerprint.slice(0, 16)}`, fingerprint, key: pub })
  }

  if (options.publicKeyPem) {
    addPem(options.publicKeyPem, 'inline')
  }
  if (options.publicKeyPath) {
    const absKey = resolve(options.publicKeyPath)
    const st = lstatSync(absKey)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Publisher public key must be a regular non-symlink file: ${absKey}`)
    }
    addPem(readFileSync(absKey, 'utf8'), absKey)
  }
  if (Array.isArray(options.keyring)) {
    for (const item of options.keyring) {
      if (typeof item === 'string') {
        addPem(item)
      } else if (item && typeof item === 'object' && typeof item.publicKeyPem === 'string') {
        if (item.revoked === true) continue
        addPem(item.publicKeyPem, item.keyId)
      }
    }
  }
  if (options.keyringPath) {
    const absRing = resolve(options.keyringPath)
    const st = lstatSync(absRing)
    if (st.isSymbolicLink()) {
      throw new Error(`Keyring path must not be a symlink: ${absRing}`)
    }
    if (st.isDirectory()) {
      for (const name of readdirSync(absRing).sort()) {
        if (!name.endsWith('.pem') && !name.endsWith('.pub')) continue
        const full = join(absRing, name)
        const fst = lstatSync(full)
        if (fst.isSymbolicLink() || !fst.isFile()) {
          throw new Error(`Keyring entry must be a regular non-symlink file: ${name}`)
        }
        addPem(readFileSync(full, 'utf8'), name)
      }
    } else if (st.isFile()) {
      const parsed = JSON.parse(readFileSync(absRing, 'utf8'))
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.keys) ? parsed.keys : []
      for (const item of list) {
        if (item?.revoked === true) continue
        if (typeof item === 'string') {
          addPem(item)
        } else if (item && typeof item.publicKeyPem === 'string') {
          addPem(item.publicKeyPem, item.keyId)
        }
      }
    }
  }
  return entries
}

function collectDiskFiles(rootDir, artifactDirs, excludedRelPaths) {
  const resolvedRoot = resolve(rootDir)
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep
  const excluded = new Set(excludedRelPaths.map(p => toPosix(p).replace(/^\.\//, '')))
  const files = []
  const errors = []

  for (const rawDir of artifactDirs) {
    const normalizedDir = toPosix(rawDir).replace(/\/+$/, '')
    const absDir = resolve(resolvedRoot, normalizedDir)
    if (!absDir.startsWith(rootPrefix) && absDir !== resolvedRoot) {
      errors.push(`Artifact directory escapes root: ${rawDir}`)
      continue
    }
    if (!existsSync(absDir)) {
      errors.push(`Missing artifact directory: ${normalizedDir}`)
      continue
    }
    const dirStat = lstatSync(absDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      errors.push(`Artifact directory must be a regular non-symlink directory: ${normalizedDir}`)
      continue
    }
    const walk = current => {
      for (const name of readdirSync(current).sort()) {
        const full = join(current, name)
        const rel = toPosix(relative(resolvedRoot, full))
        if (excluded.has(rel)) continue
        const st = lstatSync(full)
        if (st.isSymbolicLink()) {
          errors.push(`Symlink forbidden inside release artifacts: ${rel}`)
          continue
        }
        if (st.isDirectory()) {
          walk(full)
        } else if (st.isFile()) {
          files.push(rel)
        } else {
          errors.push(`Unsupported non-regular file inside release artifacts: ${rel}`)
        }
      }
    }
    walk(absDir)
  }

  files.sort()
  return { files, errors }
}

export function verifyReleaseIntegrity(options = {}) {
  const errors = []
  const rootDir = resolve(options.rootDir ?? process.cwd())
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : rootDir + sep

  // 1. Load manifest & signature
  let envelope = options.manifestEnvelope
  if (!envelope) {
    const manifestPath = resolve(options.manifestPath ?? join(rootDir, 'release-manifest.json'))
    if (!existsSync(manifestPath)) {
      return { ok: false, errors: [`Missing release manifest: ${manifestPath}`], verifiedFiles: 0 }
    }
    const mst = lstatSync(manifestPath)
    if (mst.isSymbolicLink() || !mst.isFile()) {
      return { ok: false, errors: [`Release manifest must be a regular non-symlink file: ${manifestPath}`], verifiedFiles: 0 }
    }
    try {
      envelope = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch (err) {
      return { ok: false, errors: [`Invalid JSON in release manifest: ${err.message}`], verifiedFiles: 0 }
    }
  }

  const manifest = envelope?.manifest ?? (envelope?.schemaVersion ? envelope : null)
  let signature = options.signature
  if (!signature && typeof envelope?.signature === 'string') {
    signature = envelope.signature
  }
  if (!signature && options.signaturePath) {
    const sigPath = resolve(options.signaturePath)
    if (!existsSync(sigPath)) {
      return { ok: false, errors: [`Missing detached signature file: ${sigPath}`], verifiedFiles: 0 }
    }
    signature = readFileSync(sigPath, 'utf8').trim()
  }

  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, errors: ['Missing manifest object in release envelope'], verifiedFiles: 0 }
  }
  if (manifest.schemaVersion !== RELEASE_MANIFEST_SCHEMA_VERSION) {
    errors.push(`Unsupported manifest schemaVersion: ${String(manifest.schemaVersion)}`)
  }
  if (typeof signature !== 'string' || signature.trim().length === 0) {
    errors.push('Missing Ed25519 signature')
  }
  if (typeof manifest.version !== 'string' || !parseSemver(manifest.version)) {
    errors.push(`Invalid manifest version: ${String(manifest.version)}`)
  }
  if (typeof manifest.publisherPublicKeyFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.publisherPublicKeyFingerprint)) {
    errors.push('Missing or invalid publisherPublicKeyFingerprint (expected 64 lowercase hex chars)')
  }
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    errors.push('Manifest artifacts list is missing or empty')
  }

  // 2. Load trusted publisher keyring
  let keyringEntries = []
  try {
    keyringEntries = loadKeyringEntries(options)
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err))
  }
  if (keyringEntries.length === 0) {
    errors.push('No trusted Ed25519 publisher public keys provided')
  }

  // 3. Match publisher fingerprint (and optional expected fingerprint pin)
  const expectedFp = options.expectedFingerprint?.toLowerCase()
  if (expectedFp && manifest.publisherPublicKeyFingerprint !== expectedFp) {
    errors.push(
      `Publisher key fingerprint mismatch: expected=${expectedFp}, manifest=${String(manifest.publisherPublicKeyFingerprint)}`
    )
  }

  const matchedKey = keyringEntries.find(
    entry => entry.fingerprint === manifest.publisherPublicKeyFingerprint
  )
  if (!matchedKey) {
    errors.push(
      `Untrusted publisher key fingerprint: ${String(manifest.publisherPublicKeyFingerprint)}`
    )
  }

  // 4. Verify Ed25519 signature over canonicalized manifest
  if (matchedKey && typeof signature === 'string' && signature.trim().length > 0) {
    try {
      const sigBuf = Buffer.from(signature.trim(), 'base64')
      const canonical = canonicalizeJson(manifest)
      const valid = verify(null, Buffer.from(canonical, 'utf8'), matchedKey.key, sigBuf)
      if (!valid) {
        errors.push('Invalid Ed25519 signature over canonical release manifest')
      }
    } catch (err) {
      errors.push(`Signature verification error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 5. Version match and anti-downgrade check
  if (options.expectedVersion && typeof manifest.version === 'string' && manifest.version !== options.expectedVersion) {
    errors.push(
      `Release version mismatch: expected=${options.expectedVersion}, manifest=${manifest.version}`
    )
  }
  if (options.minVersion && typeof manifest.version === 'string' && parseSemver(manifest.version)) {
    try {
      if (compareSemver(manifest.version, options.minVersion) < 0) {
        errors.push(
          `Release downgrade rejected: manifest=${manifest.version} < minVersion=${options.minVersion}`
        )
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }

  // 6. Verify all registered artifact hashes, sizes, and forbid unregistered extra files
  const artifactDirs =
    Array.isArray(manifest.artifactDirs) && manifest.artifactDirs.length > 0
      ? manifest.artifactDirs.map(d => toPosix(d).replace(/\/+$/, ''))
      : [...DEFAULT_ARTIFACT_DIRS]

  const excludedRelPaths = (options.excludePaths ?? []).map(p => toPosix(p))
  if (options.manifestPath) {
    const absManifest = resolve(options.manifestPath)
    if (absManifest.startsWith(rootPrefix)) {
      excludedRelPaths.push(toPosix(relative(rootDir, absManifest)))
    }
  }
  if (options.signaturePath) {
    const absSig = resolve(options.signaturePath)
    if (absSig.startsWith(rootPrefix)) {
      excludedRelPaths.push(toPosix(relative(rootDir, absSig)))
    }
  }

  const registeredPaths = new Set()
  let verifiedFiles = 0

  if (Array.isArray(manifest.artifacts)) {
    for (const item of manifest.artifacts) {
      if (!item || typeof item.path !== 'string' || typeof item.sha256 !== 'string' || typeof item.size !== 'number') {
        errors.push('Malformed artifact entry in release manifest')
        continue
      }
      const normPath = toPosix(item.path).replace(/^\.\//, '')
      if (registeredPaths.has(normPath)) {
        errors.push(`Duplicate artifact entry in manifest: ${normPath}`)
        continue
      }
      registeredPaths.add(normPath)
      if (!/^[0-9a-f]{64}$/.test(item.sha256)) {
        errors.push(`Invalid SHA-256 hex digest for artifact: ${normPath}`)
        continue
      }
      const absFile = resolve(rootDir, normPath)
      if (!absFile.startsWith(rootPrefix)) {
        errors.push(`Artifact path escapes root directory: ${normPath}`)
        continue
      }
      if (!existsSync(absFile)) {
        errors.push(`Missing artifact file: ${normPath}`)
        continue
      }
      const st = lstatSync(absFile)
      if (st.isSymbolicLink() || !st.isFile()) {
        errors.push(`Artifact file must be a regular non-symlink file: ${normPath}`)
        continue
      }
      const bytes = readFileSync(absFile)
      if (bytes.length !== item.size) {
        errors.push(`Artifact size mismatch for ${normPath}: expected=${item.size}, actual=${bytes.length}`)
        continue
      }
      const actualHash = sha256Hex(bytes)
      if (actualHash !== item.sha256) {
        errors.push(`Artifact SHA-256 mismatch for ${normPath}: expected=${item.sha256}, actual=${actualHash}`)
        continue
      }
      verifiedFiles += 1
    }
  }

  const disk = collectDiskFiles(rootDir, artifactDirs, excludedRelPaths)
  errors.push(...disk.errors)
  const extraFiles = disk.files.filter(f => !registeredPaths.has(f))
  if (extraFiles.length > 0) {
    errors.push(`Unregistered extra files detected in release artifacts: ${extraFiles.join(', ')}`)
  }

  // 7. Verify frontend/dist/index.html SRI attributes match both disk and manifest.frontendSri
  if (options.verifyFrontendSri !== false && artifactDirs.includes('frontend/dist')) {
    try {
      const actualSri = extractFrontendSri(join(rootDir, 'frontend/dist'), {
        requireSriAttributes: true
      })
      const manifestSri =
        manifest.frontendSri && typeof manifest.frontendSri === 'object' ? manifest.frontendSri : {}
      const actualKeys = Object.keys(actualSri).sort()
      const manifestKeys = Object.keys(manifestSri).sort()
      if (actualKeys.join('\0') !== manifestKeys.join('\0')) {
        errors.push(
          `Frontend SRI asset set mismatch: manifest=[${manifestKeys.join(', ')}], disk=[${actualKeys.join(', ')}]`
        )
      }
      for (const key of actualKeys) {
        if (manifestSri[key] !== actualSri[key]) {
          errors.push(`Frontend SRI mismatch for ${key}: manifest=${manifestSri[key]}, disk=${actualSri[key]}`)
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }

  return {
    ok: errors.length === 0,
    version: manifest.version,
    publisherKeyId: manifest.publisherKeyId,
    publisherPublicKeyFingerprint: manifest.publisherPublicKeyFingerprint,
    verifiedFiles,
    extraFiles,
    errors
  }
}

function runCli() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      manifest: { type: 'string' },
      sig: { type: 'string' },
      'public-key': { type: 'string' },
      keyring: { type: 'string' },
      'expected-fingerprint': { type: 'string' },
      'expected-version': { type: 'string' },
      'min-version': { type: 'string' }
    }
  })

  if (!values['public-key'] && !values.keyring) {
    throw new Error(
      'Usage: node scripts/verify-release-integrity.mjs (--public-key <pub.pem> | --keyring <file|dir>) [--root .] [--manifest release-manifest.json] [--sig release-manifest.json.sig] [--expected-version x.y.z] [--min-version x.y.z]'
    )
  }

  const result = verifyReleaseIntegrity({
    rootDir: values.root ? resolve(values.root) : process.cwd(),
    manifestPath: values.manifest ? resolve(values.manifest) : undefined,
    signaturePath: values.sig ? resolve(values.sig) : undefined,
    publicKeyPath: values['public-key'] ? resolve(values['public-key']) : undefined,
    keyringPath: values.keyring ? resolve(values.keyring) : undefined,
    expectedFingerprint: values['expected-fingerprint'],
    expectedVersion: values['expected-version'],
    minVersion: values['min-version']
  })

  if (!result.ok) {
    console.error('[verify-release-integrity] FAILED')
    for (const err of result.errors) {
      console.error(`  - ${err}`)
    }
    process.exitCode = 1
    return
  }

  console.log(
    `[verify-release-integrity] PASSED: version=${result.version}, files=${result.verifiedFiles}, keyId=${result.publisherKeyId}`
  )
}

function isExecutedDirectly() {
  const entryArg = process.argv[1]
  if (!entryArg) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entryArg)
  } catch {
    return false
  }
}

if (isExecutedDirectly()) {
  try {
    runCli()
  } catch (err) {
    console.error(`[verify-release-integrity] ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}
