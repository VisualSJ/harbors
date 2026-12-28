import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { generateReleaseManifest, sha256Hex } from './generate-release-manifest.mjs'
import { verifyReleaseIntegrity } from './verify-release-integrity.mjs'
import { isValidSemver } from './bump-version.mjs'

export const RELEASE_TARGETS = Object.freeze({
  hub: Object.freeze({
    name: 'harbor-hub',
    packages: Object.freeze(['contracts', 'hub']),
    includeFrontend: true,
    artifactDirs: Object.freeze(['frontend/dist', 'contracts/dist', 'hub/dist']),
    bins: Object.freeze({
      'harbor-hub': './bin/harbor-hub'
    })
  }),
  full: Object.freeze({
    name: 'harbors',
    packages: Object.freeze([
      'contracts',
      'pty',
      'agent-adapters',
      'hub',
      'core',
      'server',
      'cli'
    ]),
    includeFrontend: true,
    artifactDirs: Object.freeze([
      'frontend/dist',
      'contracts/dist',
      'pty/dist',
      'agent-adapters/dist',
      'hub/dist',
      'core/dist',
      'server/dist',
      'cli/dist'
    ]),
    bins: Object.freeze({
      harbor: './bin/harbor',
      'harbor-hub': './bin/harbor-hub'
    })
  })
})

function shortGitSha(rootDir) {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 8)
  try {
    return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return ''
  }
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function resolvePackageDir(fromPkgJsonPath, depName) {
  const req = createRequire(fromPkgJsonPath)
  try {
    return dirname(req.resolve(`${depName}/package.json`))
  } catch {
    // Fallback when package "exports" hides ./package.json
    const resolvedEntry = req.resolve(depName)
    let cur = dirname(resolvedEntry)
    while (cur !== dirname(cur)) {
      const candidate = join(cur, 'package.json')
      if (existsSync(candidate)) {
        const parsed = readJson(candidate)
        if (parsed.name === depName) return cur
      }
      cur = dirname(cur)
    }
    throw new Error(`Unable to locate package directory for dependency "${depName}" from ${fromPkgJsonPath}`)
  }
}

function collectRuntimeDeps(rootDir, stagingDir, workspacePackages) {
  const rootCopied = new Map() // depName -> version

  const installDep = (depName, depSrcDir, hostNodeModulesDir) => {
    const depPkg = readJson(join(depSrcDir, 'package.json'))
    const depVer = depPkg.version
    const existingRootVer = rootCopied.get(depName)
    let targetDir

    if (!existingRootVer) {
      targetDir = join(stagingDir, 'node_modules', depName)
      rootCopied.set(depName, depVer)
    } else if (existingRootVer === depVer) {
      return
    } else {
      targetDir = join(hostNodeModulesDir, depName)
    }

    if (existsSync(targetDir)) return
    mkdirSync(dirname(targetDir), { recursive: true })
    cpSync(depSrcDir, targetDir, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        const base = src.split(/[\\/]/).pop()
        return base !== '.bin' && base !== 'node_modules'
      }
    })

    const depPkgJson = join(depSrcDir, 'package.json')
    for (const childDep of Object.keys(depPkg.dependencies ?? {})) {
      const childDir = resolvePackageDir(depPkgJson, childDep)
      installDep(childDep, childDir, join(targetDir, 'node_modules'))
    }
  }

  for (const wsPkg of workspacePackages) {
    const wsPkgJson = join(rootDir, wsPkg, 'package.json')
    const pkg = readJson(wsPkgJson)
    for (const depName of Object.keys(pkg.dependencies ?? {})) {
      if (depName.startsWith('@harbor/')) continue
      const depDir = resolvePackageDir(wsPkgJson, depName)
      installDep(depName, depDir, join(stagingDir, wsPkg, 'node_modules'))
    }
  }
}

