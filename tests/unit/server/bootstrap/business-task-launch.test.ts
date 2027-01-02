import { DatabaseSync } from 'node:sqlite'
import { DelegateStartRejected } from '../../../../server/nodes/index.js'
import { remoteTaskLaunch } from '../../../../server/bootstrap/internal/business-plugins.js'
import { NodeDelegateResult } from '@harbor/contracts'
import { RPC_METHOD } from '@harbor/contracts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ok, type SessionRecord } from '@harbor/contracts'
import { createEventBus, createTaskService, createWorkerService, type IAgentSupervisor } from '@harbor/core'
import type { IPtyRuntime, IWorkspaceService } from '@harbor/contracts'
import type { ISessionService } from '@harbor/core'
import { createRpcDispatcher, type DispatcherConnection } from '../../../../server/rpc-dispatcher/index.js'
import { nodeResources } from '../../../../server/bootstrap/internal/node-resources.js'
import { createBusinessPlugins, type TaskBotLauncher } from '../../../../server/bootstrap/internal/business-plugins.js'

import { fixture } from './business-fixture.js'

it('does not count a conversation waiting for approval as a launch in progress', async () => {
  let finish!: () => void
  const approval = new Promise<void>(resolve => { finish = resolve })
  const kickoff = vi.fn(async () => {
    await approval
    return ok(undefined)
  })
  const { host, tasks } = fixture(['task', 'bot'], {
    maxRunning: 1,
    hasBot: () => true,
    isSessionRunning: () => false,
    startConversation: async (_, title) => ({ sessionId: title, kickoff })
  })
  for (const title of ['first', 'next']) {
    const created = tasks.command({ action: 'create', fields: { title, assigneeBotId: 'bot' } })
    tasks.command({ action: 'start', id: created.id })
  }
  host.tick()
  await vi.waitFor(() => expect(kickoff).toHaveBeenCalledTimes(1))
  host.tick()
  await vi.waitFor(() => expect(kickoff).toHaveBeenCalledTimes(2))
  finish()
})

it('passes full structured prompt context with upstream previews and cleans up orphan sessions on link race', async () => {
  const capturedPrompts: string[] = []
  let releaseStart!: () => void
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const cleanupSession = vi.fn()
  const kickoff = vi.fn(async () => ok(undefined))

  const { host, tasks } = fixture(['task', 'bot'], {
    hasBot: () => true,
    isSessionRunning: () => false,
    readSessionPreview: (sid) => (sid === 'dep-sess' ? 'Spec verified and merged.' : undefined),
    cleanupSession,
    startConversation: async (_botId, title, prompt) => {
      capturedPrompts.push(prompt)
      if (title === 'Race task') {
        await startGate
        return { sessionId: 'orphan-sess', kickoff }
      }
      return { sessionId: 'ok-sess', kickoff }
    }
  })

  const dep = tasks.command({
    action: 'create',
    fields: { title: 'Prepare API spec', sessionIds: ['dep-sess'] }
  })
  tasks.command({ action: 'complete', id: dep.id, note: 'OpenAPI v3 ready' })

  const main = tasks.command({
    action: 'create',
    fields: {
      title: 'Implement client',
      description: 'Generate typed SDK',
      assigneeBotId: 'bot_1',
      depends: [dep.id]
    }
  })
  tasks.command({ action: 'comment', id: main.id, note: 'Keep bundle small' })
  tasks.command({ action: 'start', id: main.id })
  host.tick()

  await vi.waitFor(() => expect(capturedPrompts).toHaveLength(1))
  expect(capturedPrompts[0]).toContain('# Implement client')
  expect(capturedPrompts[0]).toContain('## 任务描述\n\nGenerate typed SDK')
  expect(capturedPrompts[0]).toContain('## 补充备注\n\n- Keep bundle small')
  expect(capturedPrompts[0]).toContain('Prepare API spec — OpenAPI v3 ready')
  expect(capturedPrompts[0]).toContain('关联会话摘要：Spec verified and merged.')
  expect(capturedPrompts[0]).not.toContain(main.id)

  // Race: task is backlogged while startConversation is in-flight -> linkSession returns undefined -> cleanupSession runs and kickoff does NOT
  const raced = tasks.command({
    action: 'create',
    fields: { title: 'Race task', assigneeBotId: 'bot_1' }
  })
  tasks.command({ action: 'start', id: raced.id })
  host.tick()
  tasks.command({ action: 'backlog', id: raced.id })
  releaseStart()
  await vi.waitFor(() => expect(cleanupSession).toHaveBeenCalledWith('orphan-sess'))
  expect(kickoff).toHaveBeenCalledTimes(1)
})

