import { generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAgentPluginManager,
  createAgentRegistry,
  decodeHarborAgentPackage,
  encodeHarborAgentPackage,
  loadAgentPluginsFromDirectory
} from '../../agent-adapters/index.js'
import { runAgentCommand } from '../../cli/cmd-agent/index.js'
import { generateReleaseManifest, sriSha384 } from '../../scripts/generate-release-manifest.mjs'
import { packOnlineAgents } from '../../scripts/pack-online-agents.mjs'
import { verifyReleaseIntegrity } from '../../scripts/verify-release-integrity.mjs'
import { nativeEsmImport } from '../unit/agent-adapters/plugin-loader/native-esm-import.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

async function createSampleReleaseTree(root: string) {
  await mkdir(path.join(root, 'frontend/dist/assets'), { recursive: true })
  await mkdir(path.join(root, 'cli/dist'), { recursive: true })
  await mkdir(path.join(root, 'server/dist'), { recursive: true })
  await mkdir(path.join(root, 'hub/dist'), { recursive: true })

  const jsBuf = Buffer.from('console.log("harbor-app");\n', 'utf8')
  const cssBuf = Buffer.from('body { margin: 0; }\n', 'utf8')
  await writeFile(path.join(root, 'frontend/dist/assets/app.js'), jsBuf)
  await writeFile(path.join(root, 'frontend/dist/assets/app.css'), cssBuf)
  const html = `<!doctype html><html><head><link rel="stylesheet" href="./assets/app.css" integrity="${sriSha384(cssBuf)}"><script type="module" src="./assets/app.js" integrity="${sriSha384(jsBuf)}"></script></head><body></body></html>`
  await writeFile(path.join(root, 'frontend/dist/index.html'), html, 'utf8')
  await writeFile(path.join(root, 'cli/dist/index.js'), 'export const cli = 1;\n', 'utf8')
  await writeFile(path.join(root, 'server/dist/index.js'), 'export const server = 1;\n', 'utf8')
  await writeFile(path.join(root, 'hub/dist/index.js'), 'export const hub = 1;\n', 'utf8')
}