function writeWorkspaceShim(stagingDir, wsPkg) {
  const pkg = readJson(join(stagingDir, wsPkg, 'package.json'))
  const shimDir = join(stagingDir, 'node_modules', ...pkg.name.split('/'))
  mkdirSync(join(shimDir, 'dist'), { recursive: true })
  writeFileSync(
    join(shimDir, 'package.json'),
    JSON.stringify(
      {
        name: pkg.name,
        version: pkg.version,
        private: true,
        type: 'module',
        exports: {
          '.': {
            default: './dist/index.js'
          }
        }
      },
      null,
      2
    ) + '\n',
    'utf8'
  )
  writeFileSync(
    join(shimDir, 'dist', 'index.js'),
    `export * from '../../../../${wsPkg}/dist/index.js'\n`,
    'utf8'
  )
}

function writeBinShim(binDir, name, relEntry) {
  mkdirSync(binDir, { recursive: true })
  const shimPath = join(binDir, name)
  const content = [
    '#!/bin/sh',
    'set -eu',
    'SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    `exec node "$SELF_DIR/../${relEntry}" "$@"`
  ].join('\n') + '\n'
  writeFileSync(shimPath, content, { encoding: 'utf8', mode: 0o755 })
  chmodSync(shimPath, 0o755)
}

function writeSha256Sums(outDir) {
  const files = []
  for (const entry of readdirSync(outDir).sort()) {
    if (
      entry === 'SHA256SUMS' ||
      (!entry.endsWith('.tar.gz') &&
        !entry.endsWith('.manifest.json') &&
        !entry.endsWith('.manifest.json.sig'))
    ) {
      continue
    }
    const bytes = readFileSync(join(outDir, entry))
    const digest = createHash('sha256').update(bytes).digest('hex')
    const line = `${digest}  ${entry}`
    if (entry === 'harbor-bootstrap.tar.gz') {
      // A gateway or host build must not bless a changed bootstrap archive.
      const prior = readFileSync(join(outDir, 'SHA256SUMS'), 'utf8')
        .split('\n').filter(row => row.endsWith('  ' + entry))
      if (prior.length !== 1 || prior[0] !== line) throw Error('Bootstrap checksum mismatch')
    }
    files.push(line)
  }
  writeFileSync(join(outDir, 'SHA256SUMS'), files.join('\n') + '\n', 'utf8')
}

async function smokeTestHub(extractedDir, expectedBuildId, gateway) {
  const child = spawn(
    process.execPath,
    ['hub/dist/cli.js', 'start', '--host', '127.0.0.1', '--port', '0', '--public'],
    { cwd: extractedDir, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let output = ''
  let errOutput = ''
  try {
    const httpUrl = await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`hub smoke timeout. stdout=${output} stderr=${errOutput}`)), 10_000)
      child.stdout.on('data', chunk => {
        output += chunk.toString('utf8')
        const m = gateway ? /listening on ws:\/\/(127\.0\.0\.1:\d+)/.exec(output) : /\(web:\s*(http:\/\/127\.0\.0\.1:\d+)\)/.exec(output)
        if (m) {
          clearTimeout(timer)
          resolvePromise(gateway ? 'http://' + m[1] : m[1])
        }
      })
      child.stderr.on('data', chunk => {
        errOutput += chunk.toString('utf8')
      })
      child.once('exit', code => {
        clearTimeout(timer)
        reject(new Error(`hub exited early (${code}). stdout=${output} stderr=${errOutput}`))
      })
    })

    const healthRes = await fetch(`${httpUrl}/healthz`)
    if (!healthRes.ok) throw new Error(`/healthz returned HTTP ${healthRes.status}`)
    const health = await healthRes.json()
    if (!health.ok || health.buildId !== expectedBuildId || !health.compatTag) {
      throw new Error(`Unexpected /healthz payload: ${JSON.stringify(health)} (expected buildId=${expectedBuildId})`)
    }

    const indexRes = await fetch(`${httpUrl}/`)
    if (gateway) {
      if (indexRes.status !== 404 || existsSync(join(extractedDir, 'frontend'))) throw Error('Gateway contains web assets')
      return
    }
    if (!indexRes.ok) throw new Error(`/ returned HTTP ${indexRes.status}`)
    const html = await indexRes.text()
    if (!html.includes(`content="${expectedBuildId}"`)) {
      throw new Error(`Index HTML missing expected harbor-build-id meta "${expectedBuildId}"`)
    }
    if (!html.includes('integrity="sha384-')) {
      throw new Error('Index HTML missing SHA-384 SRI integrity attributes')
    }
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolvePromise => child.once('exit', () => resolvePromise()))
  }
}

