import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export const DEFAULT_ARTIFACT_DIRS = Object.freeze([
  'frontend/dist',
  'cli/dist',
  'server/dist',
  'hub/dist'
])

export const RELEASE_MANIFEST_SCHEMA_VERSION = 1

function toPosix(input) {
  return String(input).replaceAll('\\', '/')
}

export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map(item => canonicalizeJson(item)).join(',') + ']'
  }
  const keys = Object.keys(value)
    .filter(key => value[key] !== undefined)
    .sort()
  return (
    '{' +
    keys.map(key => JSON.stringify(key) + ':' + canonicalizeJson(value[key])).join(',') +
    '}'
  )
}

export function computeKeyFingerprint(publicKeyPemOrObject) {
  const pubKey =
    typeof publicKeyPemOrObject === 'string' || Buffer.isBuffer(publicKeyPemOrObject)
      ? createPublicKey(publicKeyPemOrObject)
      : publicKeyPemOrObject
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Release publisher key must be Ed25519')
  }
  const spkiDer = pubKey.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(spkiDer).digest('hex')
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function sriSha384(buffer) {
  return 'sha384-' + createHash('sha384').update(buffer).digest('base64')
}

function normalizeLocalAssetKey(rawUrl) {
  const cleanUrl = String(rawUrl).split('#', 1)[0].split('?', 1)[0].trim()
  if (!cleanUrl || /^(?:https?:)?\/\//i.test(cleanUrl) || /^(?:data|blob|javascript):/i.test(cleanUrl)) {
    return null
  }
  const rel = toPosix(cleanUrl).replace(/^\.\//, '').replace(/^\/+/, '')
  return rel || null
}

export function extractFrontendSri(frontendDistDir, options = {}) {
  const requireSriAttributes = options.requireSriAttributes ?? true
  const resolvedDist = resolve(frontendDistDir)
  const indexPath = join(resolvedDist, 'index.html')
  if (!existsSync(indexPath)) {
    throw new Error(`Missing frontend/dist/index.html at ${indexPath}`)
  }
  const html = readFileSync(indexPath, 'utf8')
  const entries = {}

  const processTag = (kind, attrs, urlAttr) => {
    const urlMatch = new RegExp(`\\b${urlAttr}\\s*=\\s*["']([^"']+)["']`, 'i').exec(attrs)
    if (!urlMatch) return
    const assetRel = normalizeLocalAssetKey(urlMatch[1])
    if (!assetRel) return
    const assetPath = resolve(resolvedDist, assetRel)
    const prefix = resolvedDist.endsWith(sep) ? resolvedDist : resolvedDist + sep
    if (!assetPath.startsWith(prefix)) {
      throw new Error(`Frontend HTML references path outside dist: ${urlMatch[1]}`)
    }
    const lst = lstatSync(assetPath)
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Frontend asset must be a regular non-symlink file: ${assetRel}`)
    }
    const expectedIntegrity = sriSha384(readFileSync(assetPath))
    const integrityMatch = /\bintegrity\s*=\s*["']([^"']+)["']/i.exec(attrs)
    if (requireSriAttributes) {
      if (!integrityMatch) {
        throw new Error(`Missing integrity attribute on ${kind} asset "${urlMatch[1]}"`)
      }
      if (integrityMatch[1].trim() !== expectedIntegrity) {
        throw new Error(
          `SRI mismatch on ${kind} asset "${urlMatch[1]}": html=${integrityMatch[1].trim()}, actual=${expectedIntegrity}`
        )
      }
    }
    entries[assetRel] = integrityMatch ? integrityMatch[1].trim() : expectedIntegrity
  }

  for (const m of html.matchAll(/<script\b([^>]*)>/gi)) {
    processTag('script', m[1] ?? '', 'src')
  }
  for (const m of html.matchAll(/<link\b([^>]*?)(\/?)>/gi)) {
    const attrs = m[1] ?? ''
    const relMatch = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)
    const relTokens = (relMatch?.[1] ?? '').trim().toLowerCase().split(/\s+/)
    if (relTokens.includes('stylesheet') || relTokens.includes('modulepreload')) {
      processTag('link', attrs, 'href')
    }
  }

  const sorted = {}
  for (const key of Object.keys(entries).sort()) {
    sorted[key] = entries[key]
  }
  return sorted
}

function isExcludedManifestFile(relPath, excludedPaths) {
  return excludedPaths.has(toPosix(relPath))
}

export function collectArtifactEntries(rootDir, artifactDirs = DEFAULT_ARTIFACT_DIRS, excludedRelPaths = []) {
  const resolvedRoot = resolve(rootDir)
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep
  const excluded = new Set(excludedRelPaths.map(p => toPosix(p).replace(/^\.\//, '')))
  const artifacts = []

  for (const rawDir of artifactDirs) {
    const normalizedDir = toPosix(rawDir).replace(/\/+$/, '')
    const absDir = resolve(resolvedRoot, normalizedDir)
    if (!absDir.startsWith(rootPrefix) && absDir !== resolvedRoot) {
      throw new Error(`Artifact directory escapes root: ${rawDir}`)
    }
    if (!existsSync(absDir)) {
      throw new Error(`Missing required artifact directory: ${normalizedDir}`)
    }
    const dirStat = lstatSync(absDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Artifact directory must be a real non-symlink directory: ${normalizedDir}`)
    }

    const walk = current => {
      const names = readdirSync(current).sort()
      for (const name of names) {
        const full = join(current, name)
        const rel = toPosix(relative(resolvedRoot, full))
        if (isExcludedManifestFile(rel, excluded)) continue
        const st = lstatSync(full)
        if (st.isSymbolicLink()) {
          throw new Error(`Symlink forbidden inside release artifacts: ${rel}`)
        }
        if (st.isDirectory()) {
          walk(full)
        } else if (st.isFile()) {
          const bytes = readFileSync(full)
          artifacts.push({
            path: rel,
            sha256: sha256Hex(bytes),
            size: bytes.length
          })
        } else {
          throw new Error(`Unsupported non-regular file inside release artifacts: ${rel}`)
        }
      }
    }
    walk(absDir)
  }

  artifacts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return artifacts
}

