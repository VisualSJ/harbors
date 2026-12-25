#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import * as esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = resolve(__dirname, '..')
export const DEFAULT_ONLINE_PLUGINS_BASE_URL = 'https://itharbors.github.io/plugins'

export const BUILTIN_ADAPTER_DIRS = Object.freeze({
  antigravity: 'agent-adapters/antigravity-adapter',
  codex: 'agent-adapters/codex-adapter',
  claude: 'agent-adapters/claude-adapter',
  acp: 'agent-adapters/acp-adapter',
  generic: 'agent-adapters/generic-pty-adapter'
})

export function canonicalizeAgentJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalizeAgentJson(item)).join(',') + ']'
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
  return (
    '{' +
    keys.map((key) => JSON.stringify(key) + ':' + canonicalizeAgentJson(value[key])).join(',') +
    '}'
  )
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function computeEd25519KeyFingerprint(publicKeyPemOrObj) {
  const pubKey =
    typeof publicKeyPemOrObj === 'string' || Buffer.isBuffer(publicKeyPemOrObj)
      ? createPublicKey(publicKeyPemOrObj)
      : publicKeyPemOrObj
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Agent plugin signing key must be Ed25519')
  }
  const spkiDer = pubKey.export({ type: 'spki', format: 'der' })
  return sha256Hex(spkiDer)
}

export function signPayloadEd25519(payloadWithoutSig, privateKeyPem) {
  const privKey = createPrivateKey(privateKeyPem)
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Agent plugin signing key must be Ed25519')
  }
  const pubKey = createPublicKey(privKey)
  const keyFingerprint = computeEd25519KeyFingerprint(pubKey)
  const canonical = canonicalizeAgentJson(payloadWithoutSig)
  const sig = sign(null, Buffer.from(canonical, 'utf8'), privKey).toString('base64')
  return {
    keyFingerprint,
    alg: 'ed25519',
    sig
  }
}

function resolvePrivateKeyPem(options) {
  if (options.privateKeyPem && String(options.privateKeyPem).trim()) {
    return normalizePemOrBase64Key(String(options.privateKeyPem))
  }
  if (options.privateKeyPath) {
    return normalizePemOrBase64Key(readFileSync(resolve(options.privateKeyPath), 'utf8'))
  }
  if (process.env.HARBOR_RELEASE_ED25519_KEY && process.env.HARBOR_RELEASE_ED25519_KEY.trim()) {
    return normalizePemOrBase64Key(process.env.HARBOR_RELEASE_ED25519_KEY)
  }
  throw new Error(
    'Ed25519 signing private key is required (--private-key <path> or HARBOR_RELEASE_ED25519_KEY)'
  )
}

function normalizePemOrBase64Key(raw) {
  const trimmed = raw.trim()
  if (trimmed.includes('BEGIN PRIVATE KEY')) {
    return trimmed + '\n'
  }
  return Buffer.from(trimmed, 'base64').toString('utf8').trim() + '\n'
}

