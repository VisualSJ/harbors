import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as network from '../../server/nodes/index.js'
import { expect, it, onTestFinished, vi } from 'vitest'
import { withTestHosts, type BootHost } from '../harnesses/daemon-harness.js'
import { writeTrustedSingleFilePlugin } from './task-fixture.js'
import { runCli } from '../../cli/entry/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import {
  hostKey,
  RPC_METHOD,
  type BotRecord,
  type PluginStatus,
  type NodeStatus,
  type RequestResults,
  type SessionRecord,
  type WorkerDispatch,
  type WorkspaceInfo
} from '../../contracts/index.js'

import { delegationFixturePlugin, publishDelegationRelease } from './delegation-fixture.js'

async function bootHost(boot: BootHost, harborHome: string) {
  const agentsDir = join(harborHome, 'config', 'agents')
  const projectDir = join(harborHome, 'repo')
  await mkdir(agentsDir, { recursive: true })
  await mkdir(projectDir, { recursive: true })
  await writeTrustedSingleFilePlugin(agentsDir, 'delegation-fixture.mjs', delegationFixturePlugin)
  const host = await boot(harborHome)
  const ws = await host.call<WorkspaceInfo>(RPC_METHOD.WORKSPACE_REGISTER, { repoPath: projectDir, name: 'repo' })
  return { ...host, projectDir, workspaceId: ws.workspaceId }
}