function readPackageVersion(rootDir) {
  const pkgPath = join(resolve(rootDir), 'package.json')
  if (!existsSync(pkgPath)) return '0.0.0'
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

export function generateReleaseManifest(options = {}) {
  const rootDir = resolve(options.rootDir ?? process.cwd())
  const artifactDirs = [...(options.artifactDirs ?? DEFAULT_ARTIFACT_DIRS)]
  const version = options.version ?? readPackageVersion(rootDir)
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(version)) {
    throw new Error(`Invalid semver release version: ${version}`)
  }

  const privateKeyPem =
    options.privateKeyPem ??
    (options.privateKeyPath ? readFileSync(resolve(options.privateKeyPath), 'utf8') : null)
  if (!privateKeyPem) {
    throw new Error('Ed25519 private key is required (privateKeyPem or privateKeyPath)')
  }
  const privKey = createPrivateKey(privateKeyPem)
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Release signing key must be Ed25519')
  }
  const pubKey = createPublicKey(privKey)
  const fingerprint = computeKeyFingerprint(pubKey)
  const publisherKeyId = options.publisherKeyId ?? `sha256:${fingerprint.slice(0, 16)}`

  const excludedRelPaths = (options.excludePaths ?? []).map(p => toPosix(p))
  if (options.outPath) {
    const absOut = resolve(options.outPath)
    const rootPrefix = rootDir.endsWith(sep) ? rootDir : rootDir + sep
    if (absOut.startsWith(rootPrefix)) {
      excludedRelPaths.push(toPosix(relative(rootDir, absOut)))
      excludedRelPaths.push(toPosix(relative(rootDir, options.sigOutPath ?? `${absOut}.sig`)))
    }
  }

  const artifacts = collectArtifactEntries(rootDir, artifactDirs, excludedRelPaths)
  const frontendDir = artifactDirs.find(dir => toPosix(dir).replace(/\/+$/, '') === 'frontend/dist')
  const frontendSri =
    frontendDir && options.includeFrontendSri !== false
      ? extractFrontendSri(join(rootDir, frontendDir), {
          requireSriAttributes: options.requireSriAttributes ?? true
        })
      : {}

  const manifest = {
    schemaVersion: RELEASE_MANIFEST_SCHEMA_VERSION,
    version,
    createdAt: options.createdAt ?? new Date().toISOString(),
    publisherKeyId,
    publisherPublicKeyFingerprint: fingerprint,
    artifactDirs: artifactDirs.map(d => toPosix(d).replace(/\/+$/, '')),
    buildMetadata: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      ...(options.gitCommit ? { gitCommit: options.gitCommit } : {}),
      ...(options.builder ? { builder: options.builder } : {}),
      ...(options.buildMetadata && typeof options.buildMetadata === 'object'
        ? options.buildMetadata
        : {})
    },
    frontendSri,
    artifacts
  }

  const canonicalPayload = canonicalizeJson(manifest)
  const signature = sign(null, Buffer.from(canonicalPayload, 'utf8'), privKey).toString('base64')
  const envelope = {
    manifest,
    signature,
    signatureAlgorithm: 'ed25519'
  }

  if (options.outPath) {
    const absOut = resolve(options.outPath)
    mkdirSync(dirname(absOut), { recursive: true })
    writeFileSync(absOut, JSON.stringify(envelope, null, 2) + '\n', 'utf8')
    if (options.sigOutPath) {
      const absSig = resolve(options.sigOutPath)
      mkdirSync(dirname(absSig), { recursive: true })
      writeFileSync(absSig, signature + '\n', 'utf8')
    }
  }

  return {
    manifest,
    canonicalPayload,
    signature,
    envelope,
    publisherPublicKeyPem: pubKey.export({ type: 'spki', format: 'pem' }).toString()
  }
}