export async function packSingleBuiltinAdapter(input) {
  const { rootDir, adapterRelDir, versionOverride, privateKeyPem, baseUrl } = input
  const adapterDir = resolve(rootDir, adapterRelDir)
  const manifestPath = join(adapterDir, 'adapter.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing adapter.json in ${adapterDir}`)
  }

  const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const driver = rawManifest.driver ?? 'custom'
  const effectiveVersion = versionOverride ? String(versionOverride).trim() : rawManifest.version
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(effectiveVersion)) {
    throw new Error(`Invalid SemVer "${effectiveVersion}" for adapter "${rawManifest.id}"`)
  }

  const contractsEntry = existsSync(join(rootDir, 'contracts', 'index.ts'))
    ? join(rootDir, 'contracts', 'index.ts')
    : join(rootDir, 'contracts', 'dist', 'index.js')

  let bundle
  if (driver === 'custom') {
    const entryRel = rawManifest.entry ?? './index.ts'
    const entryAbs = resolve(adapterDir, entryRel)
    const built = await esbuild.build({
      entryPoints: [entryAbs],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      logLevel: 'silent',
      external: ['node:*', ...builtinModules],
      plugins: [
        {
          name: 'harbor-builtin-contracts',
          setup(build) {
            build.onResolve({ filter: /^@harbor\/contracts$/ }, () => ({
              path: contractsEntry
            }))
            build.onResolve({ filter: /^@harbor\// }, (args) => ({
              errors: [
                {
                  text: `Built-in adapter bundle cannot import "${args.path}" (only @harbor/contracts allowed)`
                }
              ]
            }))
          }
        }
      ]
    })
    bundle = built.outputFiles?.[0]?.text
    if (!bundle || !bundle.trim()) {
      throw new Error(`esbuild produced empty bundle for "${rawManifest.id}"`)
    }
  }

  const normalizedManifest = {
    ...rawManifest,
    version: effectiveVersion,
    driver
  }
  if (driver === 'custom') {
    normalizedManifest.entry = './index.mjs'
  } else {
    delete normalizedManifest.entry
  }

  const contentSha256 = sha256Hex(
    Buffer.from(
      canonicalizeAgentJson({
        format: 'harbor-agent-v1',
        manifest: normalizedManifest,
        ...(bundle !== undefined ? { bundle } : {})
      }),
      'utf8'
    )
  )

  const unsignedPkg = {
    format: 'harbor-agent-v1',
    manifest: normalizedManifest,
    ...(bundle !== undefined ? { bundle } : {}),
    sha256: contentSha256
  }
  const signature = signPayloadEd25519(unsignedPkg, privateKeyPem)
  const pkg = {
    ...unsignedPkg,
    signature
  }

  const jsonBytes = Buffer.from(JSON.stringify(pkg), 'utf8')
  if (jsonBytes.byteLength > 16 * 1024 * 1024) {
    throw new Error(`Unpacked package for "${rawManifest.id}" exceeds 16 MiB limit`)
  }
  const compressed = gzipSync(jsonBytes, { level: 9 })
  if (compressed.byteLength > 4 * 1024 * 1024) {
    throw new Error(`Compressed package for "${rawManifest.id}" exceeds 4 MiB limit`)
  }

  const fileName = `${normalizedManifest.id}-${effectiveVersion}.harbor-agent`
  const fileSha256 = sha256Hex(compressed)
  const cleanBase = String(baseUrl || DEFAULT_ONLINE_PLUGINS_BASE_URL).replace(/\/+$/, '')

  const indexEntry = {
    id: normalizedManifest.id,
    displayName: normalizedManifest.displayName,
    description: normalizedManifest.description,
    ...(normalizedManifest.descriptionZh ? { descriptionZh: normalizedManifest.descriptionZh } : {}),
    version: effectiveVersion,
    adapterApiVersion: normalizedManifest.adapterApiVersion,
    ...(normalizedManifest.minHarborVersion
      ? { minHarborVersion: normalizedManifest.minHarborVersion }
      : {}),
    ...(normalizedManifest.icon ? { icon: normalizedManifest.icon } : {}),
    downloadUrl: `${cleanBase}/${fileName}`,
    sha256: fileSha256,
    size: compressed.byteLength
  }

  return {
    id: normalizedManifest.id,
    version: effectiveVersion,
    fileName,
    bytes: compressed,
    fileSha256,
    pkg,
    indexEntry
  }
}

