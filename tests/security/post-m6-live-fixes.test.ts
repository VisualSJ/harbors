import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHarborError, err, RPC_METHOD, type HubInviteResult, type HubStatus, type TaskRecord } from '@harbor/contracts'
import { createTaskService } from '@harbor/core'
import { runAgentCommand } from '../../cli/cmd-agent/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { createHubServer } from '../../hub/index.js'
import { createNodes, validatePairWebBaseUrl } from '../../server/nodes/internal/nodes.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'
import { nativeEsmImport } from '../unit/agent-adapters/plugin-loader/native-esm-import.js'

const tempDirs: string[] = []
const closeables: Array<() => Promise<unknown> | unknown> = []
const daemons: HarborDaemonHandle[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  delete process.env.HARBOR_FRONTEND_URL
  while (daemons.length > 0) {
    const d = daemons.pop()
    if (d) await d.shutdown({ stopProcessHost: true }).catch(() => {})
  }
  while (closeables.length > 0) {
    const fn = closeables.pop()
    if (fn) await Promise.resolve(fn()).catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Fix 1: optional standalone frontend pairing URL override & no false-positive 404 warning', () => {
  it('validates pairWebBaseUrl strictly (https public, loopback/private http allowed)', () => {
    expect(validatePairWebBaseUrl('https://app.example.com/').ok).toBe(true)
    expect(validatePairWebBaseUrl('http://127.0.0.1:4310').ok).toBe(true)
    expect(validatePairWebBaseUrl('http://192.168.1.20:4310/harbor/').ok).toBe(true)
    expect(validatePairWebBaseUrl('http://app.example.com').ok).toBe(false)
    expect(validatePairWebBaseUrl('https://user:pass@app.example.com').ok).toBe(false)
    expect(validatePairWebBaseUrl('https://app.example.com/?x=1').ok).toBe(false)
    expect(validatePairWebBaseUrl('ftp://app.example.com').ok).toBe(false)
  })

  it('does not emit false-positive 404 warning by default, warns on invalid override, and rewrites pair baseUrl when configured', async () => {
    const dataDir = makeTempDir('hb-pair-web-data-')
    const hub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      secret: 's'.repeat(32),
      staticDir: null
    })
    closeables.push(() => hub.close())

    const nodes = createNodes({
      dataDir,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      execute: async () => err(createHarborError('UNAVAILABLE', 'stub')),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    closeables.push(() => nodes.close())

    const added = await nodes.manageHub({
      action: 'addUpstream',
      name: 'Self Relay',
      url: hub.wsUrl,
      secret: 's'.repeat(32)
    })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const upstreamId = added.value.upstreams[0]!.hubId

    // Wait for upstream connector to become online
    let online = false
    for (let i = 0; i < 40; i += 1) {
      const st = nodes.hubStatus()
      if (st.upstreams[0]?.online) {
        online = true
        break
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(online).toBe(true)

    // Without HARBOR_FRONTEND_URL / pairWebBaseUrl -> NO false-positive 404 warning
    const statusBefore = nodes.hubStatus()
    expect(statusBefore.pairWebUrlWarning).toBeUndefined()
    const inviteBefore = await nodes.manageHub({
      action: 'createInvite',
      hubId: upstreamId,
      kind: 'device'
    })
    expect(inviteBefore.ok).toBe(true)
    if (!inviteBefore.ok) return
    expect((inviteBefore.value as HubStatus & { invite?: HubInviteResult }).invite?.pairWebWarning).toBeUndefined()

    // Invalid HARBOR_FRONTEND_URL still surfaces explicit configuration warning
    process.env.HARBOR_FRONTEND_URL = 'http://public-invalid.example.com'
    expect(nodes.hubStatus().pairWebUrlWarning).toContain('配置无效')
    const inviteInvalid = await nodes.manageHub({
      action: 'createInvite',
      hubId: upstreamId,
      kind: 'device'
    })
    expect(inviteInvalid.ok).toBe(true)
    if (!inviteInvalid.ok) return
    expect((inviteInvalid.value as HubStatus & { invite?: HubInviteResult }).invite?.pairWebWarning).toContain('配置无效')
    delete process.env.HARBOR_FRONTEND_URL

    // Reject public plaintext http:// in setPairWebBaseUrl
    const badSet = await nodes.manageHub({
      action: 'setPairWebBaseUrl',
      url: 'http://public-plain.example.com'
    })
    expect(badSet.ok).toBe(false)

    // Configure via HARBOR_FRONTEND_URL -> baseUrl uses standalone URL, hub= keeps relay wsUrl
    process.env.HARBOR_FRONTEND_URL = 'https://app.harbors.example/'
    const inviteEnv = await nodes.manageHub({
      action: 'createInvite',
      hubId: upstreamId,
      kind: 'device'
    })
    expect(inviteEnv.ok).toBe(true)
    if (!inviteEnv.ok) return
    const envUrl = (inviteEnv.value as HubStatus & { invite?: HubInviteResult }).invite!.url
    expect(envUrl.startsWith('https://app.harbors.example/#')).toBe(true)
    expect(envUrl).toContain(encodeURIComponent(hub.wsUrl))
    expect(inviteEnv.value.pairWebUrlWarning).toBeUndefined()
    expect((inviteEnv.value as HubStatus & { invite?: HubInviteResult }).invite?.pairWebWarning).toBeUndefined()

    // Persisted pairWebBaseUrl overrides env
    const setOk = await nodes.manageHub({
      action: 'setPairWebBaseUrl',
      url: 'https://custom-ui.example.com/app'
    })
    expect(setOk.ok).toBe(true)
    if (!setOk.ok) return
    expect(setOk.value.pairWebBaseUrl).toBe('https://custom-ui.example.com/app')
    const invitePersisted = await nodes.manageHub({
      action: 'createInvite',
      hubId: upstreamId,
      kind: 'device'
    })
    expect(invitePersisted.ok).toBe(true)
    if (!invitePersisted.ok) return
    expect((invitePersisted.value as HubStatus & { invite?: HubInviteResult }).invite!.url.startsWith('https://custom-ui.example.com/app/#')).toBe(true)
  })
})

describe('Fix 2: custom plugin trust CLI & non-silent daemon rejection', () => {
  it('install defaults to untrusted (reports rejected + hint), harbor agent trust loads, and --trust installs directly', async () => {
    const harborHome = makeTempDir('hb-trust-home-')
    const workDir = makeTempDir('hb-trust-work-')
    const pluginA = join(workDir, 'demo-a')
    const pluginB = join(workDir, 'demo-b')
    const pluginC = join(workDir, 'demo-c')

    for (const [dir, id] of [
      [pluginA, 'demo-a'],
      [pluginB, 'demo-b'],
      [pluginC, 'demo-c']
    ] as const) {
      const initRes = await runAgentCommand({
        subcommand: 'init',
        positionals: [dir],
        flags: { driver: 'custom', id, command: 'sh' },
        json: true,
        harborHome
      })
      expect(initRes.exitCode).toBe(0)
    }

    // Offline install --link does NOT auto-trust and warns clearly
    const offlineLink = await runAgentCommand({
      subcommand: 'install',
      positionals: [pluginC],
      flags: { link: true },
      json: true,
      harborHome
    })
    expect(offlineLink.exitCode).toBe(0)
    expect(offlineLink.data).toMatchObject({ id: 'demo-c', trusted: false, hotReloaded: false })
    expect(offlineLink.text).toContain('harbor agent trust demo-c')
    expect(existsSync(join(harborHome, 'config', 'trusted-plugins.json'))).toBe(false)

    // Managed agent cannot trust plugins (targeting its own HARBOR_HOME)
    const prevManaged = process.env.HARBOR_MANAGED_AGENT
    const prevHome = process.env.HARBOR_HOME
    process.env.HARBOR_MANAGED_AGENT = '1'
    process.env.HARBOR_HOME = harborHome
    try {
      const denied = await runAgentCommand({
        subcommand: 'trust',
        positionals: ['demo-c'],
        flags: {},
        json: true,
        harborHome
      })
      expect(denied.exitCode).toBe(1)
      expect(denied.error?.code).toBe('UNAUTHORIZED')
    } finally {
      if (prevManaged === undefined) delete process.env.HARBOR_MANAGED_AGENT
      else process.env.HARBOR_MANAGED_AGENT = prevManaged
      if (prevHome === undefined) delete process.env.HARBOR_HOME
      else process.env.HARBOR_HOME = prevHome
    }

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const daemon = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      processHost: 'inline',
      pluginImportModule: nativeEsmImport
    })
    daemons.push(daemon)

    // Regular copy install WITHOUT --trust: must NOT misreport hotReloaded=true
    const installA = await runAgentCommand({
      subcommand: 'install',
      positionals: [pluginA],
      flags: {},
      json: true,
      harborHome
    })
    expect(installA.exitCode).toBe(0)
    expect(installA.data).toMatchObject({ id: 'demo-a', trusted: false, hotReloaded: false })
    expect((installA.data as { rejected?: { id?: string } }).rejected?.id).toBe('demo-a')
    expect(installA.text).toContain('harbor agent trust demo-a')
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('[agent-plugin][demo-a]'))).toBe(true)
    warnSpy.mockRestore()

    // Now explicitly trust demo-a -> writes 0600 trusted-plugins.json and hot-loads
    const trustA = await runAgentCommand({
      subcommand: 'trust',
      positionals: ['demo-a'],
      flags: {},
      json: true,
      harborHome
    })
    expect(trustA.exitCode).toBe(0)
    expect(trustA.data).toMatchObject({ id: 'demo-a', driver: 'custom', trusted: true, hotReloaded: true })
    expect(trustA.text).toContain('sha256:')
    const trustFile = join(harborHome, 'config', 'trusted-plugins.json')
    expect(existsSync(trustFile)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(trustFile).mode & 0o777).toBe(0o600)
    }

    // Install demo-b WITH --trust -> trusted & hot-loaded immediately
    const installB = await runAgentCommand({
      subcommand: 'install',
      positionals: [pluginB],
      flags: { trust: true },
      json: true,
      harborHome
    })
    expect(installB.exitCode).toBe(0)
    expect(installB.data).toMatchObject({ id: 'demo-b', trusted: true, hotReloaded: true })
    const saved = JSON.parse(readFileSync(trustFile, 'utf8')) as { plugins: Record<string, { sha256: string }> }
    expect(saved.plugins['demo-a']?.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(saved.plugins['demo-b']?.sha256).toMatch(/^[a-f0-9]{64}$/)
  })
})