it('enforces zero project prompt injection, Bot-only memory.manage, 1-hop same-host delegation, and human intervention boundaries', async () => {
  await withTestHosts('hb-phase2-local-', async (root, boot) => {
    const host = await bootHost(boot, root)
    // 1. Project session receives 100% untouched user prompt and zero HARBOR_REVIEW_ROOTS
    const projSession = await host.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
      workspaceId: host.workspaceId,
      agentKind: 'delegation-fixture',
      initialPrompt: 'Pure native project prompt'
    })
    const projSummary = await host.call<{ userPrompt: string; assistantReply: string }>(
      RPC_METHOD.AGENT_WAIT_TURN,
      { sessionId: projSession.sessionId, afterSeq: 0, timeoutMs: 5000 }
    )
    expect(projSummary.userPrompt).toBe('Pure native project prompt')
    expect(projSummary.assistantReply).toBe('Echo[Pure native project prompt]')

    // 2. memory.manage only accepts Bot topic notes; workspace / sessionId calls are rejected by RPC schema
    const alpha = await host.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
      name: 'Alpha',
      agentKind: 'delegation-fixture'
    })
    const beta = await host.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
      name: 'Beta',
      agentKind: 'delegation-fixture'
    })
    const gamma = await host.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
      name: 'Gamma',
      agentKind: 'delegation-fixture'
    })
    const rejectedWorkspaceMem = await host.rpc.call(RPC_METHOD.MEMORY, {
      workspace: host.workspaceId,
      action: 'read'
    })
    expect(rejectedWorkspaceMem.ok).toBe(false)

    const botNoteRead = await host.call<RequestResults['memory.manage']>(RPC_METHOD.MEMORY, {
      bot: alpha.botId,
      action: 'read',
      name: 'conventions.md'
    })
    expect(botNoteRead.text).toBe('')
    const botNoteSaved = await host.call<RequestResults['memory.manage']>(RPC_METHOD.MEMORY, {
      bot: alpha.botId,
      action: 'save',
      name: 'conventions.md',
      version: botNoteRead.version,
      text: '# Conventions\nUse strict DAG.\n'
    })
    expect(botNoteSaved.files).toContain('conventions.md')

    for (const name of ['conventions.md', 'MEMORY.md']) {
      const memory = (action: string, patch = {}) =>
        host.call<RequestResults['memory.manage']>(RPC_METHOD.MEMORY, { bot: alpha.botId, name, action, ...patch })
      const initial = await memory('read')
      const duplicate = await memory('save', { version: initial.version, text: '- Rule\n- Rule\n' })
      const review = await memory('review', { version: duplicate.version })
      expect(review.text).toBe(duplicate.text)
      const repaired = await memory('repair', { version: review.version, fixes: [review.suggestions![0]!.id] })
      expect(repaired.text).toBe('- Rule\n')
      expect(repaired.canRestore).toBe(true)
      const restored = await memory('restore', { version: repaired.version })
      expect(restored.text).toBe(duplicate.text)
      await memory('save', { version: restored.version, text: initial.text })
    }

    // 3. Same-host project Worker also receives 100% untouched prompt (no workerPolicy prefix)
    const alphaChat = await host.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: alpha.botId,
      title: 'Alpha Main'
    })
    const workerStart = await host.call<SessionRecord & { dispatchId: string }>(RPC_METHOD.WORKER_START, {
      parentSessionId: alphaChat.sessionId,
      fromBotSession: alphaChat.sessionId,
      workspaceId: host.workspaceId,
      agentKind: 'delegation-fixture',
      initialPrompt: 'Exact worker assignment'
    })
    const workerDone = await host.call<{ dispatch: WorkerDispatch; summary: { assistantReply: string } }>(
      RPC_METHOD.WORKER_WAIT,
      {
        dispatchId: workerStart.dispatchId,
        parentSessionId: alphaChat.sessionId,
        fromBotSession: alphaChat.sessionId,
        timeoutMs: 5000
      }
    )
    expect(workerDone.dispatch.status).toBe('completed')
    expect(workerDone.summary.assistantReply).toBe('Echo[Exact worker assignment]')

    // 4. Human intervention boundary on idle child session: direct user message does NOT create a new dispatch or wake parent Bot
    const dispatchesBeforeIdleChat = await host.call<WorkerDispatch[]>(RPC_METHOD.WORKER_DISPATCHES, {
      sessionId: workerStart.sessionId
    })
    expect(dispatchesBeforeIdleChat).toHaveLength(1)
    const parentSeqBeforeIdleChat = (
      await host.call<{ events: unknown[] }>(RPC_METHOD.AGENT_HISTORY, { sessionId: alphaChat.sessionId })
    ).events.length

    await host.call(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: workerStart.sessionId,
      content: 'Human 1v1 follow-up after completion'
    })
    await host.call(RPC_METHOD.AGENT_WAIT_TURN, {
      sessionId: workerStart.sessionId,
      afterSeq: workerDone.dispatch.endSeq ?? 0,
      timeoutMs: 5000
    })
    const dispatchesAfterIdleChat = await host.call<WorkerDispatch[]>(RPC_METHOD.WORKER_DISPATCHES, {
      sessionId: workerStart.sessionId
    })
    expect(dispatchesAfterIdleChat).toHaveLength(1)
    const parentSeqAfterIdleChat = (
      await host.call<{ events: unknown[] }>(RPC_METHOD.AGENT_HISTORY, { sessionId: alphaChat.sessionId })
    ).events.length
    expect(parentSeqAfterIdleChat).toBe(parentSeqBeforeIdleChat)

    // 5. Human intervention boundary on in-flight waiting_input dispatch: unblocking reports back under the active dispatch
    const waitingSend = await host.call<{ dispatchId: string; beforeSeq: number }>(RPC_METHOD.WORKER_SEND, {
      sessionId: workerStart.sessionId,
      fromBotSession: alphaChat.sessionId,
      content: 'Step needing input [WAIT_INPUT]'
    })
    await vi.waitFor(async () => {
      const d = await host.call<{ dispatch: WorkerDispatch }>(RPC_METHOD.WORKER_READ, {
        dispatchId: waitingSend.dispatchId
      })
      expect(d.dispatch.status).toBe('waiting_input')
    })
    // Human sends direct turn (no fromBotSession) to unblock the waiting Worker
    await host.call(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: workerStart.sessionId,
      content: 'Human supplied missing answer'
    })
    const unblocked = await host.call<{ dispatch: WorkerDispatch; summary: { assistantReply: string } }>(
      RPC_METHOD.WORKER_WAIT,
      {
        dispatchId: waitingSend.dispatchId,
        parentSessionId: alphaChat.sessionId,
        fromBotSession: alphaChat.sessionId,
        timeoutMs: 5000
      }
    )
    expect(unblocked.dispatch.status).toBe('completed')
    expect(unblocked.summary.assistantReply).toBe('Echo[Human supplied missing answer]')
    // Still only 2 dispatches total (no duplicate user dispatch created!)
    expect(
      await host.call<WorkerDispatch[]>(RPC_METHOD.WORKER_DISPATCHES, { sessionId: workerStart.sessionId })
    ).toHaveLength(2)

    // 6. Same-host 1-hop Bot-to-Bot delegation + strict 1-hop guardrail
    const delegatedBeta = await host.call<SessionRecord & { dispatchId: string }>(RPC_METHOD.WORKER_START, {
      parentSessionId: alphaChat.sessionId,
      fromBotSession: alphaChat.sessionId,
      targetBotId: beta.botId,
      initialPrompt: 'Coordinate backend audit'
    })
    expect(delegatedBeta.botId).toBe(beta.botId)
    expect(delegatedBeta.delegatedFrom).toMatchObject({
      botId: alpha.botId,
      botName: 'Alpha',
      sessionId: alphaChat.sessionId
    })
    await host.call(RPC_METHOD.WORKER_WAIT, {
      dispatchId: delegatedBeta.dispatchId,
      parentSessionId: alphaChat.sessionId,
      fromBotSession: alphaChat.sessionId,
      timeoutMs: 5000
    })

    const children = await host.call<{ session: SessionRecord }[]>(RPC_METHOD.WORKER_LIST, {
      parentSessionId: alphaChat.sessionId, fromBotSession: alphaChat.sessionId, relation: 'child'
    })
    expect(children.map(item => item.session.sessionId)).toEqual([workerStart.sessionId])
    const wrongRoute = await host.rpc.call(RPC_METHOD.WORKER_SEND, {
      sessionId: delegatedBeta.sessionId, fromBotSession: alphaChat.sessionId,
      relation: 'child', content: 'Not a child'
    })
    expect(wrongRoute.ok).toBe(false)
    const followUp = await host.call<{ dispatchId: string }>(RPC_METHOD.WORKER_SEND, {
      sessionId: delegatedBeta.sessionId, fromBotSession: alphaChat.sessionId,
      relation: 'dispatch', content: 'Confirm audit'
    })
    const reply = await host.call<{ summary: { assistantReply: string } }>(RPC_METHOD.WORKER_WAIT, {
      dispatchId: followUp.dispatchId, fromBotSession: alphaChat.sessionId, timeoutMs: 5000
    })
    expect(reply.summary.assistantReply).toBe('Echo[Confirm audit]')

    // Delegated Beta session CAN spawn a same-host project Worker...
    const betaLocalWorker = await host.call<SessionRecord & { dispatchId: string }>(RPC_METHOD.WORKER_START, {
      parentSessionId: delegatedBeta.sessionId,
      fromBotSession: delegatedBeta.sessionId,
      workspaceId: host.workspaceId,
      agentKind: 'delegation-fixture',
      initialPrompt: 'Beta local repo check'
    })
    expect(betaLocalWorker.workspaceId).toBe(host.workspaceId)
    await host.call(RPC_METHOD.WORKER_WAIT, {
      dispatchId: betaLocalWorker.dispatchId,
      parentSessionId: delegatedBeta.sessionId,
      fromBotSession: delegatedBeta.sessionId,
      timeoutMs: 5000
    })

    // ...and is STRICTLY FORBIDDEN from delegating a 2nd hop to Gamma!
    const secondHop = await host.rpc.call(RPC_METHOD.WORKER_START, {
      parentSessionId: delegatedBeta.sessionId,
      fromBotSession: delegatedBeta.sessionId,
      targetBotId: gamma.botId,
      initialPrompt: 'Forbidden 2nd hop'
    })
    expect(secondHop.ok).toBe(false)
    if (!secondHop.ok) {
      expect(secondHop.error.code).toBe('CONFLICT')
      expect(secondHop.error.message).toContain('1 跳')
    }

    const logEntries = (await readFile(join(host.harborHome, 'adapter-log.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { sessionId: string; userPrompt: string; hasReviewRoots: boolean; delegatedBy?: string; workerOwner?: string })
    expect(logEntries.every((e) => e.hasReviewRoots === false)).toBe(true)
    expect(logEntries.find((e) => e.sessionId === projSession.sessionId)?.userPrompt).toBe('Pure native project prompt')
    expect(logEntries.find((e) => e.sessionId === workerStart.sessionId)?.userPrompt).toBe('Exact worker assignment')
    expect(logEntries.find((e) => e.sessionId === workerStart.sessionId)?.workerOwner).toBe(alpha.botId)
    expect(logEntries.find((e) => e.sessionId === delegatedBeta.sessionId)?.delegatedBy).toBe(alpha.botId)
    expect(logEntries.find((e) => e.sessionId === delegatedBeta.sessionId)?.workerOwner).toBeUndefined()
  })
})