it('inherits remote Bot permissions and records launchFailed to stop silent retries on error', async () => {
  const remoteHost = 'a'.repeat(64)
  const startRemoteConversation = vi
    .fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>()
    .mockRejectedValueOnce(new DelegateStartRejected('remote bot unavailable'))
    .mockResolvedValueOnce({ sessionId: 'remote-sess-1', hostName: 'BuildBox' })

  const { host, tasks } = fixture(['task'], {
    localNodeId: () => 'b'.repeat(64),
    isLedgerPeer: () => false,
    isPeerOnline: () => true,
    peerName: () => 'BuildBox',
    hasBot: () => false,
    isSessionRunning: () => false,
    startConversation: async () => null,
    startRemoteConversation
  })

  const task = tasks.command({
    action: 'create',
    fields: {
      title: 'Remote audit',
      assigneeBotId: `@${remoteHost}/bot_remote`,
    }
  })
  tasks.command({ action: 'start', id: task.id })
  host.tick()

  await vi.waitFor(() =>
    expect(tasks.list()[0]).toMatchObject({
      status: 'todo',
      launchError: expect.stringContaining('remote bot unavailable')
    })
  )
  expect(startRemoteConversation).toHaveBeenCalledTimes(1)
  expect(startRemoteConversation).toHaveBeenCalledWith(
    remoteHost,
    'bot_remote',
    expect.stringMatching(/^sess_task_/),
    'Remote audit',
    'Remote audit',
    undefined
  )

  // Subsequent ticks must NOT keep hammering the remote host while launchError is set
  host.tick()
  expect(startRemoteConversation).toHaveBeenCalledTimes(1)

  const retry = tasks.command({ action: 'reopen', id: task.id })
  host.tick()
  await vi.waitFor(() =>
    expect(tasks.list()[0]).toMatchObject({
      status: 'in_progress',
      sessionId: `@${remoteHost}/remote-sess-1`
    })
  )
  expect(startRemoteConversation).toHaveBeenCalledTimes(2)
  expect(startRemoteConversation.mock.calls.map(call => call[2])).toEqual([
    `sess_task_${task.id}`, `sess_task_${task.id}_${retry.activeLaunchId}`
  ])
})

it.each([false, true])('only probes a journaled retry after switching to ledger sync (legacy=%s)', async legacy => {
  const peer = 'a'.repeat(64)
  const bot = `@${peer}/B`
  const startRemoteConversation = vi.fn(async () => null)
  const probeRemoteConversation = vi.fn(async (_host: string, _bot: string, sessionId: string) => ({ sessionId }))
  const { tasks, host } = fixture(['task'], {
    localNodeId: () => 'b'.repeat(64), isLedgerPeer: () => true, isPeerOnline: () => true,
    hasBot: () => false, isSessionRunning: () => false, startConversation: async () => null,
    startRemoteConversation, probeRemoteConversation
  })
  const { id } = tasks.command({ action: 'create', fields: { title: 'Retry', assigneeBotId: bot } })
  const started = tasks.command({ action: 'start', id })
  tasks.launchFailed(id, `@${peer}/sess_task_${id}`, 'rejected', started.activeLaunchId)
  const retry = tasks.command({ action: 'reopen', id })
  const reserved = legacy ? `sess_task_${id}` : `sess_task_${id}_${retry.activeLaunchId}`
  const qualified = `@${peer}/${reserved}`
  tasks.reserveRemoteLaunch(id, retry.activeLaunchId!, bot, qualified)
  host.tick()
  await vi.waitFor(() => expect(tasks.list()[0]?.sessionId).toBe(qualified))
  host.tick()
  expect(probeRemoteConversation).toHaveBeenCalledExactlyOnceWith(peer, 'B', reserved)
  expect(startRemoteConversation).not.toHaveBeenCalled()
})