describe('Fix 3: long-lived managed session stays valid over tokenless daemon.sock until archived', () => {
  it('has no TTL expiration across long-running sessions, and revokes managed task access when archived', async () => {
    const harborHome = makeTempDir('hb-long-sess-home-')
    const projectDir = makeTempDir('hb-long-sess-proj-')

    const daemon = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      processHost: 'inline'
    })
    daemons.push(daemon)

    const adminRes = await connectRpcClient({ harborHome, autoStart: false })
    expect(adminRes.ok).toBe(true)
    if (!adminRes.ok) return
    const admin = adminRes.value
    closeables.push(() => admin.close())

    const wsRes = await admin.call<{ workspaceId: string }>(RPC_METHOD.WORKSPACE_REGISTER, {
      repoPath: projectDir
    })
    expect(wsRes.ok).toBe(true)
    if (!wsRes.ok) return

    const termRes = await admin.call<{ session: { sessionId: string } }>(RPC_METHOD.TERMINAL_CREATE, {
      workspaceId: wsRes.value.workspaceId,
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)']
    })
    expect(termRes.ok).toBe(true)
    if (!termRes.ok) return
    const sessionId = termRes.value.session.sessionId

    const managedRes = await connectRpcClient({
      harborHome,
      autoStart: false,
      managedAgent: true,
      managedSessionId: sessionId
    })
    expect(managedRes.ok).toBe(true)
    if (!managedRes.ok) return
    const managed = managedRes.value
    closeables.push(() => managed.close())

    const created = await managed.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create',
      fields: { title: 'Long-running session draft' }
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.value.author).toBe(`session:${sessionId}`)

    const stopRes = await admin.call(RPC_METHOD.SESSION_STOP, { sessionId })
    expect(stopRes.ok).toBe(true)
    const archiveRes = await admin.call(RPC_METHOD.SESSION_ARCHIVE, { sessionId })
    expect(archiveRes.ok).toBe(true)

    const afterArchive = await managed.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create',
      fields: { title: 'Post-archive attempt' }
    })
    expect(afterArchive.ok).toBe(false)
    if (!afterArchive.ok) {
      expect(afterArchive.error.code).toBe('UNAUTHORIZED')
    }
  })
})

