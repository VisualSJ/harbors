import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAgentCommand } from '../../../../cli/cmd-agent/index.js'
import { connectRpcClient } from '../../../../cli/rpc-client/index.js'
import { RPC_METHOD, type AgentPluginsResult } from '../../../../contracts/index.js'
import { createRpcDispatcher } from '../../../../server/rpc-dispatcher/index.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../../../server/index.js'
import { nativeEsmImport } from '../../../helpers/native-esm-import.js'

const tempDirs: string[] = []
const daemons: HarborDaemonHandle[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()
    if (d) await d.shutdown({ stopProcessHost: true }).catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('P-013 harbor agent CLI toolchain & agent.plugins RPC authorization', () => {
  it('scaffolds, validates, links, copy-installs, lists rejected diagnostics, and uninstalls live against daemon', async () => {
    const harborHome = await makeTempDir('hb-p013-cli-home-')
    const workRoot = await makeTempDir('hb-p013-cli-work-')

    // Rejects built-in ID in `harbor agent init`
    const badInit = await runAgentCommand({
      subcommand: 'init',
      positionals: [path.join(workRoot, 'claude-bad')],
      flags: { id: 'claude' },
      json: true,
      harborHome
    })
    expect(badInit.exitCode).toBe(2)

    // 1. Init custom & acp adapter packages
    const customDir = path.join(workRoot, 'cursor-dev')
    const initCustom = await runAgentCommand({
      subcommand: 'init',
      positionals: [customDir],
      flags: { driver: 'custom', id: 'cursor-dev', command: 'sh' },
      json: false,
      harborHome
    })
    expect(initCustom.exitCode).toBe(0)
    expect(existsSync(path.join(customDir, 'adapter.json'))).toBe(true)
    expect(existsSync(path.join(customDir, 'index.mjs'))).toBe(true)

    const validateCustom = await runAgentCommand({
      subcommand: 'validate',
      positionals: [customDir],
      flags: {},
      json: true,
      harborHome
    })
    expect(validateCustom.exitCode).toBe(0)
    expect(validateCustom.data).toMatchObject({
      valid: true,
      binaryInstalled: true,
      manifest: { kind: 'cursor-dev', adapterApiVersion: '1.0', driver: 'custom' }
    })

    const acpDir = path.join(workRoot, 'opencode-cli')
    const initAcp = await runAgentCommand({
      subcommand: 'init',
      positionals: [acpDir],
      flags: { driver: 'acp', id: 'opencode-cli' },
      json: false,
      harborHome
    })
    expect(initAcp.exitCode).toBe(0)

    // Also drop an incompatible 2.0 folder directly into config/agents to test rejected reporting
    const futureDir = path.join(harborHome, 'config', 'agents', 'future-v2')
    await mkdir(futureDir, { recursive: true })
    await writeFile(
      path.join(futureDir, 'adapter.json'),
      JSON.stringify({
        id: 'future-v2',
        displayName: 'Future V2 Agent',
        version: '2.0.0',
        adapterApiVersion: '2.0',
        description: 'Needs future Harbor',
        driver: 'acp',
        defaultCommand: 'future-bin',
        upgradeHint: 'brew upgrade harbors'
      }),
      'utf8'
    )

    // Start live daemon
    const daemon = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      processHost: 'inline',
      pluginImportModule: nativeEsmImport
    })
    daemons.push(daemon)

    // 2. Install --link & managed copy while daemon is running (zero restart!)
    const linkInstall = await runAgentCommand({
      subcommand: 'install',
      positionals: [customDir],
      flags: { link: true },
      json: true,
      harborHome
    })
    expect(linkInstall.exitCode).toBe(0)
    expect(linkInstall.data).toMatchObject({ id: 'cursor-dev', mode: 'linked', hotReloaded: true })

    const copyInstall = await runAgentCommand({
      subcommand: 'install',
      positionals: [acpDir],
      flags: {},
      json: true,
      harborHome
    })
    expect(copyInstall.exitCode).toBe(0)
    expect(copyInstall.data).toMatchObject({ id: 'opencode-cli', mode: 'managed', hotReloaded: true })

    // 3. `harbor agent plugins --reload` shows both loaded custom adapters + future-v2 rejection
    const listRes = await runAgentCommand({
      subcommand: 'plugins',
      positionals: [],
      flags: { reload: true },
      json: false,
      harborHome
    })
    expect(listRes.exitCode).toBe(0)
    const snap = listRes.data as AgentPluginsResult
    expect(snap.canManageLocal).toBe(true)
    expect(snap.catalog.map((c) => c.kind)).toEqual(
      expect.arrayContaining(['cursor-dev', 'opencode-cli'])
    )
    expect(snap.rejected).toEqual([
      expect.objectContaining({
        id: 'future-v2',
        reason: 'incompatible_host_too_old',
        upgradeHint: 'brew upgrade harbors'
      })
    ])
    expect(listRes.text).toContain('Future V2 Agent')
    expect(listRes.text).toContain('brew upgrade harbors')

    // Verify `agent.catalog` stays a flat array containing the hot-loaded adapters
    const rpcRes = await connectRpcClient({ harborHome, autoStart: false })
    expect(rpcRes.ok).toBe(true)
    if (rpcRes.ok) {
      const cat = await rpcRes.value.call<readonly { kind: string }[]>(RPC_METHOD.AGENT_CATALOG)
      await rpcRes.value.close()
      expect(cat.ok).toBe(true)
      if (cat.ok) {
        expect(Array.isArray(cat.value)).toBe(true)
        expect(cat.value.some((e) => e.kind === 'cursor-dev')).toBe(true)
      }
    }

    // 4. Uninstall linked & managed adapters
    const unLink = await runAgentCommand({
      subcommand: 'uninstall',
      positionals: ['cursor-dev'],
      flags: {},
      json: true,
      harborHome
    })
    expect(unLink.exitCode).toBe(0)
    expect(existsSync(path.join(customDir, 'adapter.json'))).toBe(true)

    const unManaged = await runAgentCommand({
      subcommand: 'uninstall',
      positionals: ['opencode-cli'],
      flags: {},
      json: true,
      harborHome
    })
    expect(unManaged.exitCode).toBe(0)
    expect(existsSync(path.join(harborHome, 'config', 'agents', 'opencode-cli'))).toBe(false)
  })

  it('enforces local-only mutation auth on agent.plugins and blocks managed agent subprocesses', async () => {
    const prevManaged = process.env.HARBOR_MANAGED_AGENT
    process.env.HARBOR_MANAGED_AGENT = '1'
    try {
      const deniedCli = await runAgentCommand({
        subcommand: 'install',
        positionals: ['/tmp/any'],
        flags: { link: true },
        json: true
      })
      expect(deniedCli.exitCode).toBe(1)
      expect(deniedCli.error?.code).toBe('UNAUTHORIZED')
    } finally {
      if (prevManaged === undefined) delete process.env.HARBOR_MANAGED_AGENT
      else process.env.HARBOR_MANAGED_AGENT = prevManaged
    }

    // Verify RPC dispatcher authorization for local vs peer-* vs phone remote vs managed agent
    const dispatcher = createRpcDispatcher({
      ptyRuntime: { onData: () => () => {} } as never,
      workspaceService: { get: () => undefined, list: () => [] } as never,
      sessionService: {
        listSessions: () => [],
        getSession: () => undefined,
        listSideSessions: () => []
      } as never,
      agentSupervisor: {
        catalog: async () => [],
        pendingApprovalCount: () => 0
      } as never,
      eventBus: { subscribe: () => () => {}, publish: () => {} } as never,
      getMetadata: () => ({
        pid: 1,
        bootId: 'b',
        protocolVersion: 1,
        socketPath: '/tmp/s',
        wsUrl: 'ws://127.0.0.1:1/ws',
        startedAtMs: 1
      }),
      onShutdown: () => {},
      manageAgentPlugins: async (_params, canManageLocal) => ({
        ok: true,
        value: {
          catalog: [],
          rejected: [],
          agentsDir: '/harbor/config/agents',
          linkedDirs: [],
          hostApiVersion: '1.0',
          harborVersion: '0.1.0',
          canManageLocal
        }
      })
    })

    const baseConn = {
      transport: 'ws' as const,
      capabilities: [],
      sendFrame: () => true,
      sendEvent: () => true,
      sendPtyData: () => true,
      close: () => {}
    }

    const peerConn = { ...baseConn, id: 'peer-abcdef123456-1', clientKind: 'frontend' as const, trusted: true }
    const phoneConn = {
      ...baseConn,
      id: 'ws-phone-1',
      clientKind: 'remote' as const,
      deviceId: 'dev-1',
      trusted: true
    }
    const revokedConn = {
      ...phoneConn,
      id: 'ws-revoked-1',
      trusted: false
    }
    const hookConn = {
      ...baseConn,
      id: 'unix-hook-1',
      transport: 'unix' as const,
      clientKind: 'hook' as const
    }
    const managedConn = {
      ...baseConn,
      id: 'unix-managed-1',
      transport: 'unix' as const,
      clientKind: 'cli' as const,
      managedAgent: true
    }

    // Paired personal peer & remote phone workbenches can manage plugins (canManageLocal=true)
    const peerList = await dispatcher.handler.onRpcRequest(peerConn, {
      id: '1',
      method: RPC_METHOD.AGENT_PLUGINS,
      params: { action: 'list' }
    })
    expect((peerList.result as AgentPluginsResult).canManageLocal).toBe(true)

    for (const action of ['checkUpdates', 'installOnline']) {
      const online = await dispatcher.handler.onRpcRequest(peerConn, {
        id: action, method: RPC_METHOD.AGENT_PLUGINS,
        params: { action, pluginId: 'codex', registryUrl: 'https://example.org' }
      })
      expect((online.result as AgentPluginsResult).canManageLocal).toBe(true)
      const blocked = await dispatcher.handler.onRpcRequest(managedConn, {
        id: action, method: RPC_METHOD.AGENT_PLUGINS, params: { action, pluginId: 'codex' }
      })
      expect(blocked.error).toBeDefined()
    }

    const phoneReload = await dispatcher.handler.onRpcRequest(phoneConn, {
      id: '2',
      method: RPC_METHOD.AGENT_PLUGINS,
      params: { action: 'reload' }
    })
    expect((phoneReload.result as AgentPluginsResult).canManageLocal).toBe(true)

    // Managed agents can list with canManageLocal=false, while managed/revoked/hook callers are blocked from mutation
    const managedList = await dispatcher.handler.onRpcRequest(managedConn, {
      id: '3',
      method: RPC_METHOD.AGENT_PLUGINS,
      params: { action: 'list' }
    })
    expect((managedList.result as AgentPluginsResult).canManageLocal).toBe(false)

    for (const [idx, conn] of [managedConn, revokedConn, hookConn].entries()) {
      const reloadAttempt = await dispatcher.handler.onRpcRequest(conn, {
        id: `r-${idx}`,
        method: RPC_METHOD.AGENT_PLUGINS,
        params: { action: 'reload' }
      })
      expect(reloadAttempt.error?.code).toBe('UNAUTHORIZED')

      const cliAttempt = await dispatcher.handler.onRpcRequest(conn, {
        id: 'cli-' + idx, method: RPC_METHOD.AGENT_PLUGINS,
        params: { action: 'installCli', pluginId: 'claude', confirmCli: true }
      })
      expect(cliAttempt.error?.code).toBe('UNAUTHORIZED')

      const linkAttempt = await dispatcher.handler.onRpcRequest(conn, {
        id: `m-${idx}`,
        method: RPC_METHOD.AGENT_PLUGINS,
        params: { action: 'installLink', targetPath: '/tmp/x' }
      })
      expect(linkAttempt.error?.code).toBe('UNAUTHORIZED')

      const uninstAttempt = await dispatcher.handler.onRpcRequest(conn, {
        id: `u-${idx}`,
        method: RPC_METHOD.AGENT_PLUGINS,
        params: { action: 'uninstall', pluginId: 'foo' }
      })
      expect(uninstAttempt.error?.code).toBe('UNAUTHORIZED')
    }

    dispatcher.dispose()
  })
})