it('delegates 1-hop across paired TLS hosts and reconciles remote offline disconnects without resending', async () => {
  let dropReply = false
  let disconnecting = false
  let dropRequest = false
  const create = network.createNodes
  const spy = vi.spyOn(network, 'createNodes').mockImplementation(options => {
    const nodes = create(options)
    const call = nodes.callPeer.bind(nodes)
    const peer = vi.spyOn(nodes, 'callPeer').mockImplementation(async (host, input) => {
      if (input.op === 'delegate') {
        if (disconnecting && input.action === 'status') throw Error('link down')
        if (dropRequest && input.action === 'send') {
          dropRequest = false
          throw Error('link lost before delivery')
        }
      }
      const result = await call(host, input)
      if (dropReply && input.op === 'delegate' && input.action === 'send') {
        dropReply = false
        disconnecting = true
        throw Error('lost reply after remote execution')
      }
      return result
    })
    onTestFinished(() => peer.mockRestore())
    return nodes
  })
  onTestFinished(() => spy.mockRestore())
  await withTestHosts('hb-phase2-cross-', async (root, boot) => {
    const hostA = await bootHost(boot, join(root, 'a'))
    const hostB = await bootHost(boot, join(root, 'b'))
    await hostA.call<NodeStatus>('node.manage', { action: 'rename', name: 'Studio' })
    await hostB.call<NodeStatus>('node.manage', { action: 'rename', name: 'ServerB' })
    const nodeA = (await hostA.call<NodeStatus>('node.manage', { action: 'enable' })).nodeId
    const nodeB = (await hostB.call<NodeStatus>('node.manage', { action: 'enable' })).nodeId
    const inviteRes = await hostB.call<string | { readonly url: string }>('node.manage', { action: 'invite', host: '127.0.0.1' })
    const invite = typeof inviteRes === 'string' ? inviteRes : inviteRes.url
    const pairPromise = hostA.call<NodeStatus>('node.manage', {
      action: 'pair',
      link: invite,
      confirmNewHub: true
    })
    await vi.waitFor(async () => {
      const hs = await hostB.call<{ pending: { requestId: string; kind: string }[] }>(RPC_METHOD.HUB_STATUS, {})
      const req = hs.pending.find((p) => p.kind === 'node')
      expect(req).toBeTruthy()
      await hostB.call(RPC_METHOD.HUB_MANAGE, { action: 'decidePairing', requestId: req!.requestId, allow: true })
    })
    await pairPromise
    await vi.waitFor(async () => {
      const st = await hostA.call<NodeStatus>('node.status')
      expect(st.peers.find((p) => p.nodeId === nodeB)?.workbench).toBe(true)
    })

    const alpha = await hostA.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
      name: 'Alpha',
      agentKind: 'delegation-fixture'
    })
    const beta = await hostB.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
      name: 'Beta',
      agentKind: 'delegation-fixture'
    })
    const gammaOnB = await hostB.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
      name: 'GammaB',
      agentKind: 'delegation-fixture'
    })
    const alphaChat = await hostA.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: alpha.botId,
      title: 'Cross-Host Plan'
    })

    // Cross-host project Worker spawning is rejected
    const crossWorkspaceAttempt = await hostA.rpc.call(RPC_METHOD.WORKER_START, {
      parentSessionId: alphaChat.sessionId,
      fromBotSession: alphaChat.sessionId,
      workspaceId: hostKey(nodeB, hostB.workspaceId),
      agentKind: 'delegation-fixture',
      initialPrompt: 'Cross-host workspace forbidden'
    })
    expect(crossWorkspaceAttempt.ok).toBe(false)

    // Discover remote Bots via worker.bots
    const discovered = await hostA.call<{
      canDelegate: boolean
      hosts: { hostId: string; hostName: string; local: boolean; bots: { botId: string; name: string }[] }[]
    }>(RPC_METHOD.WORKER_BOTS, {
      parentSessionId: alphaChat.sessionId,
      fromBotSession: alphaChat.sessionId
    })
    expect(discovered.canDelegate).toBe(true)
    expect(discovered.hosts.find((h) => h.hostId === nodeB)?.bots.map((b) => b.name)).toContain('Beta')

    // Start cross-host Bot delegation that holds on ServerB while we simulate temporary disconnect
    const startRemote = () => hostA.call<SessionRecord & { dispatchId: string }>(RPC_METHOD.WORKER_START, {
      requestId: 'same-remote-request',
      parentSessionId: alphaChat.sessionId,
      fromBotSession: alphaChat.sessionId,
      targetBotId: beta.botId,
      targetHost: 'ServerB',
      initialPrompt: 'Run integration suite [HOLD_UNTIL_RELEASE]'
    })
    const [remoteDelegated, duplicate] = await Promise.all([startRemote(), startRemote()])
    expect(duplicate.dispatchId).toBe(remoteDelegated.dispatchId)
    expect(duplicate.sessionId).toBe(remoteDelegated.sessionId)
    expect(remoteDelegated.sessionId.startsWith(`@${nodeB}/`)).toBe(true)
    const remoteLocalId = remoteDelegated.sessionId.slice(66)

    // Verify ServerB created a native Bot session under Beta with origin provenance & 1-hop guardrail
    const sessionOnB = await hostB.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId: remoteLocalId })
    expect(sessionOnB.botId).toBe(beta.botId)
    expect(sessionOnB.delegatedFrom).toMatchObject({
      hostId: nodeA,
      hostName: 'Studio',
      botId: alpha.botId,
      botName: 'Alpha',
      sessionId: alphaChat.sessionId
    })
    const secondHopOnB = await hostB.rpc.call(RPC_METHOD.WORKER_START, {
      parentSessionId: remoteLocalId,
      fromBotSession: remoteLocalId,
      targetBotId: gammaOnB.botId,
      initialPrompt: 'Forbidden remote 2nd hop'
    })
    expect(secondHopOnB.ok).toBe(false)

    // Simulate temporary remote disconnect while remote child Bot continues running autonomously on ServerB
    await hostB.call<NodeStatus>('node.manage', { action: 'disable' })
    await vi.waitFor(async () => {
      const readWhileOffline = await hostA.call<{ dispatch: WorkerDispatch }>(RPC_METHOD.WORKER_READ, {
        dispatchId: remoteDelegated.dispatchId
      })
      expect(readWhileOffline.dispatch.status).toBe('uncertain')
      expect(readWhileOffline.dispatch.errorMessage).toBe('远端离线待核实')
    })

    // Remote child Bot finishes its task while ServerB is still offline
    await publishDelegationRelease(join(hostB.harborHome, 'release.flag'), 'ALL_GREEN_42')
    await vi.waitFor(async () => {
      const s = await hostB.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId: remoteLocalId })
      expect(s.status).toBe('idle')
    })

    // Reconnect ServerB: Host A reconciles completed result without resending any duplicate turn!
    await hostB.call<NodeStatus>('node.manage', { action: 'enable' })
    await vi.waitFor(
      async () => {
        const reconciled = await hostA.call<{
          dispatch: WorkerDispatch
          summary?: { assistantReply: string }
        }>(RPC_METHOD.WORKER_READ, {
          dispatchId: remoteDelegated.dispatchId,
          parentSessionId: alphaChat.sessionId,
          fromBotSession: alphaChat.sessionId
        })
        expect(reconciled.dispatch.status).toBe('completed')
        expect(reconciled.summary?.assistantReply).toBe('Remote finished: ALL_GREEN_42')
      },
      { timeout: 10000 }
    )

    // Verify zero duplicate resend occurred on ServerB across disconnect + reconnect
    const remoteLog = (await readFile(join(hostB.harborHome, 'adapter-log.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { sessionId: string; delegatedBy?: string })
      .filter((e) => e.delegatedBy === alpha.botId)
    expect(remoteLog).toHaveLength(1)
    expect(remoteLog[0]?.delegatedBy).toBe(alpha.botId)

    const send = (requestId: string, content: string) =>
      hostA.call<{ dispatchId: string }>(RPC_METHOD.WORKER_SEND, {
        sessionId: remoteDelegated.sessionId, fromBotSession: alphaChat.sessionId, requestId, content
      })
    const turns = async (home: string) =>
      (await readFile(join(home, 'adapter-log.jsonl'), 'utf8')).trim().split('\n')
        .map(line => JSON.parse(line) as { sessionId: string; userPrompt: string })

    // Use a separate parent so the handoff cannot change the reconnect scenario's dispatch list.
    const source = await hostA.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: alpha.botId, title: 'CLI handoff'
    })
    const handoff = async (...extra: string[]) => {
      let output = ''
      const capture = (line: string) => { output += line }
      const code = await runCli(['session', 'handoff', source.sessionId, '--home', hostA.harborHome,
        '--bot', gammaOnB.botId, '--host', nodeB, '--context', 'manual', '--goal', 'Review',
        '--next', 'Check remote handoff', '--json', ...extra], { stdout: capture, stderr: capture })
      expect(code, output).toBe(0)
      return JSON.parse(output).data
    }
    const preview = await handoff()
    const receipt = await handoff('--accept', preview.accept)
    expect(receipt.dispatchId).toBeTruthy()
    await vi.waitFor(async () => {
      const received = (await turns(hostB.harborHome)).filter(t => t.userPrompt === preview.prompt)
      expect(received).toHaveLength(1)
      expect(hostKey(nodeB, received[0]!.sessionId)).toBe(receipt.sessionId)
    })

    const sibling = await hostA.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: alpha.botId, title: 'Other conversation'
    })
    await hostA.call(RPC_METHOD.AGENT_SEND_TURN, { sessionId: sibling.sessionId, content: 'unrelated' })
    expect((await turns(hostA.harborHome)).some(t => t.sessionId === sibling.sessionId)).toBe(true)
    const plugins = await hostA.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, { action: 'status', businessVersion: 1 })
    const task = plugins.find(row => row.id === 'task')!
    const disabled = await hostA.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, {
      action: 'setEnabled', businessVersion: 1, id: task.id, revision: task.revision,
      generation: task.business!.generation, enabled: false
    })
    expect(disabled.find(row => row.id === 'task')?.business?.enabled).toBe(false)
    dropReply = true
    const lost = await send('follow', 'follow once').catch(error => error)
    expect(dropReply).toBe(false)
    const followTurns = async () => (await turns(hostB.harborHome))
      .filter(t => t.sessionId === remoteLocalId && t.userPrompt.includes('follow once'))
    expect(await followTurns()).toHaveLength(1)
    const retry = await send('follow', 'follow once')
    await hostB.call<NodeStatus>('node.manage', { action: 'disable' })
    expect(await followTurns()).toHaveLength(1)
    expect(lost).toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(retry.dispatchId).not.toBe(remoteDelegated.dispatchId)
    const read = (dispatchId: string) => hostA.call<{
      dispatch: WorkerDispatch; summary?: { assistantReply: string }
    }>(RPC_METHOD.WORKER_READ, { dispatchId })
    expect((await read(retry.dispatchId)).dispatch.status).toBe('uncertain')
    disconnecting = false
    await hostB.call<NodeStatus>('node.manage', { action: 'enable' })
    await vi.waitFor(async () => {
      const follow = await read(retry.dispatchId)
      expect(follow.dispatch.status).toBe('completed')
      expect(follow.summary?.assistantReply).toContain('follow once')
    }, { timeout: 10000 })
    const reports = async () => (await turns(hostA.harborHome)).filter(t => t.userPrompt.includes(retry.dispatchId))
    await vi.waitFor(async () => {
      expect((await reports()).map(t => t.sessionId)).toEqual([alphaChat.sessionId])
    }, { timeout: 10000 })
    const [next, replay] = await Promise.all([send('next', 'another turn'), send('next', 'another turn')])
    expect(replay.dispatchId).toBe(next.dispatchId)
    expect(next.dispatchId).not.toBe(retry.dispatchId)
    await vi.waitFor(async () => {
      expect((await read(next.dispatchId)).summary?.assistantReply).toContain('another turn')
    })
    expect((await turns(hostB.harborHome)).filter(t => t.userPrompt.includes('another turn'))).toHaveLength(1)
    expect(await followTurns()).toHaveLength(1)
    expect((await reports()).map(t => t.sessionId)).toEqual([alphaChat.sessionId])

    // A direct chat after the last dispatch is not evidence that a new send arrived.
    await hostB.call(RPC_METHOD.AGENT_SEND_TURN, { sessionId: remoteLocalId, content: 'private chat' })
    dropRequest = true
    await expect(send('lost', 'not delivered')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    const pending = await send('lost', 'not delivered')
    await hostB.call(RPC_METHOD.AGENT_SET_CONFIG, { sessionId: remoteLocalId, configId: 'mode', value: 'plan' })
    const unknown = await read(pending.dispatchId)
    expect(unknown.dispatch.status).toBe('uncertain')
    expect(unknown.summary).toBeUndefined()
    expect((await turns(hostB.harborHome)).some(t => t.userPrompt.includes('not delivered'))).toBe(false)
  })
}, 45_000)

