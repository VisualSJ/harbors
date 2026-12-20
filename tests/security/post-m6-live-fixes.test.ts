import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHarborError, err, type HubInviteResult, type HubStatus } from '@harbor/contracts'
import { createTaskService } from '@harbor/core'
import { runAgentCommand } from '../../cli/cmd-agent/index.js'
import { createHubServer } from '../../hub/index.js'
import { createManagedTokenRegistry, DEFAULT_MANAGED_TOKEN_TTL_MS } from '../../server/auth/index.js'
import { createNodes, validatePairWebBaseUrl } from '../../server/nodes/internal/nodes.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'
import { taskNeedsReauthorization, taskReauthMessage } from '../../frontend/feature-task/internal/task-view.js'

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
      processHost: 'inline'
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

describe('Fix 3: managed token in-place & sliding renewal beyond 24h', () => {
  it('keeps the exact same token string alive across 24h+ while active, and expires/revokes cleanly', () => {
    let nowMs = 1_000_000
    const registry = createManagedTokenRegistry({
      defaultTtlMs: DEFAULT_MANAGED_TOKEN_TTL_MS,
      now: () => nowMs
    })

    const issued = registry.issue({ sessionId: 'sess-long', botId: 'bot-1' })
    expect(registry.listSessionIds()).toEqual(['sess-long'])

    // Periodic timer extends at +12h without rotating token string
    nowMs += 12 * 3600 * 1000
    expect(registry.extendSession('sess-long')).toBe(true)

    // At +30h (past original 24h TTL), same token still works and slides forward to +54h
    nowMs += 18 * 3600 * 1000
    const claims = registry.verify(issued.token)
    expect(claims?.sessionId).toBe('sess-long')
    expect(claims?.expiresAtMs).toBe(nowMs + DEFAULT_MANAGED_TOKEN_TTL_MS)

    // At +50h (20h after last verify), still valid
    nowMs += 20 * 3600 * 1000
    expect(registry.verify(issued.token)?.sessionId).toBe('sess-long')

    // Go completely idle for 25h -> expires and cannot be resurrected by extendSession
    nowMs += 25 * 3600 * 1000
    expect(registry.extendSession('sess-long')).toBe(false)
    expect(registry.verify(issued.token)).toBeNull()

    // Explicit revoke immediately invalidates an active token
    const issued2 = registry.issue({ sessionId: 'sess-revoked' })
    expect(registry.revokeSession('sess-revoked')).toBe(true)
    expect(registry.extendSession('sess-revoked')).toBe(false)
    expect(registry.verify(issued2.token)).toBeNull()
  })
})

describe('Fix 4: missing executionGrant pauses & logs once, UI helper flags re-auth, resume re-signs', () => {
  it('pauses and logs once for recurring & one-shot tasks lacking executionGrant, then resumes after re-auth', () => {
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
        recurrence: { mode: 'calendar', frequency: 'custom_minutes', minutes: 60 }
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

    // Strip executionGrant in storage to simulate pre-grant legacy tasks
    const db = new DatabaseSync(dbPath)
    const allRows = db.prepare('SELECT uid, data FROM tasks').all() as { uid: string; data: string }[]
    for (const row of allRows) {
      const parsed = JSON.parse(row.data) as Record<string, unknown>
      if (parsed.id === rec.id || parsed.id === once.id) {
        delete parsed.executionGrant
        db.prepare('UPDATE tasks SET data = ? WHERE uid = ?').run(JSON.stringify(parsed), row.uid)
      }
    }
    db.close()

    // Reopen service so in-memory cache loads the stripped rows
    const reloaded = createTaskService(dbPath, { now: () => nowMs })
    closeables.push(() => reloaded.close())

    const beforeTick = reloaded.list().find((t) => t.id === rec.id)!
    expect(taskNeedsReauthorization(beforeTick)).toBe(true)
    expect(taskReauthMessage(beforeTick, 'zh')).toContain('重新授权')

    // Advance past due time and tick TWICE -> must pause and log EXACTLY ONCE per task
    nowMs += 120 * 60 * 1000
    reloaded.tick(nowMs)
    reloaded.tick(nowMs + 5000)

    const recAfter = reloaded.list().find((t) => t.id === rec.id)!
    expect(recAfter.schedule?.paused).toBe(true)
    const recGrantLogs = recAfter.history.filter((h) => h.action === 'grant_invalidated')
    expect(recGrantLogs).toHaveLength(1)
    expect(recGrantLogs[0]!.note).toContain('TaskExecutionGrant')

    const onceAfter = reloaded.list().find((t) => t.id === once.id)!
    expect(onceAfter.schedule?.paused).toBe(true)
    const onceGrantLogs = onceAfter.history.filter((h) => h.action === 'grant_invalidated')
    expect(onceGrantLogs).toHaveLength(1)

    // Re-authorize via resume -> issues active grant, unpauses, and next tick runs cleanly
    const resumedRec = reloaded.command(
      { action: 'resume', id: rec.id, version: recAfter.version },
      { kind: 'local_admin' }
    )
    expect(resumedRec.executionGrant?.authorizationStatus).toBe('active')
    expect(resumedRec.schedule?.paused).toBeFalsy()
    expect(taskNeedsReauthorization(resumedRec)).toBe(false)

    reloaded.tick(nowMs + 10_000)
    const spawned = reloaded.list().filter((t) => t.sourceRuleId === rec.id)
    expect(spawned).toHaveLength(1)
  })
})
