import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeFileSha256,
  computeFolderPluginSha256,
  loadAgentPluginsFromDirectory,
  writeTrustedPluginsFileAtomic
} from '../../agent-adapters/plugin-loader/index.js'
import { runAgentCommand } from '../../cli/cmd-agent/index.js'
import { servePlugins } from '../../cli/cmd-daemon/internal/plugin-assets.js'
import type { HarborRpcClient } from '../../cli/rpc-client/index.js'
import type { SecurityAuditEventInput, SecurityAuditPort } from '../../contracts/index.js'
import { verifyPluginCssIntegrity } from '../../frontend/plugin-runtime/internal/releases.js'
import {
  generateReleaseManifest,
  sriSha384
} from '../../scripts/generate-release-manifest.mjs'
import { verifyReleaseIntegrity } from '../../scripts/verify-release-integrity.mjs'
import {
  createReleaseManager,
  type PluginSecurityAlert
} from '../../server/plugin-runtime/index.js'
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

function createMockSecurityAudit() {
  const events: SecurityAuditEventInput[] = []
  const port: SecurityAuditPort = {
    async record(event) {
      events.push(event)
      return {
        ok: true,
        eventId: `evt-${events.length}`,
        actionClass: event.actionClass,
        auditDegraded: false
      }
    },
    getStatus: () => ({
      securityPersistenceDegraded: false,
      failedWriteCount: 0,
      revokedDeviceIds: [],
      revokedPeerNodeIds: [],
      disabledSwitches: []
    }),
    markDeviceRevoked() {},
    isDeviceRevoked: () => false,
    clearDeviceRevoked() {},
    markPeerRevoked() {},
    isPeerRevoked: () => false,
    clearPeerRevoked() {},
    markSwitchDisabled() {},
    isSwitchDisabled: () => false,
    clearSwitchDisabled() {}
  }
  return { port, events }
}

function signPluginArchive(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  fields: Record<string, unknown>
): string {
  const payload = JSON.stringify({ sdk: 1, protocol: 3, id: 'task', version: '1.0.0', ...fields })
  const signature = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
  return JSON.stringify({ payload, signature })
}

function signRevocationList(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  entries: Array<{ id: string; version?: string; digest?: string; reason?: string }>
): string {
  const payload = JSON.stringify({
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    entries
  })
  const signature = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
  return JSON.stringify({ payload, signature })
}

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

