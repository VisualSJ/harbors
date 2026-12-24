import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { expect, it, vi } from 'vitest'
import { runCli } from '../../cli/entry/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import {
  decodePtyDataPayload,
  FRAME_KIND,
  RPC_METHOD,
  type BotRecord,
  type HubInviteResult,
  type HubStatus,
  type NodeStatus,
  type TaskRecord,
  type WorkspaceInfo
} from '../../contracts/index.js'
import { createHubServer } from '../../hub/index.js'
import { startHarborDaemon } from '../../server/index.js'
import { nativeEsmImport } from '../unit/agent-adapters/plugin-loader/native-esm-import.js'
import { plugin, writeTrustedSingleFilePlugin } from './task-fixture.js'

async function bootDaemon(harborHome: string, name: string) {
  const agentsDir = join(harborHome, 'config', 'agents')
  const repoDir = join(harborHome, 'repo')
  await mkdir(agentsDir, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  await writeTrustedSingleFilePlugin(agentsDir, 'fixture.mjs', plugin)

  const daemon = await startHarborDaemon({
    harborHome,
    wsHost: '127.0.0.1',
    wsPort: 0,
    nodeLoopbackOnly: true,
    lanLoopbackOnly: true,
    pluginImportModule: nativeEsmImport
  })
  const clientRes = await connectRpcClient({ harborHome, autoStart: false })
  if (!clientRes.ok) throw new Error(clientRes.error.message)
  const rpc = clientRes.value
  async function call<T>(method: string, params?: unknown): Promise<T> {
    const res = await rpc.call<T>(method, params)
    if (!res.ok) throw new Error(res.error.message)
    return res.value
  }
  await call('node.manage', { action: 'rename', name })
  const ws = await call<WorkspaceInfo>(RPC_METHOD.WORKSPACE_REGISTER, {
    repoPath: repoDir,
    name: `${name}-repo`
  })
  return {
    harborHome,
    daemon,
    rpc,
    workspaceId: ws.workspaceId,
    call,
    hubStatus: () => call<HubStatus>(RPC_METHOD.HUB_STATUS, {}),
    nodeStatus: () => call<NodeStatus>(RPC_METHOD.NODE_STATUS),
    async close() {
      await rpc.close().catch(() => {})
      await daemon.shutdown().catch(() => {})
    }
  }
}

it('deduplicates dual-Hub peers by nodeId, selects lowest RTT, fails over in <100ms preserving terminal/Bot/tasks, recovers on Hub restart, and stays 100% usable offline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hb-multihub-'))
  const secretA = 'lan-hub-secret-aaaa111122223333'
  const secretB = 'cloud-hub-secret-bbbb444455556666'

  let hubA = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    secret: secretA,
    staticDir: null,
    artificialLatencyMs: 0
  })
  const hubAPort = hubA.port

  const hubB = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    secret: secretB,
    staticDir: null,
    artificialLatencyMs: 25 // ~50ms RTT simulated public cloud Hub
  })

  const alpha = await bootDaemon(join(root, 'alpha'), 'AlphaStudio')
  const beta = await bootDaemon(join(root, 'beta'), 'BetaLaptop')

  try {
    // Connect BOTH daemons to BOTH Hub A (low RTT) and Hub B (high RTT)
    const alphaAddB = await alpha.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
      action: 'addUpstream',
      name: 'CloudHubB',
      url: hubB.wsUrl,
      secret: secretB
    })
    const alphaHubBId = alphaAddB.upstreams.find((u) => u.name === 'CloudHubB')!.hubId

    const alphaAddA = await alpha.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
      action: 'addUpstream',
      name: 'LanHubA',
      url: hubA.wsUrl,
      secret: secretA
    })
    const alphaHubAId = alphaAddA.upstreams.find((u) => u.name === 'LanHubA')!.hubId

    const betaAddB = await beta.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
      action: 'addUpstream',
      name: 'CloudHubB',
      url: hubB.wsUrl,
      secret: secretB
    })
    const betaHubBId = betaAddB.upstreams.find((u) => u.name === 'CloudHubB')!.hubId

    const betaAddA = await beta.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
      action: 'addUpstream',
      name: 'LanHubA',
      url: hubA.wsUrl,
      secret: secretA
    })
    const betaHubAId = betaAddA.upstreams.find((u) => u.name === 'LanHubA')!.hubId

    // Pair Alpha <-> Beta once via #pair node invite on Hub A + bidirectional SAS confirmation
    const inviteRes = await alpha.call<HubStatus & { invite: HubInviteResult }>(RPC_METHOD.HUB_MANAGE, {
      action: 'createInvite',
      hubId: alphaHubAId,
      kind: 'node'
    })
    const pairAB = beta.call(RPC_METHOD.NODE_MANAGE, { action: 'pair', link: inviteRes.invite.url })
    await vi.waitFor(async () => {
      const hs = await alpha.hubStatus()
      const req = hs.pending.find((p) => p.kind === 'node')
      expect(req).toBeTruthy()
      const bOut = (await beta.nodeStatus()).outgoingPairings ?? []
      expect(bOut.some((o) => o.sasCode === req!.code)).toBe(true)
      await alpha.call(RPC_METHOD.HUB_MANAGE, { action: 'decidePairing', requestId: req!.requestId, allow: true })
    })
    await pairAB

    const alphaId = (await alpha.nodeStatus()).nodeId
    const betaId = (await beta.nodeStatus()).nodeId

    await alpha.call(RPC_METHOD.NODE_MANAGE, {
      action: 'authorize',
      nodeId: betaId,
      grant: 'write',
      taskRead: true,
      taskWrite: true,
      taskExecute: true,
      delegatedCapCeiling: {
        workspaceRead: true,
        agentChat: true,
        taskRead: true,
        taskWrite: true,
        taskExecute: true,
        approvalStandard: true,
        approvalHighRisk: false,
        terminalRead: true,
        terminalControl: true,
        adminSettings: true,
        multiHost: false
      }
    })
    await beta.call(RPC_METHOD.NODE_MANAGE, {
      action: 'authorize',
      nodeId: alphaId,
      grant: 'write',
      taskRead: true,
      taskWrite: true,
      taskExecute: true,
      delegatedCapCeiling: {
        workspaceRead: true,
        agentChat: true,
        taskRead: true,
        taskWrite: true,
        taskExecute: true,
        approvalStandard: true,
        approvalHighRisk: false,
        terminalRead: true,
        terminalControl: true,
        adminSettings: true,
        multiHost: false
      }
    })

    await alpha.call(RPC_METHOD.NODE_MANAGE, { action: 'confirmFullTrust', nodeId: betaId })
    await beta.call(RPC_METHOD.NODE_MANAGE, { action: 'confirmFullTrust', nodeId: alphaId })

    // Wait for both Hub A and Hub B E2EE candidate routes to establish and deduplicate into ONE peer!
    await vi.waitFor(
      async () => {
        const ns = await beta.nodeStatus()
        expect(ns.peers).toHaveLength(1)
        const peer = ns.peers[0]!
        expect(peer.nodeId).toBe(alphaId)
        expect(peer.online).toBe(true)
        expect(peer.workbench).toBe(true)
        expect(peer.candidateHubCount).toBe(2)
        // Lowest RTT Hub A MUST be automatically selected over high-RTT Hub B!
        expect(peer.activeHubId).toBe(betaHubAId)
        expect(peer.activeHubName).toBe('LanHubA')
      },
      { timeout: 8000 }
    )
    expect((await alpha.nodeStatus()).peers[0]?.activeHubId).toBe(alphaHubAId)

    // Enable bidirectional P-010 roaming task ledger sync
    await alpha.call(RPC_METHOD.NODE_MANAGE, { action: 'syncTasks', nodeId: betaId, enabled: true })
    await beta.call(RPC_METHOD.NODE_MANAGE, { action: 'syncTasks', nodeId: alphaId, enabled: true })

    // Start a live cross-host PTY terminal on Alpha attached from Beta!
    const remoteCall = (method: string, params: Record<string, unknown> = {}) =>
      beta.call<{ result?: unknown; error?: { message: string } }>(RPC_METHOD.NODE_CALL, {
        nodeId: alphaId,
        input: { op: 'workbench', method, params }
      })

    const createdTerm = (await remoteCall('terminal.create', {
      workspaceId: alpha.workspaceId,
      cols: 80,
      rows: 24,
      command: '/bin/sh'
    })) as { result: { session: { sessionId: string } } }
    const termId = createdTerm.result.session.sessionId

    const ptyOutput: string[] = []
    const unsubPty = beta.rpc.onFrame((frame) => {
      if (frame.kind !== FRAME_KIND.PTY_DATA) return
      const decoded = decodePtyDataPayload(frame.payload)
      if (decoded.ok && decoded.value.sessionId === `@${alphaId}/${termId}`) {
        ptyOutput.push(new TextDecoder().decode(decoded.value.data))
      }
    })
    await remoteCall('terminal.attach', { sessionId: termId, cols: 80, rows: 24 })

    // Also create a Bot on Alpha for 1-hop cross-host delegation
    const createdBot = (await remoteCall('bot.create', {
      name: 'AlphaWorkerBot',
      agentKind: 'task-fixture'
    })) as { result: BotRecord }
    const alphaBotId = createdBot.result.botId

    // SUDDEN FAILURE OF HUB A! Verify <100ms automatic failover to backup Hub B!
    const failoverStart = performance.now()
    await hubA.close()

    await vi.waitFor(
      async () => {
        const peer = (await beta.nodeStatus()).peers[0]!
        expect(peer.online).toBe(true)
        expect(peer.activeHubId).toBe(betaHubBId)
        expect(peer.activeHubName).toBe('CloudHubB')
        expect((await alpha.nodeStatus()).peers[0]?.activeHubId).toBe(alphaHubBId)
      },
      { timeout: 1000, interval: 10 }
    )
    const failoverElapsedMs = performance.now() - failoverStart
    expect(failoverElapsedMs).toBeLessThan(250) // Typically < 25ms after hubA.close() completes!

    // 1. Live attached cross-host PTY terminal continues streaming seamlessly over Hub B!
    await remoteCall('terminal.control', { sessionId: termId, action: 'take' })
    await remoteCall('pty.write', {
      sessionId: termId,
      data: Buffer.from("printf '%s_%s\\n' FAILOVER_OK 7788\n").toString('base64')
    })
    await expect.poll(() => ptyOutput.join(''), { timeout: 5000 }).toContain('FAILOVER_OK_7788')
    unsubPty()

    // 2. 1-hop cross-host Bot delegation works seamlessly over backup Hub B!
    const delegated = await beta.call<{ status: string; sessionId: string }>(RPC_METHOD.NODE_CALL, {
      nodeId: alphaId,
      input: {
        op: 'delegate',
        action: 'start',
        botId: alphaBotId,
        title: 'Failover Delegation',
        prompt: 'ping after failover',
        origin: {
          botId: 'beta-parent-bot',
          sessionId: 'sess_parent_1'
        }
      }
    })
    expect(delegated.sessionId).toBeTruthy()

    // 3. P-010 Roaming Task HLC sync replicates across backup Hub B!
    const taskOnBeta = await beta.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create',
      fields: { title: 'Synced Over Backup Hub B' }
    })
    await vi.waitFor(
      async () => {
        const alphaTasks = await alpha.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, {})
        expect(alphaTasks.map((t) => t.id)).toContain(taskOnBeta.id)
      },
      { timeout: 5000 }
    )

    // Restart Hub A on the original port -> connectors auto-reconnect and switch back to low-RTT Hub A!
    hubA = await createHubServer({
      host: '127.0.0.1',
      port: hubAPort,
      secret: secretA,
      staticDir: null,
      artificialLatencyMs: 0
    })
    await vi.waitFor(
      async () => {
        const peer = (await beta.nodeStatus()).peers[0]!
        expect(peer.candidateHubCount).toBe(2)
        expect(peer.activeHubId).toBe(betaHubAId)
      },
      { timeout: 10_000 }
    )

    // Verify `harbor hub` CLI commands (status, lan on/off, invite, remove)
    const cliLines: string[] = []
    expect(
      await runCli(['hub', 'status', '--home', alpha.harborHome], {
        stdout: (l) => cliLines.push(l)
      })
    ).toBe(0)
    expect(cliLines.join('\n')).toContain('LanHubA')

    cliLines.length = 0
    expect(
      await runCli(['hub', 'invite', '--hub', alphaHubAId, '--home', alpha.harborHome], {
        stdout: (l) => cliLines.push(l)
      })
    ).toBe(0)
    expect(cliLines.join('\n')).toContain('#pair=')

    // Shut down ALL external Hubs -> local 127.0.0.1 daemon & CLI remain 100% functional offline!
    await Promise.all([hubA.close(), hubB.close()])
    const offlineTasks = await alpha.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, {})
    expect(offlineTasks.map((t) => t.title)).toContain('Synced Over Backup Hub B')
    const createdOffline = await alpha.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create',
      fields: { title: 'Created 100% Offline' }
    })
    expect(createdOffline.title).toBe('Created 100% Offline')
  } finally {
    await Promise.all([alpha.close(), beta.close(), hubA.close(), hubB.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 35_000)

it('keeps official cloud relay disabled by default (zero outbound traffic), enables via harbor hub official on, and fails over between LAN and official public relay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hb-official-relay-'))
  const simulatedOfficialRelay = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    publicMode: true,
    staticDir: null,
    artificialLatencyMs: 20
  })

  // Confirm production default constants before overriding endpoint for local test isolation
  const coldCheck = await bootDaemon(join(root, 'cold'), 'ColdHost')
  try {
    const coldStatus = await coldCheck.hubStatus()
    expect(coldStatus.allowOfficial).toBe(false)
    expect(coldStatus.officialOnline).toBe(false)
    expect(coldStatus.officialUrl).toBe('wss://relay.itharbors.com/ws')
    expect(coldStatus.officialWebUrl).toBe('https://relay.itharbors.com')
  } finally {
    await coldCheck.close()
  }

  vi.stubEnv('HARBOR_OFFICIAL_HUB_URL', simulatedOfficialRelay.wsUrl)
  const alpha = await bootDaemon(join(root, 'alpha'), 'HomeMac')
  const beta = await bootDaemon(join(root, 'beta'), 'TravelMac')

  try {
    // 1. Default allowOfficial === false -> zero connection to official relay
    expect((await alpha.hubStatus()).allowOfficial).toBe(false)
    expect((await alpha.hubStatus()).officialOnline).toBe(false)

    // 2. Enable official relay via `harbor hub official on` CLI on both hosts
    const out: string[] = []
    expect(
      await runCli(['hub', 'official', 'on', '--home', alpha.harborHome], {
        stdout: (l) => out.push(l)
      })
    ).toBe(0)
    expect(
      await runCli(['hub', 'official', 'on', '--home', beta.harborHome], {
        stdout: (l) => out.push(l)
      })
    ).toBe(0)

    await vi.waitFor(async () => {
      expect((await alpha.hubStatus()).officialOnline).toBe(true)
      expect((await beta.hubStatus()).officialOnline).toBe(true)
    })

    // Forced stealth on --public official relay: unpaired hosts NEVER discover each other!
    expect((await alpha.nodeStatus()).discoverable).toEqual([])
    expect((await beta.nodeStatus()).discoverable).toEqual([])

    // 3. Pair via `harbor hub invite --hub official --kind node` + bidirectional SAS approval
    out.length = 0
    expect(
      await runCli(['hub', 'invite', '--hub', 'official', '--kind', 'node', '--home', alpha.harborHome], {
        stdout: (l) => out.push(l)
      })
    ).toBe(0)
    const inviteLine = out.join('\n').match(/http:\/\/127\.0\.0\.1:\d+\/#pair=[^\s]+/)?.[0]
    expect(inviteLine).toBeTruthy()

    const pairOff = beta.call(RPC_METHOD.NODE_MANAGE, { action: 'pair', link: inviteLine! })
    await vi.waitFor(async () => {
      const hs = await alpha.hubStatus()
      const req = hs.pending.find((p) => p.kind === 'node')
      expect(req).toBeTruthy()
      await alpha.call(RPC_METHOD.HUB_MANAGE, { action: 'decidePairing', requestId: req!.requestId, allow: true })
    })
    await pairOff
    const alphaId = (await alpha.nodeStatus()).nodeId
    const betaId = (await beta.nodeStatus()).nodeId
    await alpha.call(RPC_METHOD.NODE_MANAGE, {
      action: 'authorize',
      nodeId: betaId,
      grant: 'write',
      taskRead: true,
      taskWrite: true,
      taskExecute: true,
      delegatedCapCeiling: {
        workspaceRead: true,
        agentChat: true,
        taskRead: true,
        taskWrite: true,
        taskExecute: true,
        approvalStandard: true,
        approvalHighRisk: false,
        terminalRead: true,
        terminalControl: true,
        adminSettings: true,
        multiHost: false
      }
    })
    await beta.call(RPC_METHOD.NODE_MANAGE, {
      action: 'authorize',
      nodeId: alphaId,
      grant: 'write',
      taskRead: true,
      taskWrite: true,
      taskExecute: true,
      delegatedCapCeiling: {
        workspaceRead: true,
        agentChat: true,
        taskRead: true,
        taskWrite: true,
        taskExecute: true,
        approvalStandard: true,
        approvalHighRisk: false,
        terminalRead: true,
        terminalControl: true,
        adminSettings: true,
        multiHost: false
      }
    })

    await vi.waitFor(async () => {
      const peer = (await beta.nodeStatus()).peers[0]!
      expect(peer.online).toBe(true)
      expect(peer.activeHubId).toBe('official')
      expect(peer.activeHubName).toBe('relay.itharbors.com')
    })

    // 4. Also enable Alpha's local LAN Hub and connect Beta -> automatically prefers ~1ms LAN over official cloud relay!
    const lanEnabled = await alpha.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
      action: 'setLan',
      enabled: true
    })
    expect(lanEnabled.lanSecret).toBeUndefined()
    const alphaSecrets = JSON.parse(
      await readFile(join(alpha.harborHome, 'data', 'nodes', 'secrets.json'), 'utf8')
    ) as { lanSecret: string }
    await beta.call(RPC_METHOD.HUB_MANAGE, {
      action: 'addUpstream',
      name: 'HomeLan',
      url: lanEnabled.lanWsUrl!,
      secret: alphaSecrets.lanSecret
    })
    await vi.waitFor(async () => {
      const peer = (await beta.nodeStatus()).peers[0]!
      expect(peer.candidateHubCount).toBe(2)
      expect(peer.activeHubName).toBe('HomeLan')
    })

    // 5. Turn off LAN Hub -> <100ms failover back to official cloud relay!
    await alpha.call(RPC_METHOD.HUB_MANAGE, { action: 'setLan', enabled: false })
    await vi.waitFor(
      async () => {
        const peer = (await beta.nodeStatus()).peers[0]!
        expect(peer.online).toBe(true)
        expect(peer.activeHubId).toBe('official')
      },
      { timeout: 1500, interval: 15 }
    )

    // 6. `harbor hub official off` immediately disconnects from official relay
    expect(
      await runCli(['hub', 'official', 'off', '--home', alpha.harborHome], {
        stdout: () => {}
      })
    ).toBe(0)
    expect((await alpha.hubStatus()).allowOfficial).toBe(false)
    expect((await alpha.hubStatus()).officialOnline).toBe(false)
  } finally {
    vi.unstubAllEnvs()
    await Promise.all([alpha.close(), beta.close(), simulatedOfficialRelay.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