it('permits ledger reads and unscheduled drafts without unrelated write access', async () => {
  const { host, tasks, workers, bots, eventBus } = fixture(['task', 'bot'])
  const rpc = createRpcDispatcher({
    tasks,
    workers,
    eventBus,
    botService: bots,
    agentSupervisor: {} as IAgentSupervisor,
    workspaceService: { list: () => [] } as unknown as IWorkspaceService,
    sessionService: {
      listSessions: () => [],
      getSession: (id: string) =>
        id === 'bot-sess'
          ? ({ sessionId: 'bot-sess', botId: 'bot_1', management: 'active' } as SessionRecord)
          : undefined
    } as unknown as ISessionService,
    admitBusiness: host.admit,
    ptyRuntime: { onData: () => () => {} } as unknown as IPtyRuntime,
    getMetadata: () => {
      throw Error('Unexpected metadata request')
    },
    onShutdown: () => {}
  })
  onTestFinished(() => rpc.dispose())

  const managedConn: DispatcherConnection = {
    id: 'managed-cli',
    transport: 'unix',
    clientKind: 'cli',
    managedAgent: true,
    managedSessionId: 'bot-sess',
    capabilities: [],
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close() {}
  }
  rpc.handler.onConnect(managedConn)

  const unbound = tasks.command({ action: 'create', fields: { title: 'Personal unbound task' } })

  const listRes = await rpc.handler.onRpcRequest(managedConn, {
    id: 't1',
    method: RPC_METHOD.TASK_LIST,
    params: {}
  })
  expect(listRes.error).toBeUndefined()
  expect(listRes.result).toMatchObject([{ id: unbound.id }])

  const scheduledCreateRes = await rpc.handler.onRpcRequest(managedConn, {
    id: 't2',
    method: RPC_METHOD.TASK_CHANGE,
    params: { action: 'create', fields: { title: 'Unauthorized scheduled bot task' }, at: Date.now() + 60_000 }
  })
  expect(scheduledCreateRes.error?.code).toBe('UNAUTHORIZED')

  const draftCreateRes = await rpc.handler.onRpcRequest(managedConn, {
    id: 't2b',
    method: RPC_METHOD.TASK_CHANGE,
    params: { action: 'create', fields: { title: 'Bot draft todo' } }
  })
  expect(draftCreateRes.error).toBeUndefined()
  expect(draftCreateRes.result).toMatchObject({
    title: 'Bot draft todo',
    status: 'todo',
    author: 'session:bot-sess'
  })

  const touchUnbound = await rpc.handler.onRpcRequest(managedConn, {
    id: 't3',
    method: RPC_METHOD.TASK_CHANGE,
    params: { action: 'comment', id: unbound.id, note: 'Should be denied' }
  })
  expect(touchUnbound.error?.code).toBe('UNAUTHORIZED')

  const syncLogRes = await rpc.handler.onRpcRequest(managedConn, {
    id: 't4',
    method: RPC_METHOD.TASK_SYNC_LOG,
    params: {}
  })
  expect(syncLogRes.error?.code).toBe('UNAUTHORIZED')
  expect(tasks.list()).toHaveLength(2)
})