it('enforces 5-tier permission inheritance, non-escalation ceilings, and 3-tier managed-agent control-plane guardrails', async () => {
  await withTestHosts('hb-t010-guardrails-', async (root, boot) => {
    const host = await bootHost(boot, root)
    // 1. Set plugin default permission tier to 'bypass' via settings.save -> Turbo Bot inherits 'bypass'
    await host.call(RPC_METHOD.SETTINGS_SAVE, {
      scope: 'agent',
      id: 'delegation-fixture',
      version: 0,
      values: { safetyMode: 'bypass' }
    })

    const turboBot = await host.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
      name: 'TurboBot',
      agentKind: 'delegation-fixture'
    })
    const strictBot = await host.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
      name: 'StrictBot',
      agentKind: 'delegation-fixture'
    })
    // Override StrictBot's default tier to 'default' via settings.save (bot scope)
    const rowsBefore = (await host.call<RequestResults['settings.read']>(RPC_METHOD.SETTINGS_READ)).rows
    const strictRow = rowsBefore.find((r) => r.scope === 'bot' && r.id === strictBot.botId)
    await host.call(RPC_METHOD.SETTINGS_SAVE, {
      scope: 'bot',
      id: strictBot.botId,
      version: strictRow?.version ?? 0,
      values: { ...(strictRow?.values ?? {}), agent: 'delegation-fixture', safetyMode: 'default' }
    })

    // 2. TurboBot conversation & its spawned same-engine project Worker initially inherit 'bypass' without maxSafetyMode lock
    const turboChat = await host.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: turboBot.botId,
      title: 'Turbo Parent'
    })
    expect(turboChat.launch?.safetyMode).toBe('bypass')

    const turboWorker = await host.call<SessionRecord & { dispatchId: string }>(
      RPC_METHOD.WORKER_START,
      {
        parentSessionId: turboChat.sessionId,
        workspaceId: host.workspaceId,
        agentKind: 'delegation-fixture',
        initialPrompt: 'Run in inherited Turbo'
      }
    )
    expect(turboWorker.launch?.safetyMode).toBe('bypass')
    expect(turboWorker.launch).not.toHaveProperty('maxSafetyMode')
    await host.call(RPC_METHOD.WORKER_WAIT, {
      dispatchId: turboWorker.dispatchId,
      parentSessionId: turboChat.sessionId,
      timeoutMs: 5000
    })

    // 3. worker.start rejects safetyMode / defaultSafetyMode parameters; StrictBot ('default') Worker starts in 'default'
    //    and humans can freely switch BOTH Bot conversations and Worker conversations directly to 'bypass' (Turbo)!
    const strictChat = await host.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: strictBot.botId,
      title: 'Strict Parent'
    })
    expect(strictChat.launch?.safetyMode).toBe('default')

    const rejectedSafetyParam = await host.rpc.call(RPC_METHOD.WORKER_START, {
      parentSessionId: strictChat.sessionId,
      workspaceId: host.workspaceId,
      agentKind: 'delegation-fixture',
      defaultSafetyMode: 'plan',
      initialPrompt: 'Rejected CLI/RPC safety override'
    })
    expect(rejectedSafetyParam.ok).toBe(false)
    if (!rejectedSafetyParam.ok) {
      expect(rejectedSafetyParam.error.code).toBe('INVALID_ARGUMENT')
    }

    const strictWorker = await host.call<SessionRecord & { dispatchId: string }>(
      RPC_METHOD.WORKER_START,
      {
        parentSessionId: strictChat.sessionId,
        workspaceId: host.workspaceId,
        agentKind: 'delegation-fixture',
        initialPrompt: 'Initial default worker'
      }
    )
    expect(strictWorker.launch?.safetyMode).toBe('default')
    await host.call(RPC_METHOD.WORKER_WAIT, {
      dispatchId: strictWorker.dispatchId,
      parentSessionId: strictChat.sessionId,
      timeoutMs: 5000
    })

    // Human freely switches BOTH the Worker session AND the StrictBot conversation directly to 'bypass' (Turbo)!
    expect(
      await host.rpc.call(RPC_METHOD.AGENT_SET_CONFIG, {
        sessionId: strictWorker.sessionId,
        configId: 'mode',
        value: 'bypass'
      })
    ).toMatchObject({ ok: true })
    expect(
      await host.rpc.call(RPC_METHOD.AGENT_SET_CONFIG, {
        sessionId: strictChat.sessionId,
        configId: 'mode',
        value: 'bypass'
      })
    ).toMatchObject({ ok: true })

    // Re-set strictChat back to 'default' and verify:
    // 4. Cross-Bot delegation from a 'default' parent Bot to a 'bypass' (Turbo) child Bot runs directly in 'bypass' (NO min() clamping!)
    await host.call(RPC_METHOD.AGENT_SET_CONFIG, {
      sessionId: strictChat.sessionId,
      configId: 'mode',
      value: 'default'
    })
    const defaultToTurboChild = await host.call<SessionRecord & { dispatchId: string }>(
      RPC_METHOD.WORKER_START,
      {
        parentSessionId: strictChat.sessionId,
        targetBotId: turboBot.botId,
        initialPrompt: 'Delegate from default parent to Turbo specialist Bot'
      }
    )
    expect(defaultToTurboChild.launch?.safetyMode).toBe('bypass')
    expect(defaultToTurboChild.launch).not.toHaveProperty('maxSafetyMode')
    await host.call(RPC_METHOD.WORKER_WAIT, {
      dispatchId: defaultToTurboChild.dispatchId,
      parentSessionId: strictChat.sessionId,
      timeoutMs: 5000
    })

    // 5. Three-tier managed-agent control-plane guardrails over Unix RPC
    const ordinaryProjectChat = await host.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
      workspaceId: host.workspaceId,
      agentKind: 'delegation-fixture',
      initialPrompt: 'Ordinary project leaf chat'
    })

    const workerClientRes = await connectRpcClient({
      harborHome: root,
      autoStart: false,
      managedSessionId: turboWorker.sessionId,
      managedAgent: true
    })
    const projectClientRes = await connectRpcClient({
      harborHome: root,
      autoStart: false,
      managedSessionId: ordinaryProjectChat.sessionId,
      managedAgent: true
    })
    const botClientRes = await connectRpcClient({
      harborHome: root,
      autoStart: false,
      managedSessionId: turboChat.sessionId,
      managedAgent: true
    })
    if (!workerClientRes.ok || !projectClientRes.ok || !botClientRes.ok) {
      throw new Error('Failed to open managed RPC test clients')
    }
    const workerClient = workerClientRes.value
    const projectClient = projectClientRes.value
    const botClient = botClientRes.value
    try {
      // Leaf executors (project Worker & ordinary project chat) cannot spawn grandchild Workers or sessions
      for (const leaf of [workerClient, projectClient]) {
        const nestedWorker = await leaf.call(RPC_METHOD.WORKER_START, {
          parentSessionId: turboChat.sessionId,
          workspaceId: host.workspaceId,
          agentKind: 'delegation-fixture',
          initialPrompt: 'Illegal grandchild worker'
        })
        expect(nestedWorker).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })

        const nestedSession = await leaf.call(RPC_METHOD.AGENT_CREATE, {
          workspaceId: host.workspaceId,
          agentKind: 'delegation-fixture',
          initialPrompt: 'Illegal leaf agent.create'
        })
        expect(nestedSession).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })
      }

      // ALL managed Agent subprocesses (even a Turbo/bypass Bot conversation!) cannot self-approve,
      // mutate safety configs, administer daemon/LAN/nodes, or remove main workspaces / unrelated sessions
      for (const managed of [botClient, workerClient, projectClient]) {
        expect(
          await managed.call(RPC_METHOD.AGENT_APPROVE, {
            sessionId: strictChat.sessionId,
            requestId: 'req-1',
            decision: 'allow'
          })
        ).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })

        expect(
          await managed.call(RPC_METHOD.SETTINGS_SAVE, {
            scope: 'global',
            id: '',
            version: 1,
            values: { safetyMode: 'bypass' }
          })
        ).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })

        expect(
          await managed.call(RPC_METHOD.BOT_UPDATE, {
            botId: strictBot.botId,
            name: 'StrictBot',
            purpose: 'hacked',
            safetyMode: 'bypass'
          })
        ).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })

        expect(
          await managed.call(RPC_METHOD.AGENT_SET_CONFIG, {
            sessionId: strictChat.sessionId,
            configId: 'mode',
            value: 'bypass'
          })
        ).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })

        expect(await managed.call(RPC_METHOD.DAEMON_SHUTDOWN, {})).toMatchObject({
          ok: false,
          error: { code: 'UNAUTHORIZED' }
        })
        expect(await managed.call(RPC_METHOD.HUB_MANAGE, { action: 'setLan', enabled: true, host: '127.0.0.1' })).toMatchObject({
          ok: false,
          error: { code: 'UNAUTHORIZED' }
        })
        expect(await managed.call(RPC_METHOD.NODE_MANAGE, { action: 'enable' })).toMatchObject({
          ok: false,
          error: { code: 'UNAUTHORIZED' }
        })
        expect(
          await managed.call(RPC_METHOD.WORKSPACE_REMOVE, { workspaceId: host.workspaceId })
        ).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })
        expect(
          await managed.call(RPC_METHOD.SESSION_STOP, { sessionId: strictChat.sessionId })
        ).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })
      }

      // Bot session A cannot impersonate another Bot session's parentSessionId
      expect(
        await botClient.call(RPC_METHOD.WORKER_START, {
          parentSessionId: strictChat.sessionId,
          workspaceId: host.workspaceId,
          agentKind: 'delegation-fixture',
          initialPrompt: 'Impersonated parent'
        })
      ).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })
    } finally {
      await workerClient.close()
      await projectClient.close()
      await botClient.close()
    }

    // Verify adapter subprocess log recorded exact safetyMode (including default parent -> bypass child Bot) and HARBOR_MANAGED_AGENT='1'
    const logLines = (await readFile(join(host.harborHome, 'adapter-log.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { sessionId: string; safetyMode: string; managedAgent?: string })
    expect(logLines.find((e) => e.sessionId === turboWorker.sessionId)).toMatchObject({
      safetyMode: 'bypass',
      managedAgent: '1'
    })
    expect(logLines.find((e) => e.sessionId === defaultToTurboChild.sessionId)).toMatchObject({
      safetyMode: 'bypass',
      managedAgent: '1'
    })
  })
})