describe('Fix 4: ADR-0021 personal workbench runs legacy scheduled tasks without executionGrant lock', () => {
  it('loads legacy scheduled rows with or without executionGrant and triggers them in-place without spurious pauses', () => {
    const dir = makeTempDir('hb-task-grant-missing-')
    const dbPath = join(dir, 'tasks.db')
    let nowMs = 1_700_000_000_000

    const service = createTaskService(dbPath, {
      now: () => nowMs
    })

    const rec = service.command(
      {
        action: 'create',
        fields: { title: 'Daily Audit', assigneeBotId: 'bot-1' },
        at: nowMs + 60_000,
        minutes: 60
      },
      { kind: 'local_admin' }
    )
    const once = service.command(
      {
        action: 'create',
        fields: { title: 'One-shot Job', assigneeBotId: 'bot-1' },
        at: nowMs + 1000
      },
      { kind: 'local_admin' }
    )
    service.close()

    // Inject a legacy executionGrant blob on one row and omit it on the other to verify silent tolerance
    const db = new DatabaseSync(dbPath)
    const allRows = db.prepare('SELECT uid, data FROM tasks').all() as { uid: string; data: string }[]
    for (const row of allRows) {
      const parsed = JSON.parse(row.data) as Record<string, unknown>
      if (parsed.id === rec.id) {
        parsed.executionGrant = { grantId: 'legacy_grant', authorizationStatus: 'invalidated' }
        db.prepare('UPDATE tasks SET data = ? WHERE uid = ?').run(JSON.stringify(parsed), row.uid)
      } else if (parsed.id === once.id) {
        delete parsed.executionGrant
        db.prepare('UPDATE tasks SET data = ? WHERE uid = ?').run(JSON.stringify(parsed), row.uid)
      }
    }
    db.close()

    const reloaded = createTaskService(dbPath, { now: () => nowMs })
    closeables.push(() => reloaded.close())

    const beforeTick = reloaded.list().find((t) => t.id === rec.id)!
    expect(beforeTick.executionGrant).toBeUndefined()

    // Advance on time for both tasks -> both trigger cleanly in-place without pausing
    nowMs += 60_000
    reloaded.tick(nowMs)

    const recAfter = reloaded.list().find((t) => t.id === rec.id)!
    expect(recAfter.schedule?.paused).toBeFalsy()
    expect(recAfter.status).toBe('in_progress')
    expect(recAfter.runs).toHaveLength(1)

    const onceAfter = reloaded.list().find((t) => t.id === once.id)!
    expect(onceAfter.status).toBe('in_progress')
    expect(onceAfter.schedule).toBeUndefined()
  })
})