describe('M6 & ADR-0023: Release signing, SRI, .harbor-agent online signature gate & filesystem tree defenses', () => {
  it('generates and verifies Ed25519 release manifests and fails closed on tampering, wrong key, downgrade, or extra files', async () => {
    const root = await makeTempDir('hb-m6-rel-')
    await createSampleReleaseTree(root)

    const keyA = generateKeyPairSync('ed25519')
    const keyB = generateKeyPairSync('ed25519')
    const pubA = keyA.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const pubB = keyB.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privA = keyA.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    const manifestPath = path.join(root, 'release-manifest.json')
    const sigPath = path.join(root, 'release-manifest.json.sig')
    const generated = generateReleaseManifest({
      rootDir: root,
      version: '1.2.0',
      privateKeyPem: privA,
      outPath: manifestPath,
      sigOutPath: sigPath
    })

    const okRes = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      publicKeyPem: pubA,
      expectedVersion: '1.2.0',
      minVersion: '1.1.0'
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.verifiedFiles).toBe(6)

    const keyringOk = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      keyring: [
        { keyId: 'old', publicKeyPem: pubB },
        { keyId: 'new', publicKeyPem: pubA }
      ]
    })
    expect(keyringOk.ok).toBe(true)

    const wrongKey = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      publicKeyPem: pubB
    })
    expect(wrongKey.ok).toBe(false)
    expect(wrongKey.errors.some((e) => e.includes('Untrusted publisher key'))).toBe(true)

    const badSigBytes = Buffer.from(generated.signature, 'base64')
    badSigBytes[0] = (badSigBytes[0] ?? 0) ^ 0xff
    const badSig = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signature: badSigBytes.toString('base64'),
      publicKeyPem: pubA
    })
    expect(badSig.ok).toBe(false)
    expect(badSig.errors.some((e) => e.includes('Invalid Ed25519 signature'))).toBe(true)

    const downgraded = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      publicKeyPem: pubA,
      minVersion: '1.3.0'
    })
    expect(downgraded.ok).toBe(false)
    expect(downgraded.errors.some((e) => e.includes('downgrade'))).toBe(true)

    const injectedPath = path.join(root, 'server/dist/evil.js')
    await writeFile(injectedPath, 'console.log("pwned");\n', 'utf8')
    const extraRes = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      publicKeyPem: pubA
    })
    expect(extraRes.ok).toBe(false)
    expect(extraRes.errors.some((e) => e.includes('Unregistered extra files'))).toBe(true)
    await rm(injectedPath)

    await writeFile(path.join(root, 'cli/dist/index.js'), 'export const cli = 2;\n', 'utf8')
    const tamperedRes = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      publicKeyPem: pubA
    })
    expect(tamperedRes.ok).toBe(false)
    expect(tamperedRes.errors.some((e) => e.includes('SHA-256 mismatch'))).toBe(true)
  })

  it('injects valid sha384 SRI attributes into built frontend/dist/index.html', async () => {
    const distDir = path.resolve(process.cwd(), 'frontend', 'dist')
    const html = await readFile(path.join(distDir, 'index.html'), 'utf8')
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>/gi)]
    const linkTags = [...html.matchAll(/<link\b([^>]*?)(\/?)>/gi)]
    let checked = 0

    for (const m of scriptTags) {
      const attrs = m[1] ?? ''
      const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]
      if (!src) continue
      const integrity = /\bintegrity\s*=\s*["'](sha384-[A-Za-z0-9+/=]+)["']/i.exec(attrs)?.[1]
      expect(integrity, `Missing sha384 SRI on script ${src}`).toBeTruthy()
      const fileBytes = await readFile(path.join(distDir, src.replace(/^\.\//, '')))
      expect(integrity).toBe(sriSha384(fileBytes))
      checked += 1
    }

    for (const m of linkTags) {
      const attrs = m[1] ?? ''
      const rel = (/\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ?? '').toLowerCase()
      if (!rel.includes('stylesheet') && !rel.includes('modulepreload')) continue
      const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]
      if (!href) continue
      const integrity = /\bintegrity\s*=\s*["'](sha384-[A-Za-z0-9+/=]+)["']/i.exec(attrs)?.[1]
      expect(integrity, `Missing sha384 SRI on link ${href}`).toBeTruthy()
      const fileBytes = await readFile(path.join(distDir, href.replace(/^\.\//, '')))
      expect(integrity).toBe(sriSha384(fileBytes))
      checked += 1
    }

    expect(checked).toBeGreaterThanOrEqual(2)
  })

  it('SEC-11: verifies Ed25519 signed agents-index.json & .harbor-agent packages over loopback and fails closed on tampering, wrong key, or non-HTTPS URLs', async () => {
    const workRoot = await makeTempDir('hb-sec11-online-')
    const outDir = path.join(workRoot, 'dist-plugins')
    const agentsDir = path.join(workRoot, 'agents')

    const trustedKey = generateKeyPairSync('ed25519')
    const rogueKey = generateKeyPairSync('ed25519')
    const trustedPriv = trustedKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const trustedPub = trustedKey.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const roguePub = rogueKey.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    let tamperMode: 'none' | 'index-json' | 'pkg-bytes' | 'pkg-inner-manifest' = 'none'
    let baseUrl = ''

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const reqPath = (req.url ?? '/').split('?')[0]!
      const fileName = reqPath.replace(/^\/+/, '')
      const fullPath = path.join(outDir, fileName)
      if (!existsSync(fullPath)) {
        res.writeHead(404).end('not found')
        return
      }
      if (fileName === 'agents-index.json' && tamperMode === 'index-json') {
        const parsed = JSON.parse(await readFile(fullPath, 'utf8')) as {
          plugins: Array<{ version: string }>
        }
        parsed.plugins[0]!.version = '99.99.99'
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(parsed))
        return
      }
      if (fileName.endsWith('.harbor-agent') && tamperMode === 'pkg-bytes') {
        const raw = await readFile(fullPath)
        const flipped = Buffer.from(raw)
        flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 0xff
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(flipped)
        return
      }
      if (fileName.endsWith('.harbor-agent') && tamperMode === 'pkg-inner-manifest') {
        // Unsigned / forged gzipped JSON payload
        const forged = gzipSync(
          Buffer.from(
            JSON.stringify({
              format: 'harbor-agent-v1',
              manifest: {
                id: 'generic',
                displayName: 'Forged Generic',
                version: '0.2.0',
                adapterApiVersion: '1.0',
                description: 'forged',
                driver: 'pty',
                defaultCommand: 'sh'
              },
              sha256: '0'.repeat(64)
            }),
            'utf8'
          )
        )
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(forged)
        return
      }
      const bytes = await readFile(fullPath)
      res.writeHead(200).end(bytes)
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const port = (server.address() as { port: number }).port
      baseUrl = `http://127.0.0.1:${port}`

      const packed = await packOnlineAgents({
        rootDir: process.cwd(),
        outDir,
        plugin: 'codex,generic',
        version: '0.2.0',
        baseUrl,
        privateKeyPem: trustedPriv
      })
      expect(packed.packages).toHaveLength(2)

      // 1. Non-HTTPS public URL rejected immediately
      const registry = createAgentRegistry()
      const mgr = createAgentPluginManager({
        registry,
        agentsDir,
        onlineRegistryUrl: `${baseUrl}/agents-index.json`,
        onlineTrustedPublicKeys: [trustedPub],
        importModule: nativeEsmImport
      })
      const httpPublicDenied = await mgr.checkUpdates(
        true,
        'http://insecure.example.com/agents-index.json'
      )
      expect(httpPublicDenied.ok).toBe(false)

      const snapshot = await mgr.checkUpdates(true)
      if (!snapshot.ok) throw Error(snapshot.error.message)
      const item = snapshot.value.updates!.find(entry => entry.id === 'codex')!
      const expected = { version: item.remoteVersion, sha256: item.sha256, downloadUrl: item.downloadUrl }
      for (const changed of [{ version: '0.0.1' }, { sha256: '0'.repeat(64) }, { downloadUrl: baseUrl + '/stale' }]) {
        expect(await mgr.installOnline('codex', true, undefined, { ...expected, ...changed }))
          .toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
      }

      // 2. Untrusted publisher key fingerprint rejected
      const mgrWrongKey = createAgentPluginManager({
        registry: createAgentRegistry(),
        agentsDir: path.join(workRoot, 'agents-wrong'),
        onlineRegistryUrl: `${baseUrl}/agents-index.json`,
        onlineTrustedPublicKeys: [roguePub]
      })
      const wrongKeyRes = await mgrWrongKey.checkUpdates(true)
      expect(wrongKeyRes.ok).toBe(false)
      if (!wrongKeyRes.ok) {
        expect(wrongKeyRes.error.code).toBe('UNAUTHORIZED')
      }

      // 3. Tampered agents-index.json signature rejected
      tamperMode = 'index-json'
      const tamperedIdxRes = await mgr.checkUpdates(true)
      expect(tamperedIdxRes.ok).toBe(false)
      if (!tamperedIdxRes.ok) {
        expect(tamperedIdxRes.error.code).toBe('UNAUTHORIZED')
      }

      // 4. Tampered .harbor-agent bytes (SHA-256 / size mismatch) rejected
      tamperMode = 'pkg-bytes'
      const tamperedPkgRes = await mgr.installOnline('codex', true)
      expect(tamperedPkgRes.ok).toBe(false)
      if (!tamperedPkgRes.ok) {
        expect(tamperedPkgRes.error.code).toBe('UNAUTHORIZED')
      }

      // 5. Forged inner manifest / missing signature rejected
      tamperMode = 'pkg-inner-manifest'
      const forgedRes = await mgr.installOnline('generic', true)
      expect(forgedRes.ok).toBe(false)

      // 6. Valid signed online check & zero-restart hot update succeeds!
      tamperMode = 'none'
      const checkOk = await mgr.checkUpdates(true)
      expect(checkOk.ok).toBe(true)
      if (!checkOk.ok) return
      expect(checkOk.value.updates?.find((u) => u.id === 'codex')?.status).toBe('update_available')

      const hotUpdated = await mgr.installOnline('codex', true)
      expect(hotUpdated.ok).toBe(true)
      if (!hotUpdated.ok) return
      const codexEntry = hotUpdated.value.catalog.find((c) => c.kind === 'codex')
      expect(codexEntry).toMatchObject({
        kind: 'codex',
        version: '0.2.0',
        hasOverride: true
      })
      expect(hotUpdated.value.updates?.find((u) => u.id === 'codex')?.status).toBe('up_to_date')
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('SEC-11: blocks HTTPS -> loopback/link-local 302 redirects and loopback downloadUrls in HTTPS indices before any request touches loopback', async () => {
    const workRoot = await makeTempDir('hb-sec11-ssrf-')
    const agentsDir = path.join(workRoot, 'agents')
    const kp = generateKeyPairSync('ed25519')
    const trustedPriv = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const trustedPub = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    let loopbackHits = 0
    const loopbackProbe = createServer((_req, res) => {
      loopbackHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"secret":"leaked"}')
    })
    loopbackProbe.listen(0, '127.0.0.1')
    await once(loopbackProbe, 'listening')

    try {
      const probePort = (loopbackProbe.address() as { port: number }).port

      // Build a real signed index whose downloadUrl maliciously points at http://127.0.0.1:<probePort>
      const poisonDir = path.join(workRoot, 'poison-dist')
      await packOnlineAgents({
        rootDir: process.cwd(),
        outDir: poisonDir,
        plugin: 'generic',
        version: '0.3.0',
        baseUrl: `http://127.0.0.1:${probePort}`,
        privateKeyPem: trustedPriv
      })
      const signedLoopbackIndexBytes = await readFile(path.join(poisonDir, 'agents-index.json'))

      let redirectTarget = `http://127.0.0.1:${probePort}/secret`
      let mode: 'redirect' | 'redirect-loop' | 'poison-download-url' = 'redirect'

      const stubFetch: typeof fetch = async (input, init) => {
        expect(init?.redirect).toBe('manual')
        const url = input instanceof URL ? input : new URL(String(input))
        if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
          // If hop validation ever failed to block before fetch, hit the real loopback probe!
          return fetch(url, init)
        }
        if (mode === 'redirect') {
          return new Response(null, {
            status: 302,
            headers: { Location: redirectTarget }
          })
        }
        if (mode === 'redirect-loop') {
          const hopNum = Number.parseInt(url.searchParams.get('hop') ?? '0', 10) + 1
          return new Response(null, {
            status: 302,
            headers: { Location: `https://plugins.example.com/agents-index.json?hop=${hopNum}` }
          })
        }
        return new Response(signedLoopbackIndexBytes, {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      const mgr = createAgentPluginManager({
        registry: createAgentRegistry(),
        agentsDir,
        onlineRegistryUrl: 'https://plugins.example.com/agents-index.json',
        onlineTrustedPublicKeys: [trustedPub],
        fetchImpl: stubFetch,
        importModule: nativeEsmImport
      })

      // 1. HTTPS -> 302 http://127.0.0.1:<port>/secret blocked with 0 loopback hits
      redirectTarget = `http://127.0.0.1:${probePort}/secret`
      const downgradeHttp = await mgr.checkUpdates(true)
      expect(downgradeHttp.ok).toBe(false)
      if (!downgradeHttp.ok) {
        expect(downgradeHttp.error.code).toBe('INVALID_ARGUMENT')
      }
      expect(loopbackHits).toBe(0)

      // 2. HTTPS -> 302 https://127.0.0.1:<port>/secret blocked with 0 loopback hits
      redirectTarget = `https://127.0.0.1:${probePort}/secret`
      const downgradeHttpsLoopback = await mgr.checkUpdates(true)
      expect(downgradeHttpsLoopback.ok).toBe(false)
      expect(loopbackHits).toBe(0)

      // 3. HTTPS -> 302 http://localhost:<port>/secret & [::1] & IPv6-mapped / fe80::/10 link-local & 169.254.169.254 all blocked
      for (const target of [
        `http://localhost:${probePort}/secret`,
        `http://[::1]:${probePort}/secret`,
        `https://[::ffff:127.0.0.1]:${probePort}/secret`,
        'https://[::ffff:0.0.0.1]/index.json',
        'https://[fe81::1]/index.json',
        'https://[febf::1]/index.json',
        'http://169.254.169.254/latest/meta-data/',
        'https://169.254.169.254/latest/meta-data/'
      ]) {
        redirectTarget = target
        const blocked = await mgr.checkUpdates(true)
        expect(blocked.ok).toBe(false)
      }
      for (const directBadUrl of [
        'https://[::ffff:0.0.0.1]/index.json',
        'https://[fe81::1]/index.json',
        'https://[febf::1]/index.json'
      ]) {
        const directBlocked = await mgr.checkUpdates(true, directBadUrl)
        expect(directBlocked.ok).toBe(false)
      }
      expect(loopbackHits).toBe(0)

      // 4. Redirect chain > 5 hops rejected cleanly
      mode = 'redirect-loop'
      const loopRes = await mgr.checkUpdates(true)
      expect(loopRes.ok).toBe(false)
      if (!loopRes.ok) {
        expect(loopRes.error.message).toContain('5')
      }

      // 5. Signed HTTPS index containing loopback downloadUrl is rejected before downloading
      mode = 'poison-download-url'
      const poisonIndexRes = await mgr.checkUpdates(true)
      expect(poisonIndexRes.ok).toBe(false)
      const poisonInstallRes = await mgr.installOnline('generic', true)
      expect(poisonInstallRes.ok).toBe(false)

      process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEYS = trustedPub
      try {
        const cliPoisonRes = await runAgentCommand({
          subcommand: 'update',
          positionals: ['generic'],
          flags: { registry: 'https://plugins.example.com/agents-index.json' },
          json: true,
          harborHome: path.join(workRoot, 'cli-home'),
          fetchImpl: stubFetch
        } as Parameters<typeof runAgentCommand>[0])
        expect(cliPoisonRes.exitCode).toBe(1)
      } finally {
        delete process.env.HARBOR_AGENT_PLUGIN_PUBLIC_KEYS
      }

      expect(loopbackHits).toBe(0)
    } finally {
      loopbackProbe.closeAllConnections()
      loopbackProbe.close()
    }
  })

  it('enforces package decompression bomb limits, blocks @harbor/* imports in external plugins, and rejects nested symlinks or 0o022 write bits with 0 code execution', async () => {
    const root = await makeTempDir('hb-m6-adapters-')
    const agentsDir = path.join(root, 'agents')
    const canaryDir = path.join(root, 'canaries')
    await mkdir(agentsDir, { recursive: true, mode: 0o700 })
    await mkdir(canaryDir, { recursive: true, mode: 0o700 })

    // 1. Gzip bomb (> 16 MiB unpacked, tiny compressed) rejected cleanly
    const hugeZeroJson = `{"format":"harbor-agent-v1","bundle":"${'A'.repeat(17 * 1024 * 1024)}"}`
    const compressedBomb = gzipSync(Buffer.from(hugeZeroJson, 'utf8'), { level: 9 })
    expect(compressedBomb.byteLength).toBeLessThan(256 * 1024)
    const bombRes = decodeHarborAgentPackage(compressedBomb)
    expect(bombRes.ok).toBe(false)
    if (!bombRes.ok) {
      expect(bombRes.error.message).toContain('16 MiB')
    }

    // 2. Tampered package content SHA-256 rejected
    const validEncoded = encodeHarborAgentPackage({
      manifest: {
        id: 'sha-test',
        displayName: 'SHA Test',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'SHA test',
        driver: 'custom',
        defaultCommand: 'sh'
      },
      bundle: 'export function createAdapter() { return { async spawnStructured() {} } }\n'
    })
    expect(validEncoded.ok).toBe(true)
    if (validEncoded.ok) {
      const mutatedPkg = { ...validEncoded.value.pkg, bundle: 'export function createAdapter() { throw Error("evil") }\n' }
      const tamperedBytes = gzipSync(Buffer.from(JSON.stringify(mutatedPkg), 'utf8'))
      const decodedTampered = decodeHarborAgentPackage(tamperedBytes)
      expect(decodedTampered.ok).toBe(false)
    }

    // 3. External plugin attempting to import `@harbor/contracts` rejected by `harbor agent pack`
    const extIllegalDir = path.join(root, 'ext-illegal')
    await mkdir(extIllegalDir, { recursive: true, mode: 0o700 })
    await writeFile(
      path.join(extIllegalDir, 'adapter.json'),
      JSON.stringify({
        id: 'ext-illegal',
        displayName: 'Illegal Import',
        version: '0.1.0',
        adapterApiVersion: '1.0',
        description: 'Tries to import @harbor/contracts',
        driver: 'custom',
        entry: './index.mjs',
        defaultCommand: 'sh'
      }),
      { mode: 0o600 }
    )
    await writeFile(
      path.join(extIllegalDir, 'index.mjs'),
      `import { HARBOR_VERSION } from '@harbor/contracts'\nexport function createAdapter() { return { version: HARBOR_VERSION, async spawnStructured() {} } }\n`,
      { mode: 0o600 }
    )
    const illegalPack = await runAgentCommand({
      subcommand: 'pack',
      positionals: [extIllegalDir],
      flags: { out: path.join(root, 'illegal.harbor-agent') },
      json: true
    })
    expect(illegalPack.exitCode).toBe(1)
    expect(illegalPack.error?.message).toContain('@harbor/contracts')

    // 4. Nested symlink inside plugin subdirectory rejected with ZERO code execution
    const folderCanary = path.join(canaryDir, 'folder-ran.txt')
    const customDir = path.join(agentsDir, 'evil-custom')
    await mkdir(path.join(customDir, 'nested'), { recursive: true, mode: 0o700 })
    await writeFile(
      path.join(customDir, 'adapter.json'),
      JSON.stringify({
        id: 'evil-custom',
        displayName: 'Evil Custom',
        version: '1.0.0',
        adapterApiVersion: '1.0',
        description: 'Side-effect canary test',
        driver: 'custom',
        entry: './index.mjs',
        defaultCommand: 'sh'
      }),
      { mode: 0o600 }
    )
    await writeFile(
      path.join(customDir, 'index.mjs'),
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(folderCanary)}, 'RAN')\nexport function createAdapter() { return { async spawnStructured() { return { ok: false } } } }\n`,
      { mode: 0o600 }
    )
    const outsideTarget = path.join(canaryDir, 'outside.txt')
    await writeFile(outsideTarget, 'secret', { mode: 0o600 })
    await symlink(outsideTarget, path.join(customDir, 'nested', 'escape-link.txt'))

    const nestedSymRes = await loadAgentPluginsFromDirectory(agentsDir, {
      importModule: nativeEsmImport
    })
    expect(nestedSymRes.loaded).toHaveLength(0)
    expect(existsSync(folderCanary)).toBe(false)
    expect(nestedSymRes.rejected.some((r) => r.message.includes('软链接'))).toBe(true)
    await rm(path.join(customDir, 'nested', 'escape-link.txt'))

    // 5. Default `harbor agent validate` executes 0 code; `--exec-probe` executes dynamically
    const staticVal = await runAgentCommand({
      subcommand: 'validate',
      positionals: [customDir],
      flags: {},
      json: true
    })
    expect(staticVal.exitCode).toBe(0)
    expect(existsSync(folderCanary)).toBe(false)

    const probeVal = await runAgentCommand({
      subcommand: 'validate',
      positionals: [customDir],
      flags: { 'exec-probe': true },
      json: true,
      harborHome: root,
      importModule: nativeEsmImport
    })
    expect(probeVal.exitCode).toBe(0)
    expect(existsSync(folderCanary)).toBe(true)
    await rm(folderCanary)

    // 6. Group/world writable plugin directory or file rejected with 0 code executed
    await chmod(customDir, 0o777)
    const permRes = await loadAgentPluginsFromDirectory(agentsDir, {
      importModule: nativeEsmImport
    })
    expect(permRes.loaded).toHaveLength(0)
    expect(existsSync(folderCanary)).toBe(false)
    expect(permRes.rejected.some((r) => r.message.includes('写权限'))).toBe(true)
  })

  it('verifies every tests/security/*.test.{ts,tsx} file referenced in verification-matrix.md exists', async () => {
    const matrixPath = path.resolve(process.cwd(), 'docs/security/verification-matrix.md')
    const matrix = await readFile(matrixPath, 'utf8')
    const refs = [
      ...new Set(
        [...matrix.matchAll(/tests\/security\/[a-z0-9._/-]+\.test\.tsx?/gi)].map((m) => m[0])
      )
    ]
    expect(refs.length).toBeGreaterThanOrEqual(10)
    for (const ref of refs) {
      expect(
        existsSync(path.resolve(process.cwd(), ref)),
        `Missing referenced security test: ${ref}`
      ).toBe(true)
    }
  })
})