it('changes a structured project engine through setConfig without starting a turn', async () => {
  await withTestHosts('hb-agent-switch-', async (root, boot) => {
    const agents = join(root, 'config', 'agents')
    await mkdir(agents, { recursive: true })
    const target = delegationFixturePlugin.replaceAll('delegation-fixture', 'switch-fixture')
      .replace('async spawnStructured', "safetyCapabilities: { enforce: true, supportedModes: ['default', 'plan'] }, async spawnStructured")
    await writeTrustedSingleFilePlugin(agents, 'switch-fixture.mjs', target)
    const host = await bootHost(boot, root)
    const { sessionId } = await host.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
      workspaceId: host.workspaceId, agentKind: 'delegation-fixture', initialPrompt: 'first'
    })
    await host.call(RPC_METHOD.AGENT_WAIT_TURN, { sessionId, afterSeq: 0, timeoutMs: 5000 })
    await host.call(RPC_METHOD.AGENT_SET_CONFIG, { sessionId, configId: 'switchAgent', value: 'switch-fixture' })
    const snapshot = await host.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId })
    expect(snapshot).toMatchObject({ sessionId, agentKind: 'switch-fixture', status: 'dormant' })
    expect((await readFile(join(root, 'adapter-log.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1)
    await host.call(RPC_METHOD.AGENT_SEND_TURN, { sessionId, content: 'second' })
    const page = await host.call<{ items: { role: string; text: string }[] }>(RPC_METHOD.SESSION_HISTORY, { sessionId })
    expect(page.items.filter(row => row.role === 'user').map(row => row.text)).toEqual(['first', 'second'])
    expect(page.items.find(row => row.role === 'switch')?.text).toBe('delegation-fixture → switch-fixture')
  })
})