it.each([['active', false], ['archived', false], ['active', true]] as const)(
  'reopens the source journal and only probes a lost start reply (%s, reassigned=%s)', async (management, legacy) => {
  const hostId = 'a'.repeat(64)
  const caller = { nodeId: 'b'.repeat(64) }
  let child: SessionRecord | undefined
  const createStructuredAgent = vi.fn(async ({ reservedSessionId, delegatedFrom }) => {
    child = { sessionId: reservedSessionId, botId: 'B', title: 'Audit', delegatedFrom,
      management, status: 'waiting_input' } as SessionRecord
    return { ok: true, value: child }
  })
  const target = nodeResources({
    available: (id: string) => id === 'bot',
    botService: { get: () => ({ botId: 'B', agentKind: 'codex' }) },
    sessionService: { getSession: () => child },
    agentSupervisor: { createStructuredAgent, readLatestSummary: () => ({ ok: false }) }
  } as unknown as Parameters<typeof nodeResources>[0])
  const startRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>(
    async (_, botId, reservedSessionId, title, prompt) => {
      await target({ op: 'delegate', action: 'start', botId, reservedSessionId, title, prompt,
        origin: { botId: 'harbor-task', sessionId: reservedSessionId } }, caller)
      throw Error('connection lost after create')
    })
  const probeRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['probeRemoteConversation']>>(
    async (_, botId, sessionId) => {
      const result = NodeDelegateResult.parse(await target({ op: 'delegate', action: 'status',
        botId, sessionId, afterSeq: 0, origin: { botId: 'harbor-task', sessionId } }, caller))
      return remoteTaskLaunch(result, sessionId, botId)
    })
  const launcher: TaskBotLauncher = {
    localNodeId: () => caller.nodeId, isPeerOnline: () => true, hasBot: () => false,
    isSessionRunning: () => false, startConversation: async () => null,
    startRemoteConversation, probeRemoteConversation
  }
  const dir = mkdtempSync(join(tmpdir(), 'hb-source-'))
  if (legacy) {
    const raw = new DatabaseSync(join(dir, 'state.db'))
    raw.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
    raw.prepare('INSERT INTO tasks(data) VALUES(?)').run(JSON.stringify({
      title: 'Audit', status: 'todo', assigneeBotId: 'old', nativeLaunchMode: { agent: 'custom', value: 'review' }
    }))
    raw.close()
  }
  const source = fixture(['task'], launcher, dir)
  const fields = { title: 'Audit', assigneeBotId: `@${hostId}/B` }
  const task = legacy
    ? source.tasks.command({ action: 'edit', id: source.tasks.list()[0]!.id, fields })
    : source.tasks.command({ action: 'create', fields })
  expect(task.nativeLaunchMode).toBeUndefined()
  source.tasks.command({ action: 'start', id: task.id })
  source.host.tick()
  await vi.waitFor(() => expect(createStructuredAgent).toHaveBeenCalledOnce())
  await new Promise(resolve => setImmediate(resolve))
  expect(source.tasks.list()[0]?.status).toBe('in_progress')
  source.shutdown()
  // A transient miss after restart is not evidence that the original request failed.
  probeRemoteConversation.mockResolvedValueOnce(null)
  const uncertain = fixture(['task'], launcher, source.dir)
  uncertain.host.tick()
  await new Promise(resolve => setImmediate(resolve))
  uncertain.host.tick()
  expect(probeRemoteConversation).toHaveBeenCalledOnce()
  expect(uncertain.tasks.list()[0]).toMatchObject({ status: 'in_progress' })
  uncertain.shutdown()
  const restored = fixture(['task'], launcher, source.dir)
  restored.host.tick()
  const sid = `@${hostId}/${child!.sessionId}`
  await vi.waitFor(() => expect(restored.tasks.list()[0]).toMatchObject({
    status: 'in_progress', sessionId: sid,
    sessionRefs: { [sid]: { lastState: management === 'archived' ? 'exited' : 'waiting_input' } }
  }))
  restored.host.tick()
  expect(startRemoteConversation).toHaveBeenCalledOnce()
  expect(startRemoteConversation.mock.calls[0]?.[5]).toBeUndefined()
  expect(createStructuredAgent).toHaveBeenCalledOnce()
  expect(probeRemoteConversation).toHaveBeenCalledTimes(2)
})

it('keeps ambiguous legacy failures, missing sessions and mismatched identities unverified', () => {
  const old = NodeDelegateResult.parse({ sessionId: 's', botId: 'b', title: 't', beforeSeq: 0, status: 'failed' })
  expect(() => remoteTaskLaunch(old, 's', 'b')).toThrow()
  expect(() => remoteTaskLaunch({ ...old, sessionState: 'missing' }, 's', 'b')).toThrow()
  expect(() => remoteTaskLaunch({ ...old, status: 'running' }, 's', 'other')).toThrow()
  expect(remoteTaskLaunch({ ...old, sessionState: 'present' }, 's', 'b').lastState).toBe('error')
})

it('waits for local Bot capability and leaves ledger peer launches to the destination', async () => {
  const peer = 'a'.repeat(64)
  const startConversation = vi.fn(async () => ({ sessionId: 'local', kickoff: async () => ok(undefined) }))
  const startRemoteConversation = vi.fn(async () => null)
  const { tasks, host } = fixture(['task'], {
    localNodeId: () => 'b'.repeat(64), isLedgerPeer: id => id === peer, isPeerOnline: () => true,
    hasBot: () => true, isSessionRunning: () => false, startConversation, startRemoteConversation
  })
  for (const id of ['localBot', `@${peer}/remoteBot`]) {
    const task = tasks.command({ action: 'create', fields: { title: id, assigneeBotId: id } })
    tasks.command({ action: 'start', id: task.id })
  }
  host.tick()
  expect(startConversation).not.toHaveBeenCalled()
  host.setEnabled('bot', true)
  host.tick()
  await vi.waitFor(() => expect(tasks.list().some(task => task.sessionId === 'local')).toBe(true))
  expect(startConversation).toHaveBeenCalledOnce()
  expect(startRemoteConversation).not.toHaveBeenCalled()
})