export async function packOnlineAgents(options = {}) {
  const rootDir = resolve(options.rootDir ?? DEFAULT_REPO_ROOT)
  const outDir = resolve(options.outDir ?? join(rootDir, 'dist-plugins'))
  const baseUrl = String(options.baseUrl ?? DEFAULT_ONLINE_PLUGINS_BASE_URL).replace(/\/+$/, '')
  const privateKeyPem = resolvePrivateKeyPem(options)
  const privKey = createPrivateKey(privateKeyPem)
  const pubKey = createPublicKey(privKey)
  const publicKeyPem = pubKey.export({ type: 'spki', format: 'pem' }).toString()
  const keyFingerprint = computeEd25519KeyFingerprint(pubKey)

  const targetPlugin = options.plugin ? String(options.plugin).trim() : 'all'
  const selectedIds =
    targetPlugin === 'all'
      ? Object.keys(BUILTIN_ADAPTER_DIRS)
      : targetPlugin
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)

  for (const id of selectedIds) {
    if (!Object.hasOwn(BUILTIN_ADAPTER_DIRS, id)) {
      throw new Error(
        `Unknown built-in plugin "${id}". Expected "all" or one of: ${Object.keys(BUILTIN_ADAPTER_DIRS).join(', ')}`
      )
    }
  }

  mkdirSync(outDir, { recursive: true })

  const existingEntriesById = new Map()
  if (options.existingIndexPath && existsSync(resolve(options.existingIndexPath))) {
    const existingRaw = JSON.parse(readFileSync(resolve(options.existingIndexPath), 'utf8'))
    if (Array.isArray(existingRaw?.plugins)) {
      for (const entry of existingRaw.plugins) {
        if (entry && typeof entry.id === 'string') {
          existingEntriesById.set(entry.id, entry)
        }
      }
    }
  }

  const packedPackages = []
  for (const id of selectedIds) {
    const packed = await packSingleBuiltinAdapter({
      rootDir,
      adapterRelDir: BUILTIN_ADAPTER_DIRS[id],
      versionOverride: options.version,
      privateKeyPem,
      baseUrl
    })
    const outPath = join(outDir, packed.fileName)
    writeFileSync(outPath, packed.bytes)
    existingEntriesById.set(packed.id, packed.indexEntry)
    packedPackages.push({
      id: packed.id,
      version: packed.version,
      fileName: packed.fileName,
      outPath,
      size: packed.bytes.byteLength,
      sha256: packed.fileSha256
    })
  }

  const orderedIds = [
    ...Object.keys(BUILTIN_ADAPTER_DIRS).filter((id) => existingEntriesById.has(id)),
    ...[...existingEntriesById.keys()].filter((id) => !Object.hasOwn(BUILTIN_ADAPTER_DIRS, id)).sort()
  ]
  const plugins = orderedIds.map((id) => existingEntriesById.get(id))
  const generatedAt = options.generatedAt ?? new Date().toISOString()

  const unsignedIndex = {
    format: 'harbor-agents-index-v1',
    generatedAt,
    plugins
  }
  const indexSignature = signPayloadEd25519(unsignedIndex, privateKeyPem)
  const index = {
    ...unsignedIndex,
    signature: indexSignature
  }

  const indexJson = JSON.stringify(index, null, 2) + '\n'
  if (Buffer.byteLength(indexJson, 'utf8') > 1024 * 1024) {
    throw new Error('Generated agents-index.json exceeds 1 MiB safety limit')
  }
  const indexPath = join(outDir, 'agents-index.json')
  writeFileSync(indexPath, indexJson, 'utf8')

  return {
    outDir,
    indexPath,
    index,
    packages: packedPackages,
    keyFingerprint,
    publicKeyPem
  }
}

async function runCli() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      'out-dir': { type: 'string' },
      plugin: { type: 'string' },
      version: { type: 'string' },
      'base-url': { type: 'string' },
      'private-key': { type: 'string' },
      'existing-index': { type: 'string' }
    }
  })

  const result = await packOnlineAgents({
    rootDir: values.root,
    outDir: values['out-dir'],
    plugin: values.plugin ?? 'all',
    version: values.version,
    baseUrl: values['base-url'],
    privateKeyPath: values['private-key'],
    existingIndexPath: values['existing-index']
  })

  console.log(
    `Packed ${result.packages.length} agent package(s) -> ${result.outDir} (index: ${result.indexPath}, keyFingerprint: ${result.keyFingerprint})`
  )
  for (const pkg of result.packages) {
    console.log(`  • ${pkg.fileName} (${pkg.size} bytes, sha256=${pkg.sha256})`)
  }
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
  runCli().catch((err) => {
    console.error(`[pack-online-agents] ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  })
}