function smokeTestFull(extractedDir, expectedVersion) {
  const tmpHome = mkdtempSync(join(dirname(extractedDir), 'harbor-smoke-home-'))
  const env = { ...process.env, HARBOR_HOME: tmpHome, HARBOR_WS_PORT: '0' }
  try {
    const adapterDirs = readdirSync(join(extractedDir, 'agent-adapters', 'dist'))
    if (adapterDirs.some(name => name.endsWith('-adapter'))) {
      throw new Error('Unexpected packaged adapter: ' + adapterDirs.join(', '))
    }
    const verOut = execFileSync(process.execPath, ['cli/dist/index.js', '--version'], {
      cwd: extractedDir,
      env,
      encoding: 'utf8'
    }).trim()
    if (verOut !== `harbor ${expectedVersion}`) {
      throw new Error(`Unexpected CLI --version output: "${verOut}", expected "harbor ${expectedVersion}"`)
    }

    const hubHelp = execFileSync(process.execPath, ['hub/dist/cli.js', '--help'], {
      cwd: extractedDir,
      env,
      encoding: 'utf8'
    })
    if (!hubHelp.includes('Usage: harbor-hub')) {
      throw new Error('Bundled harbor-hub --help failed inside full package')
    }

    execFileSync(process.execPath, ['cli/dist/index.js', 'daemon', 'start', '--port', '0'], {
      cwd: extractedDir,
      env,
      stdio: 'pipe',
      timeout: 15_000
    })
    const statusRaw = execFileSync(process.execPath, ['cli/dist/index.js', 'daemon', 'status', '--json'], {
      cwd: extractedDir,
      env,
      encoding: 'utf8',
      timeout: 10_000
    })
    const status = JSON.parse(statusRaw)
    if (!status.ok) {
      throw new Error(`daemon status failed inside full package: ${statusRaw}`)
    }
  } finally {
    try {
      execFileSync(process.execPath, ['cli/dist/index.js', 'daemon', 'stop', '--all'], {
        cwd: extractedDir,
        env,
        stdio: 'ignore',
        timeout: 10_000
      })
    } catch {
      // ignore if daemon did not start
    }
    rmSync(tmpHome, { recursive: true, force: true })
  }
}