it('uses per-run reservedSessionId for cross-host recurring runs so cycle 2 never collides with cycle 1', async () => {
  const peer = 'c'.repeat(64)
  let clock = Date.UTC(2026, 6, 1, 9, 0, 0)
  const reservedIds: string[] = []
  const startRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>(
    async (_hostId, _botId, reservedSessionId) => {
      reservedIds.push(reservedSessionId)
      return { sessionId: reservedSessionId, lastState: 'idle' }
    }
  )
  const dir = mkdtempSync(join(tmpdir(), 'harbor-rec-remote-'))
  const tasks = createTaskService(join(dir, 'tasks.db'), { nodeId: 'd'.repeat(64), now: () => clock })
  const eventBus = createEventBus()
  const workers = createWorkerService(join(dir, 'workers.db'), eventBus)
  const host = createBusinessPlugins(
    {
      tasks,
      workers,
      eventBus,
      hasLiveExecution: () => false,
      taskLauncher: {
        localNodeId: () => 'd'.repeat(64),
        isLedgerPeer: () => false,
        isPeerOnline: () => true,
        hasBot: () => false,
        isSessionRunning: () => false,
        startConversation: async () => null,
        startRemoteConversation
      },
      queue: {
        path: join(dir, 'queue.db'),
        storage: { readAgentHistory: () => ({ events: [], hasMore: false }) } as never,
        session: () => undefined,
        send: async () => ok(undefined)
      }
    },
    ['task']
  )
  onTestFinished(() => {
    host.close()
    tasks.close()
    workers.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const task = tasks.command({
    action: 'create',
    fields: { title: 'Remote nightly', assigneeBotId: `@${peer}/bot-r` },
    at: clock,
    recurrence: {
      mode: 'calendar',
      frequency: 'daily',
      interval: 1,
      timeOfDay: '09:00',
      timeZone: 'UTC',
      missedPolicy: 'catch_up_once'
    }
  })

  // Cycle 1
  host.tick()
  await vi.waitFor(() => expect(reservedIds).toHaveLength(1))
  await vi.waitFor(() => expect(tasks.list()[0]?.status).toBe('todo'))

  expect(startRemoteConversation).toHaveBeenCalledWith(peer, 'bot-r', reservedIds[0],
    expect.any(String), expect.any(String), { automated: true })
  // Cycle 2 on next day gets a distinct per-run reservedSessionId!
  clock += 24 * 3_600_000
  host.tick()
  await vi.waitFor(() => expect(reservedIds).toHaveLength(2))
  expect(reservedIds[0]).toBe(`sess_task_${task.id}_slot-2026-07-01T09-00`)
  expect(reservedIds[1]).toBe(`sess_task_${task.id}_slot-2026-07-02T09-00`)
  expect(reservedIds[0]).not.toBe(reservedIds[1])
})

it('clamps surrogate-straddling titles (single & recurring), oversized cross-host prompts, and long hostName snapshots', async () => {
  const { buildTaskSessionTitle } = await import('../../../../server/bootstrap/internal/business-plugins.js')
  const { NodeOperation, TaskSessionSnapshotSchema } = await import('@harbor/contracts')
  const hasLoneSurrogate = (s: string) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)

  const singleTitle = buildTaskSessionTitle({
    title: `${'门'.repeat(118)}🚀单次任务长标题测试后缀`,
    runs: undefined,
    schedule: undefined
  })
  expect(singleTitle.length).toBeLessThanOrEqual(120)
  expect(hasLoneSurrogate(singleTitle)).toBe(false)

  // Recurring suffix is 14 chars (" · MM-DD HH:mm"), maxBase = 106 -> straddle emoji at index 104..105
  const cycleTitle = buildTaskSessionTitle({
    title: `${'周'.repeat(104)}🚀周期任务长标题测试后缀`,
    activeCycleRunId: 'slot-1',
    runs: [{ runId: 'slot-1', triggeredAtMs: Date.UTC(2026, 11, 24, 9, 30), status: 'running' }],
    schedule: {
      at: Date.UTC(2026, 11, 24, 9, 30),
      recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '09:30', timeZone: 'UTC' }
    }
  })
  expect(cycleTitle.length).toBeLessThanOrEqual(120)
  expect(cycleTitle).toContain(' · 12-24 09:30')
  expect(hasLoneSurrogate(cycleTitle)).toBe(false)

  const peer = 'f'.repeat(64)
  let capturedCall: { title: string; prompt: string } | undefined
  const startRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>(
    async (_hostId, _botId, reservedSessionId, title, prompt) => {
      capturedCall = { title, prompt }
      // Verify the payload actually satisfies NodeOperation(op: 'delegate')!
      expect(
        NodeOperation.safeParse({
          op: 'delegate',
          action: 'start',
          reservedSessionId,
          botId: 'bot-r',
          title,
          prompt,
          origin: { botId: 'harbor-task', sessionId: reservedSessionId }
        }).success
      ).toBe(true)
      return {
        sessionId: reservedSessionId,
        hostName: '远端超长主机名称'.repeat(18),
        lastState: 'running'
      }
    }
  )

  const dir = mkdtempSync(join(tmpdir(), 'harbor-clamp-remote-'))
  const tasks = createTaskService(join(dir, 'tasks.db'), { nodeId: '1'.repeat(64) })
  const eventBus = createEventBus()
  const workers = createWorkerService(join(dir, 'workers.db'), eventBus)
  const host = createBusinessPlugins(
    {
      tasks,
      workers,
      eventBus,
      hasLiveExecution: () => false,
      taskLauncher: {
        localNodeId: () => '1'.repeat(64),
        isLedgerPeer: () => false,
        isPeerOnline: () => true,
        hasBot: () => false,
        isSessionRunning: () => false,
        startConversation: async () => null,
        startRemoteConversation
      },
      queue: {
        path: join(dir, 'queue.db'),
        storage: { readAgentHistory: () => ({ events: [], hasMore: false }) } as never,
        session: () => undefined,
        send: async () => ok(undefined)
      }
    },
    ['task']
  )
  onTestFinished(() => {
    host.close()
    tasks.close()
    workers.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const created = tasks.command({
    action: 'create',
    fields: {
      title: `打通生产门禁：Studio 改为消费统一契约包 ${'🚀门禁校验'.repeat(24)}`.slice(0, 156),
      description: '详细背景说明🚀'.repeat(1800),
      acceptance: '- [ ] 检查项🚀\n'.repeat(1100),
      assigneeBotId: `@${peer}/bot-r`
    }
  })
  tasks.command({ action: 'start', id: created.id, version: created.version })
  host.tick()

  await vi.waitFor(() => expect(capturedCall).toBeDefined())
  expect(capturedCall!.title.length).toBeLessThanOrEqual(120)
  expect(hasLoneSurrogate(capturedCall!.title)).toBe(false)
  expect(capturedCall!.prompt.length).toBeLessThanOrEqual(16_000)
  expect(hasLoneSurrogate(capturedCall!.prompt)).toBe(false)

  await vi.waitFor(() => {
    const row = tasks.list()[0]
    expect(row?.sessionIds?.length).toBe(1)
    const sid = row!.sessionIds![0]!
    const snap = row!.sessionRefs?.[sid]
    expect(snap).toBeDefined()
    expect(TaskSessionSnapshotSchema.safeParse(snap).success).toBe(true)
    expect(snap!.hostName!.length).toBeLessThanOrEqual(120)
  })
})

it('checks an already linked remote cycle without starting it again', async () => {
  const startRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>(
    async (_h, _b, sid) => ({ sessionId: sid, lastState: 'running' })
  )
  const probe = vi.fn(async (_host: string, _bot: string, sid: string) => ({
    sessionId: sid,
    lastState: 'idle' as const
  }))
  const { host, tasks } = fixture(['task', 'bot'], {
    localNodeId: () => 'b'.repeat(64),
    isLedgerPeer: () => false,
    isPeerOnline: () => true,
    hasBot: () => false,
    isSessionRunning: () => false,
    startConversation: async () => null,
    startRemoteConversation,
    probeRemoteConversation: probe
  })
  tasks.command({
    action: 'create',
    fields: { title: 'probe', assigneeBotId: '@' + 'a'.repeat(64) + '/B' },
    at: Date.now() - 1000,
    minutes: 60
  })
  host.tick()
  await vi.waitFor(() => expect(tasks.list()[0]?.launchSessionId).toBeTruthy())
  for (let i = 0; i < 4; i++) {
    host.tick()
    await new Promise((r) => setImmediate(r))
  }
  expect(startRemoteConversation).toHaveBeenCalledOnce()
  expect(probe).toHaveBeenCalledOnce()
  const done = tasks.list()[0]!
  expect(done.sessionRefs?.[done.launchSessionId!]?.lastState).toBe('idle')
  expect(tasks.list()[0]?.runs?.[0]?.status).toBe('done')
})