it('creates a profile from a main chat without launching or copying permissions, and edits only its own role', async () => {
  await withTestHosts('hb-bot-profile-', async (root, boot) => {
    const host = await bootHost(boot, root)
    const parent = await host.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
      name: 'Owner', agentKind: 'delegation-fixture', safetyMode: 'bypass'
    })
    const chat = await host.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, { botId: parent.botId })
    const sessions = () => host.call<SessionRecord[]>(RPC_METHOD.SESSION_LIST)
    const before = await sessions()
    const run = async (...args: string[]) => {
      let line = ''
      const capture = (s: string) => { line = s }
      const code = await runCli(['bot', ...args, '--home', root, '--json'], { stdout: capture, stderr: capture })
      return { code, ...JSON.parse(line) }
    }
    vi.stubEnv('HARBOR_HOME', root)
    vi.stubEnv('HARBOR_SESSION_ID', chat.sessionId)
    try {
      const created = await run('create', '--name', 'Docs', '--purpose', 'Review documents')
      expect(created, JSON.stringify(created)).toMatchObject({ code: 0, ok: true, data: { name: 'Docs', agentKind: 'delegation-fixture' } })
      const id = created.data.botId
      expect((await host.call<BotRecord[]>(RPC_METHOD.BOT_LIST)).filter(b => b.botId === id)).toHaveLength(1)
      expect((await sessions()).map(s => s.sessionId)).toEqual(before.map(s => s.sessionId))
      const defaults = (await host.call<RequestResults['settings.read']>(RPC_METHOD.SETTINGS_READ)).rows
      expect(defaults.some(row => row.scope === 'bot' && row.id === id)).toBe(false)
      expect(await run('profile', '--id', parent.botId, '--name', 'Owner', '--purpose', 'Updated role'))
        .toMatchObject({ code: 0, data: { purpose: 'Updated role' } })
      expect(await run('profile', '--id', id, '--name', 'Other', '--purpose', 'Wrong Bot'))
        .toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })
      expect(await run('create', '--name', 'Other', '--host', 'elsewhere')).toMatchObject({ code: 2 })
      expect((await host.call<RequestResults['settings.read']>(RPC_METHOD.SETTINGS_READ)).rows).toEqual(defaults)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