async function packTarget({
  rootDir,
  targetKey,
  version,
  buildId,
  compatTag,
  protocolVersion,
  outDir,
  privateKeyPath,
  keyId,
  smoke, gateway
}) {
  const spec = gateway ? {
    ...RELEASE_TARGETS.hub, name: 'harbor-gateway', includeFrontend: false,
    artifactDirs: ['contracts/dist', 'hub/dist']
  } : RELEASE_TARGETS[targetKey]
  if (!spec) throw new Error(`Unknown release target "${targetKey}"`)

  const archiveStem = `${spec.name}-v${version}`
  const tempRoot = mkdtempSync(join(mkdtempSync(join(resolve('/tmp'), 'harbor-pack-')), 'build-'))
  const stageDir = join(tempRoot, archiveStem)
  const parentTemp = dirname(tempRoot)

  try {
    mkdirSync(stageDir, { recursive: true })

    // 1. Copy required built packages (package.json + dist/)
    for (const wsPkg of spec.packages) {
      const distSrc = join(rootDir, wsPkg, 'dist')
      if (!existsSync(distSrc)) {
        throw new Error(`Missing built output "${wsPkg}/dist". Run pnpm build:${targetKey} first.`)
      }
      mkdirSync(join(stageDir, wsPkg), { recursive: true })
      cpSync(join(rootDir, wsPkg, 'package.json'), join(stageDir, wsPkg, 'package.json'))
      // Official adapters ship as independent plugins, including in development.
      cpSync(distSrc, join(stageDir, wsPkg, 'dist'), {
        recursive: true,
        filter: (src) => wsPkg !== 'agent-adapters' ||
          !/^(acp|antigravity|claude|codex|generic-pty)-adapter$/.test(relative(distSrc, src))
      })
    }

    if (spec.includeFrontend) {
      const frontendDistSrc = join(rootDir, 'frontend/dist')
      if (!existsSync(join(frontendDistSrc, 'index.html'))) {
        throw new Error(`Missing built output "frontend/dist/index.html". Run pnpm build:${targetKey} first.`)
      }
      mkdirSync(join(stageDir, 'frontend'), { recursive: true })
      const web = join(stageDir, 'frontend/dist')
      cpSync(frontendDistSrc, web, { recursive: true })
      const manifest = join(web, 'workbench/manifest.json')
      if (targetKey === 'full') {
        if (!existsSync(manifest)) throw Error('Missing isolated workbench. Run pnpm build:full first.')
        const metadata = readJson(manifest)
        // Bind the executable itself to the release, including prerelease builds.
        const script = join(web, 'workbench/app.js')
        const source = readFileSync(script)
        const entry = metadata.files[0]
        if (entry.name !== 'app.js' || entry.digest !== sha256Hex(source) || entry.size !== source.length)
          throw Error('Workbench build mismatch')
        const stamped = Buffer.concat([
          Buffer.from(`document.documentElement.dataset.harborRelease = ${JSON.stringify(version)};\n`),
          source
        ])
        if (stamped.length > 8 * 1024 * 1024) throw Error('Workbench size')
        writeFileSync(script, stamped)
        entry.size = stamped.length
        entry.digest = sha256Hex(stamped)
        writeFileSync(manifest, JSON.stringify({ ...metadata, version }))
      }
    }

    // 2. Populate zero-symlink third-party production node_modules + @harbor/* shims
    collectRuntimeDeps(rootDir, stageDir, spec.packages)
    for (const wsPkg of spec.packages) {
      writeWorkspaceShim(stageDir, wsPkg)
    }

    // 3. Root metadata, bin shims, license docs
    const createdAt = new Date().toISOString()
    writeFileSync(
      join(stageDir, 'package.json'),
      JSON.stringify(
        {
          name: spec.name,
          version,
          private: true,
          type: 'module',
          license: 'Apache-2.0',
          engines: { node: '>=22.5.0' },
          bin: spec.bins
        },
        null,
        2
      ) + '\n',
      'utf8'
    )
    writeFileSync(
      join(stageDir, 'release-meta.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          package: spec.name,
          target: targetKey,
          version,
          buildId,
          compatTag,
          protocolVersion,
          createdAt
        },
        null,
        2
      ) + '\n',
      'utf8'
    )
    for (const [binName, binRel] of Object.entries(spec.bins)) {
      const entryRel = binName === 'harbor' ? 'cli/dist/index.js' : 'hub/dist/cli.js'
      void binRel
      writeBinShim(join(stageDir, 'bin'), binName, entryRel)
    }
    for (const docFile of ['LICENSE', 'NOTICE', 'README.md']) {
      const src = join(rootDir, docFile)
      if (existsSync(src)) cpSync(src, join(stageDir, docFile))
    }

    // 4. Optional Ed25519 release manifest & detached signature
    let publicKeyPem = null
    if (privateKeyPath) {
      mkdirSync(outDir, { recursive: true })
      const manifestOut = join(outDir, `${archiveStem}.manifest.json`)
      const sigOut = join(outDir, `${archiveStem}.manifest.json.sig`)
      const result = generateReleaseManifest({
        rootDir: stageDir,
        artifactDirs: spec.artifactDirs,
        version,
        privateKeyPath,
        publisherKeyId: keyId,
        createdAt,
        gitCommit: process.env.GITHUB_SHA ?? shortGitSha(rootDir),
        builder: process.env.GITHUB_ACTIONS ? 'github-actions' : 'local',
        buildMetadata: {
          package: spec.name,
          target: targetKey,
          buildId,
          compatTag,
          protocolVersion
        },
        outPath: manifestOut,
        sigOutPath: sigOut
      })
      publicKeyPem = result.publisherPublicKeyPem
      cpSync(manifestOut, join(stageDir, 'release-manifest.json'))
      cpSync(sigOut, join(stageDir, 'release-manifest.json.sig'))
    }

    // 5. Build deterministic-clean tarball (strip macOS AppleDouble metadata)
    mkdirSync(outDir, { recursive: true })
    const tarPath = join(outDir, `${archiveStem}.tar.gz`)
    execFileSync('tar', ['-czf', tarPath, '-C', tempRoot, archiveStem], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      stdio: 'pipe'
    })

    // 6. Optional isolated extraction + integrity & runtime smoke test
    if (smoke) {
      const smokeDir = mkdtempSync(join(parentTemp, 'smoke-'))
      execFileSync('tar', ['-xzf', tarPath, '-C', smokeDir], { stdio: 'pipe' })
      const extracted = join(smokeDir, archiveStem)
      if (publicKeyPem) {
        const verified = verifyReleaseIntegrity({
          rootDir: extracted,
          manifestPath: join(extracted, 'release-manifest.json'),
          signaturePath: join(extracted, 'release-manifest.json.sig'),
          publicKeyPem,
          expectedVersion: version
        })
        if (!verified.ok) {
          throw new Error(`Smoke integrity check failed for ${archiveStem}: ${verified.errors.join('; ')}`)
        }
      }
      if (targetKey === 'hub') {
        await smokeTestHub(extracted, buildId, gateway)
      } else {
        smokeTestFull(extracted, version)
      }
    }

    const tarBytes = readFileSync(tarPath)
    console.log(
      `[pack-release] Built ${tarPath} (${(tarBytes.length / 1024 / 1024).toFixed(2)} MiB, sha256=${sha256Hex(tarBytes).slice(0, 16)}..., signed=${Boolean(privateKeyPath)}, smoke=${Boolean(smoke)})`
    )
    return { target: targetKey, tarPath, archiveStem }
  } finally {
    rmSync(parentTemp, { recursive: true, force: true })
  }
}