function runCli() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      version: { type: 'string' },
      'private-key': { type: 'string' },
      'key-id': { type: 'string' },
      out: { type: 'string' },
      'sig-out': { type: 'string' },
      dirs: { type: 'string' },
      'git-commit': { type: 'string' },
      builder: { type: 'string' }
    }
  })

  if (!values['private-key']) {
    throw new Error(
      'Usage: node scripts/generate-release-manifest.mjs --private-key <key.pem> [--root .] [--version x.y.z] [--out release-manifest.json] [--sig-out release-manifest.json.sig]'
    )
  }

  const rootDir = resolve(values.root ?? process.cwd())
  const outPath = resolve(values.out ?? join(rootDir, 'release-manifest.json'))
  const artifactDirs = values.dirs
    ? values.dirs.split(',').map(s => s.trim()).filter(Boolean)
    : DEFAULT_ARTIFACT_DIRS

  const result = generateReleaseManifest({
    rootDir,
    version: values.version,
    privateKeyPath: values['private-key'],
    publisherKeyId: values['key-id'],
    outPath,
    sigOutPath: values['sig-out'] ? resolve(values['sig-out']) : undefined,
    artifactDirs,
    gitCommit: values['git-commit'] ?? process.env.GITHUB_SHA,
    builder: values.builder ?? (process.env.GITHUB_ACTIONS ? 'github-actions' : 'local')
  })

  console.log(
    `Generated release manifest: version=${result.manifest.version}, files=${result.manifest.artifacts.length}, sri=${Object.keys(result.manifest.frontendSri).length}, keyId=${result.manifest.publisherKeyId}`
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
    console.error(`[generate-release-manifest] ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}