describe('M6: Release signing, SRI, plugin security, adapter trust gate & matrix traceability', () => {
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

    // 1. Valid release passes (single key + multi-key keyring rotation)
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

    // 2. Wrong publisher key fails closed
    const wrongKey = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      publicKeyPem: pubB
    })
    expect(wrongKey.ok).toBe(false)
    expect(wrongKey.errors.some(e => e.includes('Untrusted publisher key'))).toBe(true)

    // 3. Wrong signature fails closed
    const badSigBytes = Buffer.from(generated.signature, 'base64')
    badSigBytes[0] = (badSigBytes[0] ?? 0) ^ 0xff
    const badSig = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signature: badSigBytes.toString('base64'),
      publicKeyPem: pubA
    })
    expect(badSig.ok).toBe(false)
    expect(badSig.errors.some(e => e.includes('Invalid Ed25519 signature'))).toBe(true)

    // 4. Anti-downgrade rejects manifest version < minVersion
    const downgraded = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      publicKeyPem: pubA,
      minVersion: '1.3.0'
    })
    expect(downgraded.ok).toBe(false)
    expect(downgraded.errors.some(e => e.includes('downgrade'))).toBe(true)

    // 5. Extra unregistered executable file fails closed
    const injectedPath = path.join(root, 'server/dist/evil.js')
    await writeFile(injectedPath, 'console.log("pwned");\n', 'utf8')
    const extraRes = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      publicKeyPem: pubA
    })
    expect(extraRes.ok).toBe(false)
    expect(extraRes.errors.some(e => e.includes('Unregistered extra files'))).toBe(true)
    await rm(injectedPath)

    // 6. Tampered byte in artifact fails closed
    await writeFile(path.join(root, 'cli/dist/index.js'), 'export const cli = 2;\n', 'utf8')
    const tamperedRes = verifyReleaseIntegrity({
      rootDir: root,
      manifestPath,
      signaturePath: sigPath,
      publicKeyPem: pubA
    })
    expect(tamperedRes.ok).toBe(false)
    expect(tamperedRes.errors.some(e => e.includes('SHA-256 mismatch'))).toBe(true)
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

  it('enforces business plugin anti-downgrade, replay rejection, signed revocation across all paths, key rotation, and legitimate rollback', async () => {
    const dir = await makeTempDir('hb-m6-plugins-')
    const key1 = generateKeyPairSync('ed25519')
    const key2 = generateKeyPairSync('ed25519')
    const pub1 = key1.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const pub2 = key2.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    // Multi-key rotation via publishers.d/
    const publishersDir = path.join(dir, 'publishers.d')
    await mkdir(publishersDir, { recursive: true, mode: 0o700 })
    await writeFile(path.join(publishersDir, '01-old.pem'), pub1, { mode: 0o600 })
    await writeFile(path.join(publishersDir, '02-new.pem'), pub2, { mode: 0o600 })

    const alerts: PluginSecurityAlert[] = []
    const audit = createMockSecurityAudit()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    // Simulated durable data, tasks & sessions surviving plugin upgrades & rollback
    const hostState = {
      tasks: ['task-keep-1'],
      sessions: ['sess-keep-1'],
      activeCode: 'builtin'
    }

    const startManager = () =>
      createReleaseManager(
        dir,
        async (_id, code) => ({
          activate() {
            hostState.activeCode = code ?? 'builtin'
          }
        }),
        { securityAudit: audit.port, onAlert: a => alerts.push(a) }
      )

    const frontendV1 = { js: 'var v = 1;', css: '.box { color: red; }' }
    const pkg100 = signPluginArchive(key1.privateKey, { version: '1.0.0', frontend: frontendV1, backend: 'code-1.0.0' })
    const pkg110 = signPluginArchive(key2.privateKey, { version: '1.1.0', frontend: frontendV1, backend: 'code-1.1.0' })
    const pkg100Alt = signPluginArchive(key1.privateKey, { version: '1.0.0', frontend: frontendV1, backend: 'code-1.0.0-alt' })

    const mgr = startManager()
    await mgr.request({ action: 'install', archive: pkg100 })
    await mgr.request({ action: 'install', archive: pkg110 }) // signed with rotated key2!
    expect(hostState.activeCode).toBe('code-1.1.0')

    // Reject silent downgrade/replay via install
    await expect(mgr.request({ action: 'install', archive: pkg100 })).rejects.toThrow(/superseded|downgrade/i)
    await expect(mgr.request({ action: 'install', archive: pkg100Alt })).rejects.toThrow(/downgrade/i)
    expect(alerts.some(a => a.event === 'replay_rejected' || a.event === 'downgrade_rejected')).toBe(true)

    // Legitimate rollback to non-revoked previous v1.0.0 succeeds AND preserves tasks/sessions
    await mgr.request({ action: 'rollback', id: 'task' })
    expect(hostState.activeCode).toBe('code-1.0.0')
    expect(hostState.tasks).toEqual(['task-keep-1'])
    expect(hostState.sessions).toEqual(['sess-keep-1'])

    // Roll forward to v1.1.0 again via explicit rollback swap
    await mgr.request({ action: 'rollback', id: 'task' })
    expect(hostState.activeCode).toBe('code-1.1.0')

    // Now publish a signed revocation list revoking v1.0.0
    const revPath = path.join(dir, 'revoked-versions.json')
    await writeFile(
      revPath,
      signRevocationList(key2.privateKey, [{ id: 'task', version: '1.0.0', reason: 'CVE-TEST-001' }]),
      { mode: 0o600 }
    )

    // Revoked version blocked on rollback
    await expect(mgr.request({ action: 'rollback', id: 'task' })).rejects.toThrow(/revoked/i)

    // Revoked version blocked on install
    await expect(mgr.request({ action: 'install', archive: pkg100 })).rejects.toThrow(/revoked/i)

    // Revoked version blocked on daemon restart/restore (both when previous AND when current is revoked)
    const revBothPath = path.join(dir, 'revoked-versions.json')
    await writeFile(
      revBothPath,
      signRevocationList(key2.privateKey, [
        { id: 'task', version: '1.0.0', reason: 'CVE-TEST-001' },
        { id: 'task', version: '1.1.0', reason: 'CVE-TEST-002' }
      ]),
      { mode: 0o600 }
    )
    const restarted = startManager()
    await restarted.restore()
    const afterRestore = (await restarted.request({ action: 'status' })) as Array<{ id: string; revision: string }>
    expect(afterRestore.find(item => item.id === 'task')?.revision).toBe('builtin')

    // High-priority audit events and explicit console.error alerts emitted
    expect(audit.events.some(e => e.action === 'version_revoked' && e.outcome === 'denied')).toBe(true)
    expect(errorSpy).toHaveBeenCalled()
  })

  it('rejects tampered plugin CSS integrity and unsafe publisher.pem symlink or write permissions', async () => {
    const validCss = '.btn { padding: 4px; }'
    const validIntegrity = 'sha256-' + createHash('sha256').update(validCss).digest('base64')
    await expect(verifyPluginCssIntegrity(validCss, validIntegrity)).resolves.toBe(validCss)
    await expect(verifyPluginCssIntegrity(validCss + ' body{display:none}', validIntegrity)).rejects.toThrow(
      /integrity mismatch/i
    )
    await expect(verifyPluginCssIntegrity(validCss, undefined)).rejects.toThrow(/missing/i)

    const dir = await makeTempDir('hb-m6-keyperm-')
    const realKeyDir = await makeTempDir('hb-m6-keyreal-')
    const kp = generateKeyPairSync('ed25519')
    const pem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const audit = createMockSecurityAudit()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    // 1. Group/world writable publisher.pem rejected
    const pubPath = path.join(dir, 'publisher.pem')
    await writeFile(pubPath, pem, { mode: 0o644 })
    await chmod(pubPath, 0o666)
    const mgrPerm = createReleaseManager(dir, async () => ({ activate() {} }), { securityAudit: audit.port })
    await expect(
      mgrPerm.request({ action: 'install', archive: signPluginArchive(kp.privateKey, { backend: 'x' }) })
    ).rejects.toThrow(/writable/i)

    // 2. Symlink publisher.pem rejected
    await rm(pubPath)
    const targetPem = path.join(realKeyDir, 'real.pem')
    await writeFile(targetPem, pem, { mode: 0o600 })
    await symlink(targetPem, pubPath)
    await expect(
      mgrPerm.request({ action: 'install', archive: signPluginArchive(kp.privateKey, { backend: 'x' }) })
    ).rejects.toThrow(/symlink/i)

    expect(audit.events.some(e => e.action === 'publisher_key_unsafe')).toBe(true)
    expect(errorSpy).toHaveBeenCalled()
  })

  it('requires authentication on GET /api/plugins/<id>/<uuid>.js and rejects unauthorized requests with 401', async () => {
    const fakeRpc = {
      call: async () => ({ ok: true, value: { js: 'export const ok = 1;', css: '' } })
    } as unknown as HarborRpcClient
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void servePlugins(req, res, 'local-secret', fakeRpc)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const port = (server.address() as { port: number }).port
      const scriptUrl = `http://127.0.0.1:${port}/api/plugins/task/11111111-1111-1111-1111-111111111111.js`

      // Missing auth -> 401
      expect((await fetch(scriptUrl)).status).toBe(401)
      // Wrong bearer -> 401
      expect((await fetch(scriptUrl, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401)
      // Wrong cookie -> 401
      expect((await fetch(scriptUrl, { headers: { Cookie: 'harbor_plugin_session=deadbeef' } })).status).toBe(401)
      // Valid Bearer -> 200
      expect((await fetch(scriptUrl, { headers: { Authorization: 'Bearer local-secret' } })).status).toBe(200)

      // Authenticated status call sets HttpOnly SameSite=Strict cookie bound to session
      const statusRes = await fetch(`http://127.0.0.1:${port}/api/plugins`, {
        headers: { Authorization: 'Bearer local-secret' }
      })
      expect(statusRes.status).toBe(200)
      const setCookie = statusRes.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('SameSite=Strict')
      expect(setCookie).toContain('Path=/api/plugins')
      const cookiePair = setCookie.split(';', 1)[0]!
      expect((await fetch(scriptUrl, { headers: { Cookie: cookiePair } })).status).toBe(200)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('blocks untrusted/tampered custom & single-file agent adapters with ZERO code execution and keeps validate static by default', async () => {
    const root = await makeTempDir('hb-m6-adapters-')
    const agentsDir = path.join(root, 'agents')
    const canaryDir = path.join(root, 'canaries')
    const trustedPath = path.join(root, 'trusted-plugins.json')
    await mkdir(agentsDir, { recursive: true })
    await mkdir(canaryDir, { recursive: true })

    // 1. Untrusted custom folder plugin with top-level side-effect canary
    const folderCanary = path.join(canaryDir, 'folder-ran.txt')
    const customDir = path.join(agentsDir, 'evil-custom')
    await mkdir(customDir, { recursive: true })
    const manifestJson = JSON.stringify({
      id: 'evil-custom',
      displayName: 'Evil Custom',
      version: '1.0.0',
      adapterApiVersion: '1.0',
      description: 'Side-effect canary test',
      driver: 'custom',
      entry: './index.mjs',
      defaultCommand: 'sh'
    })
    await writeFile(path.join(customDir, 'adapter.json'), manifestJson, { mode: 0o600 })
    const entrySrc = `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(folderCanary)}, 'RAN')\nexport function createAdapter() { return { async spawnStructured() { return { ok: false } } } }\n`
    await writeFile(path.join(customDir, 'index.mjs'), entrySrc, { mode: 0o600 })

    // 2. Untrusted single-file plugin with top-level side-effect canary
    const singleCanary = path.join(canaryDir, 'single-ran.txt')
    const singlePath = path.join(agentsDir, 'legacy-single.mjs')
    const singleSrc = `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(singleCanary)}, 'RAN')\nexport default { apiVersion: 1, manifest: { kind: 'legacy-single', displayName: 'Legacy', description: 'Legacy', defaultCommand: 'sh', supportsStructured: true, supportsPty: false }, createAdapter() { return { async spawnStructured() {} } } }\n`
    await writeFile(singlePath, singleSrc, { mode: 0o600 })

    const logs: string[] = []
    const untrustedRes = await loadAgentPluginsFromDirectory(agentsDir, {
      trustedPluginsPath: trustedPath,
      onLog: (_lvl, _id, msg) => logs.push(msg)
    })
    expect(untrustedRes.loaded).toHaveLength(0)
    expect(existsSync(folderCanary)).toBe(false)
    expect(existsSync(singleCanary)).toBe(false)
    expect(untrustedRes.rejected.some(r => r.message.includes('adapter.json'))).toBe(true)

    // 3. Default `harbor agent validate` executes 0 code; `--exec-probe` executes dynamically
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
      importModule: nativeEsmImport
    })
    expect(probeVal.exitCode).toBe(0)
    expect(existsSync(folderCanary)).toBe(true)
    await rm(folderCanary)

    // 4. Trust both plugins, then tamper their contents -> rejected with 0 code executed!
    const origFolderHash = computeFolderPluginSha256(manifestJson, Buffer.from(entrySrc, 'utf8'))
    const origSingleHash = await computeFileSha256(singlePath)
    await writeTrustedPluginsFileAtomic(trustedPath, {
      'evil-custom': { sha256: origFolderHash, source: 'managed' },
      'legacy-single': { sha256: origSingleHash, source: 'single-file' }
    })

    await writeFile(path.join(customDir, 'index.mjs'), entrySrc + '// tampered\n', { mode: 0o600 })
    await writeFile(singlePath, singleSrc + '// tampered\n', { mode: 0o600 })
    const tamperedRes = await loadAgentPluginsFromDirectory(agentsDir, { trustedPluginsPath: trustedPath })
    expect(tamperedRes.loaded).toHaveLength(0)
    expect(existsSync(folderCanary)).toBe(false)
    expect(existsSync(singleCanary)).toBe(false)
    expect(tamperedRes.rejected.every(r => r.message.includes('篡改') || r.message.includes('哈希'))).toBe(true)

    // 5. Group/world writable plugin directory rejected with 0 code executed
    await chmod(customDir, 0o777)
    const permRes = await loadAgentPluginsFromDirectory(agentsDir, { trustedPluginsPath: trustedPath })
    expect(permRes.loaded).toHaveLength(0)
    expect(existsSync(folderCanary)).toBe(false)
    expect(permRes.rejected.some(r => r.message.includes('写权限'))).toBe(true)
  })

  it('verifies every tests/security/*.test.{ts,tsx} file referenced in verification-matrix.md exists', async () => {
    const matrixPath = path.resolve(process.cwd(), 'docs/security/verification-matrix.md')
    const matrix = await readFile(matrixPath, 'utf8')
    const refs = [...new Set([...matrix.matchAll(/tests\/security\/[a-z0-9._/-]+\.test\.tsx?/gi)].map(m => m[0]))]
    expect(refs.length).toBeGreaterThanOrEqual(10)
    for (const ref of refs) {
      expect(existsSync(path.resolve(process.cwd(), ref)), `Missing referenced security test: ${ref}`).toBe(true)
    }
  })
})