async function runCli() {
  const { values } = parseArgs({
    options: {
      target: { type: 'string', default: 'all' },
      version: { type: 'string' },
      'build-id': { type: 'string' },
      'out-dir': { type: 'string', default: 'dist-release' },
      'private-key': { type: 'string' },
      'key-id': { type: 'string' },
      gateway: { type: 'boolean' },
      smoke: { type: 'boolean', default: false },
      root: { type: 'string' }
    }
  })

  const rootDir = resolve(values.root ?? process.cwd())
  const rootPkg = readJson(join(rootDir, 'package.json'))
  const version = (values.version ?? rootPkg.version ?? '').trim().replace(/^v/, '')
  if (!isValidSemver(version)) {
    throw new Error(`Invalid release version "${version}"`)
  }

  const sha = shortGitSha(rootDir)
  // BuildIdSchema allows [A-Za-z0-9._:@/-] (no "+"), so use "<version>@<shortSha>"
  const buildId = values['build-id']?.trim() || (sha ? `${version}@${sha}` : version)
  const outDir = resolve(rootDir, values['out-dir'])

  const contractsDist = join(rootDir, 'contracts/dist/index.js')
  if (!existsSync(contractsDist)) {
    throw new Error('Missing contracts/dist/index.js. Run pnpm build:hub or pnpm build:full first.')
  }
  const contracts = await import(pathToFileURL(contractsDist).href)
  const compatTag = contracts.COMPAT_PROTOCOL_TAG
  const protocolVersion = contracts.COMPAT_PROTOCOL_VERSION

  if (values.gateway && values.target !== 'hub') throw Error('--gateway requires --target hub')
  const targets =
    values.target === 'all'
      ? ['hub', 'full']
      : values.target === 'hub' || values.target === 'full'
        ? [values.target]
        : (() => {
            throw new Error(`Invalid --target "${values.target}". Expected hub, full, or all.`)
          })()

  for (const targetKey of targets) {
    await packTarget({
      rootDir,
      targetKey,
      version,
      buildId,
      compatTag,
      protocolVersion,
      outDir,
      privateKeyPath: values['private-key'] ? resolve(values['private-key']) : undefined,
      keyId: values['key-id'],
      gateway: values.gateway,
      smoke: values.smoke
    })
  }

  writeSha256Sums(outDir)
  console.log(`[pack-release] Wrote ${join(outDir, 'SHA256SUMS')}`)
}

runCli().catch((err) => {
  console.error(`[pack-release] ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
})
