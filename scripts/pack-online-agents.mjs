#!/usr/bin/env node
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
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

let cachedModulesPromise = null

async function loadHarborModules() {
  if (!cachedModulesPromise) {
    cachedModulesPromise = (async () => {
      const contractsDist = join(DEFAULT_REPO_ROOT, 'contracts', 'dist', 'index.js')
      const adaptersDist = join(DEFAULT_REPO_ROOT, 'agent-adapters', 'dist', 'index.js')
      if (existsSync(contractsDist) && existsSync(adaptersDist)) {
        const [contracts, adapters] = await Promise.all([
          import(pathToFileURL(contractsDist).href),
          import(pathToFileURL(adaptersDist).href)
        ])
        return { contracts, adapters }
      }
      try {
        const [contracts, adapters] = await Promise.all([
          import('../contracts/index.ts'),
          import('../agent-adapters/index.ts')
        ])
        return { contracts, adapters }
      } catch {
        throw new Error(
          'Missing built workspace artifacts (contracts/dist or agent-adapters/dist). Run "pnpm --filter @harbor/agent-adapters... build" or "pnpm build:full" first.'
        )
      }
    })()
  }
  return cachedModulesPromise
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
  const { contracts, adapters } = await loadHarborModules()
  const adapterDir = resolve(rootDir, adapterRelDir)
  const manifestPath = join(adapterDir, 'adapter.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing adapter.json in ${adapterDir}`)
  }

  const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const effectiveVersion = versionOverride ? String(versionOverride).trim() : rawManifest.version
  const candidateManifest = {
    ...rawManifest,
    version: effectiveVersion
  }

  const strictParsed = contracts.AgentPluginManifestStrictJsonSchema.safeParse(candidateManifest)
  if (!strictParsed.success) {
    const issue = strictParsed.error.issues[0]
    throw new Error(
      `Invalid adapter.json in ${adapterDir} (${issue?.path.join('.') || 'manifest'}): ${issue?.message ?? 'invalid'}`
    )
  }
  const manifest = strictParsed.data
  const driver = manifest.driver ?? 'custom'

  const contractsEntry = existsSync(join(rootDir, 'contracts', 'index.ts'))
    ? join(rootDir, 'contracts', 'index.ts')
    : join(rootDir, 'contracts', 'dist', 'index.js')

  let bundle
  if (driver === 'custom') {
    const entryRel = manifest.entry ?? './index.ts'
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
      throw new Error(`esbuild produced empty bundle for "${manifest.id}"`)
    }
  }

  const encoded = adapters.encodeHarborAgentPackage({
    manifest,
    bundle,
    privateKeyPem
  })
  if (!encoded.ok) {
    throw new Error(`Failed to encode .harbor-agent for "${manifest.id}": ${encoded.error.message}`)
  }

  const { bytes, pkg, fileSha256 } = encoded.value
  const normalizedManifest = pkg.manifest
  const fileName = `${normalizedManifest.id}-${effectiveVersion}.harbor-agent`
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
    ...(normalizedManifest.driver ? { driver: normalizedManifest.driver } : {}),
    ...(normalizedManifest.icon ? { icon: normalizedManifest.icon } : {}),
    downloadUrl: `${cleanBase}/${fileName}`,
    sha256: fileSha256,
    size: bytes.byteLength
  }

  return {
    id: normalizedManifest.id,
    version: effectiveVersion,
    fileName,
    bytes,
    fileSha256,
    pkg,
    indexEntry
  }
}

export async function packOnlineAgents(options = {}) {
  const { contracts, adapters } = await loadHarborModules()
  const rootDir = resolve(options.rootDir ?? DEFAULT_REPO_ROOT)
  const outDir = resolve(options.outDir ?? join(rootDir, 'dist-plugins'))
  const baseUrl = String(options.baseUrl ?? DEFAULT_ONLINE_PLUGINS_BASE_URL).replace(/\/+$/, '')
  const privateKeyPem = resolvePrivateKeyPem(options)
  const privKey = createPrivateKey(privateKeyPem)
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Agent plugin signing key must be Ed25519')
  }
  const pubKey = createPublicKey(privKey)
  const publicKeyPem = pubKey.export({ type: 'spki', format: 'pem' }).toString()
  const keyFingerprint = adapters.computeEd25519KeyFingerprint(pubKey)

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

  const existingEntriesById = new Map()
  if (options.existingIndexPath !== undefined && String(options.existingIndexPath).trim() !== '') {
    const existingAbs = resolve(String(options.existingIndexPath))
    if (!existsSync(existingAbs)) {
      throw new Error(`Existing agents-index.json not found: ${existingAbs}`)
    }
    let existingRaw
    try {
      existingRaw = JSON.parse(readFileSync(existingAbs, 'utf8'))
    } catch (cause) {
      throw new Error(
        `Existing agents-index.json is invalid JSON (${existingAbs}): ${cause instanceof Error ? cause.message : String(cause)}`
      )
    }
    const parsedExisting = contracts.AgentsIndexV1Schema.safeParse(existingRaw)
    if (!parsedExisting.success) {
      const issue = parsedExisting.error.issues[0]
      throw new Error(
        `Existing agents-index.json failed schema validation (${issue?.path.join('.') || 'index'}): ${issue?.message ?? 'invalid'}`
      )
    }
    const existingIndex = parsedExisting.data
    const unsignedExisting = contracts.buildUnsignedAgentsIndexPayload({
      generatedAt: existingIndex.generatedAt,
      plugins: existingIndex.plugins
    })
    const trustedPems = [
      publicKeyPem,
      ...(Array.isArray(options.trustedPublicKeyPems) ? options.trustedPublicKeyPems : [])
    ]
    const verifiedExisting = adapters.verifyAgentPayloadEd25519(
      unsignedExisting,
      existingIndex.signature,
      trustedPems
    )
    if (!verifiedExisting.ok) {
      throw new Error(
        `Existing agents-index.json failed Ed25519 signature verification: ${verifiedExisting.error.message}`
      )
    }
    for (const entry of existingIndex.plugins) {
      existingEntriesById.set(entry.id, entry)
    }
  }

  mkdirSync(outDir, { recursive: true })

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

  const unsignedIndex = contracts.buildUnsignedAgentsIndexPayload({
    generatedAt,
    plugins
  })
  const indexSignature = adapters.signAgentPayloadEd25519(unsignedIndex, privateKeyPem)
  const index = {
    ...unsignedIndex,
    signature: indexSignature
  }

  const verifiedOutput = contracts.AgentsIndexV1Schema.safeParse(index)
  if (!verifiedOutput.success) {
    const issue = verifiedOutput.error.issues[0]
    throw new Error(
      `Generated agents-index.json failed schema validation (${issue?.path.join('.') || 'index'}): ${issue?.message ?? 'invalid'}`
    )
  }

  const indexJson = JSON.stringify(index, null, 2) + '\n'
  if (Buffer.byteLength(indexJson, 'utf8') > contracts.MAX_AGENTS_INDEX_BYTES) {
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
