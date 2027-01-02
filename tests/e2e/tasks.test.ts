import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { runCli } from '../../cli/entry/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { startHarborDaemon } from '../../server/index.js'
import { nativeEsmImport } from '../helpers/native-esm-import.js'
import {
  RPC_METHOD,
  type AgentEventEnvelope,
  type BotRecord,
  type SessionRecord,
  type TaskRecord
} from '../../contracts/index.js'
import { delegationFixturePlugin, publishDelegationRelease } from './delegation-fixture.js'
import { plugin, writeTrustedSingleFilePlugin } from './task-fixture.js'

it('manages the personal task kanban lifecycle through real CLI, daemon and persistent storage', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-t-'))
  const start = () => startHarborDaemon({ harborHome, wsPort: 0, wsHost: '127.0.0.1' })
  let daemon = await start()
  async function task(...args: string[]) {
    let line = ''
    const code = await runCli(['task', ...args, '--home', harborHome, '--json'], {
      stdout: (s) => (line = s),
      stderr: (s) => (line = s)
    })
    expect(code, line).toBe(0)
    return JSON.parse(line).data
  }
  try {
    const created = await task(
      'create',
      '--title',
      'Audit personal checklist',
      '--tags',
      'a,b',
      '--planned',
      '2031-01-01'
    )
    expect(created).toMatchObject({
      title: 'Audit personal checklist',
      tags: ['a', 'b'],
      planned: '2031-01-01',
      status: 'todo'
    })

    const started = await task('start', String(created.id))
    expect(started.status).toBe('in_progress')

    expect((await task('pause-task', created.id)).status).toBe('paused')
    expect((await task('list', '--status', 'paused'))[0].id).toBe(created.id)
    expect((await task('resume-task', created.id)).status).toBe('in_progress')
    expect((await task('submit-review', created.id)).status).toBe('pending_review')
    expect((await task('return-review', created.id)).status).toBe('in_progress')
    await task('submit-review', created.id)
    const commented = await task('comment', String(created.id), '--note', 'halfway through')
    expect(commented.history.at(-1)).toMatchObject({ action: 'comment', note: 'halfway through' })

    await daemon.shutdown()
    daemon = await start()

    expect((await task('list', '--status', 'pending_review'))[0].id).toBe(created.id)
    const stale = await runCli(
      ['task', 'complete', String(created.id), '--task-version', String(created.version), '--home', harborHome, '--json'],
      { stdout: () => {}, stderr: () => {} }
    )
    expect(stale).not.toBe(0)

    const completed = await task('complete', String(created.id), '--task-version', String(commented.version))
    expect(completed.status).toBe('done')

    const archived = await task('archive', String(created.id))
    expect(archived.archived).toBe(true)
    expect(await task('list')).toHaveLength(0)
    expect(await task('list', '--all')).toHaveLength(1)

    expect(await task('search', 'HALFWAY')).toMatchObject([{ id: created.id, archived: true }])
    expect(await task('list', '--query', 'no such note')).toEqual([])
    await task('delete', String(created.id), '--confirm')
    expect(await task('list', '--all')).toHaveLength(0)
  } finally {
    await daemon.shutdown()
    await rm(harborHome, { recursive: true, force: true })
  }
})

it('activates personal recurring tasks in-place via the daemon scheduler without Bot involvement', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-recur-'))
  const daemon = await startHarborDaemon({
    harborHome,
    wsPort: 0,
    wsHost: '127.0.0.1',
    pluginImportModule: nativeEsmImport
  })
  try {
    const client = await connectRpcClient({ harborHome, autoStart: false })
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const rule = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'create',
        fields: { title: 'Weekly inbox zero', tags: ['routine'], priority: 1 },
        at: Date.now() - 1_000,
        minutes: 60
      })
      if (!rule.ok) throw Error(rule.error.message)

      await vi.waitFor(
        async () => {
          const list = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
          if (!list.ok) throw Error(list.error.message)
          expect(list.value).toHaveLength(1)
          const active = list.value[0]!
          expect(active).toMatchObject({
            id: rule.value.id,
            title: 'Weekly inbox zero',
            status: 'todo',
            tags: ['routine']
          })
          expect(active.activeCycleRunId).toBeDefined()
          expect(active.runs?.length).toBeGreaterThanOrEqual(1)
        },
        { timeout: 6_500, interval: 200 }
      )
    } finally {
      await rpc.close()
    }
  } finally {
    await daemon.shutdown()
    await rm(harborHome, { recursive: true, force: true })
  }
})

it('delivers an asynchronous Worker result to the original Bot after --wait times out without task coupling', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-wn-'))
  const dir = join(harborHome, 'config', 'agents')
  const project = join(harborHome, 'work')
  await mkdir(dir, { recursive: true })
  await mkdir(project)
  const release = join(harborHome, 'release.flag')
  await writeTrustedSingleFilePlugin(dir, 'delegation-fixture.mjs', delegationFixturePlugin)
  const daemon = await startHarborDaemon({
    harborHome,
    wsHost: '127.0.0.1',
    wsPort: 0,
    pluginImportModule: nativeEsmImport
  })
  try {
    const client = await connectRpcClient({ harborHome, autoStart: false })
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const owner = await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
        name: 'RD',
        agentKind: 'delegation-fixture'
      })
      if (!owner.ok) throw Error(owner.error.message)
      const { botId } = owner.value
      const conversation = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, { botId })
      if (!conversation.ok) throw Error(conversation.error.message)
      const parent = conversation.value.sessionId
      const workspace = await rpc.call<{ workspaceId: string }>(RPC_METHOD.WORKSPACE_REGISTER, {
        repoPath: project,
        name: 'notifications'
      })
      if (!workspace.ok) throw Error(workspace.error.message)
      const start = async (initialPrompt: string) => {
        const worker = await rpc.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
          workspaceId: workspace.value.workspaceId,
          agentKind: 'delegation-fixture',
          createdBySessionId: parent,
          requestId: initialPrompt,
          initialPrompt
        })
        if (!worker.ok) throw Error(worker.error.message)
        return worker.value.sessionId
      }
      // A real Bot consumes synchronous results during its own turn. Keep it busy
      // so the notification scheduler cannot deliver a fast result before the read.
      const parentPrompt = 'Coordinate workers [HOLD_UNTIL_RELEASE]'
      expect(
        await rpc.call(RPC_METHOD.AGENT_SEND_TURN, { sessionId: parent, content: parentPrompt })
      ).toMatchObject({ ok: true })
      expect(await rpc.call(RPC_METHOD.SESSION_GET, { sessionId: parent })).toMatchObject({
        ok: true,
        value: { status: 'running' }
      })
      const fast = await start('fast')
      expect(await start('fast')).toBe(fast)
      expect(
        await rpc.call(RPC_METHOD.WORKER_SET_KEEP_ALIVE, { sessionId: fast, keepAlive: true })
      ).toMatchObject({ ok: true, value: { keepAlive: true } })
      expect(await rpc.call(RPC_METHOD.WORKER_GET, { sessionId: fast })).toMatchObject({
        ok: true,
        value: { session: { keepAlive: true } }
      })
      const history = await rpc.call<{ dispatchId: string }[]>(RPC_METHOD.WORKER_DISPATCHES, {
        sessionId: fast
      })
      if (!history.ok) throw Error(history.error.message)
      expect(history.value).toHaveLength(1)
      const first = history.value[0]!.dispatchId
      expect(
        await rpc.call(RPC_METHOD.WORKER_SEND, {
          sessionId: fast,
          content: 'again',
          fromBotSession: 'wrong'
        })
      ).toMatchObject({ ok: false })
      const follow = { sessionId: fast, content: 'again', fromBotSession: parent, requestId: 'again' }
      const sent = await rpc.call<{ dispatchId: string }>(RPC_METHOD.WORKER_SEND, follow)
      if (!sent.ok) throw Error(sent.error.message)
      expect(await rpc.call(RPC_METHOD.WORKER_SEND, follow)).toMatchObject({
        ok: true,
        value: { dispatchId: sent.value.dispatchId }
      })
      expect(
        await rpc.call(RPC_METHOD.WORKER_READ, { dispatchId: first, fromBotSession: parent })
      ).toMatchObject({
        ok: true,
        value: { dispatch: { status: 'completed' }, summary: { userPrompt: 'fast' } }
      })
      const consumed = await rpc.call(RPC_METHOD.AGENT_WAIT_TURN, {
        sessionId: fast,
        fromBotSession: parent,
        afterSeq: 0,
        timeoutMs: 500
      })
      expect(consumed.ok).toBe(true)
      await publishDelegationRelease(release, 'fast result consumed')
      expect(
        await rpc.call(RPC_METHOD.AGENT_WAIT_TURN, { sessionId: parent, timeoutMs: 3000 })
      ).toMatchObject({ ok: true, value: { status: 'idle' } })
      await rm(release)
      const asleep = await rpc.call(RPC_METHOD.AGENT_HIBERNATE, { sessionId: parent })
      if (!asleep.ok) throw Error(asleep.error.message)
      expect(asleep.value).toMatchObject({ session: { status: 'dormant' } })

      // Release the slow Worker only after the caller actually observes TIMEOUT.
      const slow = await start('slow-fixture [HOLD_UNTIL_RELEASE]')
      const current = await rpc.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId: parent })
      expect(current).toMatchObject({
        ok: true,
        value: { status: 'dormant', execution: { status: 'running', sessionId: slow } }
      })
      const timeout = await rpc.call(RPC_METHOD.AGENT_WAIT_TURN, {
        sessionId: slow,
        fromBotSession: parent,
        afterSeq: 0,
        timeoutMs: 10
      })
      expect(timeout).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
      await publishDelegationRelease(release, 'slow result ready')
      await vi.waitFor(
        async () => {
          const result = await rpc.call<{ events: AgentEventEnvelope[] }>(RPC_METHOD.AGENT_HISTORY, {
            sessionId: parent
          })
          if (!result.ok) throw Error(result.error.message)
          const turns = result.value.events.flatMap(({ event }) =>
            event.type === 'turn.started' ? [event] : []
          )
          expect(turns).toHaveLength(2)
          expect(turns[0]?.userPrompt).toBe(parentPrompt)
          expect(turns[1]?.workerNotice).toMatchObject({ worker: slow, outcome: 'completed' })
          expect(turns[1]?.workerNotice?.batch).toBeUndefined()
          expect(turns[1]?.userPrompt).toBeUndefined()
        },
        { timeout: 4500, interval: 100 }
      )
    } finally {
      await rpc.close()
    }
  } finally {
    await daemon.shutdown()
    await rm(harborHome, { recursive: true, force: true })
  }
}, 10000)

it('launches parallel pure Bot conversations for ready assigned tasks, mirrors approval/idle previews, and unblocks downstream tasks only on human completion', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-p001-'))
  const pluginsDir = join(harborHome, 'config', 'agents')
  await mkdir(pluginsDir, { recursive: true })
  await writeTrustedSingleFilePlugin(
    pluginsDir,
    'p001-bot.mjs',
    `
const manifest = { kind: 'p001-bot', displayName: 'P001 Bot', description: 'offline', defaultCommand: 'node', supportsStructured: true, supportsPty: false }
const modes = ['plan', 'default', 'accept-edits', 'auto', 'bypass']
const safetyCapabilities = { supportedModes: modes, enforce: true }
export default {
  apiVersion: 1,
  manifest,
  createAdapter() {
    return {
      kind: manifest.kind,
      manifest,
      supportsStructured: true,
      safetyCapabilities,
      async spawnStructured({ sessionId }) {
        let emit
        let pendingResolve
        let currentMode = 'default'
        const configOptions = () => [{ id: 'mode', name: 'Mode', type: 'select', currentValue: currentMode, options: modes.map(v => ({ value: v, name: v })) }]
        return {
          ok: true,
          value: {
            sessionId,
            agentKind: manifest.kind,
            safetyCapabilities,
            stop: async () => { pendingResolve?.(); return { ok: true } },
            onEvent(listener) { emit = listener; return () => {} },
            async setConfigOption(id, value) {
              if (id !== 'mode' || !modes.includes(value)) return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'unsupported mode' } }
              currentMode = value
              const opts = configOptions()
              emit?.({ type: 'config.updated', options: opts })
              return { ok: true, value: opts }
            },
            async resolveApproval() {
              pendingResolve?.()
              return { ok: true }
            },
            async sendTurn(userPrompt) {
              const turnId = 't-1'
              emit({ type: 'turn.started', turnId, userPrompt })
              if (userPrompt.includes('NEEDS_APPROVAL')) {
                emit({ type: 'approval.requested', requestId: 'req-1', turnId, action: 'bash', title: 'Run git status', detail: {} })
                emit({ type: 'session.status', status: 'waiting_approval' })
                await new Promise(r => { pendingResolve = r })
                emit({ type: 'message.delta', turnId, messageId: 'm-1', role: 'assistant', delta: 'Approved and executed.' })
                emit({ type: 'turn.finished', turnId, outcome: 'completed' })
                emit({ type: 'session.status', status: 'idle' })
                return { ok: true }
              }
              await new Promise(r => setTimeout(r, 40))
              emit({ type: 'message.delta', turnId, messageId: 'm-1', role: 'assistant', delta: 'Summary for: ' + userPrompt.split('\\n')[0] })
              emit({ type: 'turn.finished', turnId, outcome: 'completed' })
              emit({ type: 'session.status', status: 'idle' })
              return { ok: true }
            }
          }
        }
      }
    }
  }
}
`
  )

  const daemon = await startHarborDaemon({
    harborHome,
    wsPort: 0,
    wsHost: '127.0.0.1',
    pluginImportModule: nativeEsmImport
  })
  try {
    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    if (!clientRes.ok) throw Error(clientRes.error.message)
    const rpc = clientRes.value
    try {
      const botRes = await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
        name: 'Steward',
        agentKind: 'p001-bot'
      })
      if (!botRes.ok) throw Error(botRes.error.message)
      const botId = botRes.value.botId

      // 1. Two independent tasks + one downstream dependent task assigned to the SAME Bot
      const t1 = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'create',
        fields: {
          title: 'Audit auth flow',
          description: 'Check token rotation',
          assigneeBotId: botId
        }
      })
      const t2 = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'create',
        fields: {
          title: 'Inspect deployment script',
          description: 'NEEDS_APPROVAL before running shell',
          assigneeBotId: botId
        }
      })
      if (!t1.ok || !t2.ok) throw Error('Failed to create upstream tasks')
      const t3 = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'create',
        fields: {
          title: 'Draft release changelog',
          description: 'Summarize auth audit',
          assigneeBotId: botId,
          depends: [t1.value.id]
        }
      })
      if (!t3.ok) throw Error(t3.error.message)

      // Creating tasks with assigneeBotId keeps them as todo drafts until explicitly started.
      const beforeStart = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { compact: true })
      if (!beforeStart.ok) throw Error(beforeStart.error.message)
      expect(beforeStart.value.find(r => r.id === t1.value.id)?.status).toBe('todo')
      expect(beforeStart.value.find(r => r.id === t2.value.id)?.status).toBe('todo')
      expect(beforeStart.value.find(r => r.id === t3.value.id)?.status).toBe('todo')

      // Explicitly start t1 & t2; t3 remains blocked while t1 is unfinished.
      expect((await rpc.call(RPC_METHOD.TASK_CHANGE, { action: 'start', id: t1.value.id })).ok).toBe(true)
      expect((await rpc.call(RPC_METHOD.TASK_CHANGE, { action: 'start', id: t2.value.id })).ok).toBe(true)
      expect((await rpc.call(RPC_METHOD.TASK_CHANGE, { action: 'start', id: t3.value.id })).ok).toBe(false)

      // 2. Both t1 & t2 open distinct pure conversations on the same Bot in parallel!
      //    t1 finishes its turn and stays `in_progress` (no fake auto-done!) with assistant reply preview;
      //    t2 pauses in `waiting_approval`; t3 stays `todo` waiting on t1.
      let s1 = ''
      let s2 = ''
      await vi.waitFor(
        async () => {
          const list = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { compact: true })
          if (!list.ok) throw Error(list.error.message)
          const row1 = list.value.find(r => r.id === t1.value.id)!
          const row2 = list.value.find(r => r.id === t2.value.id)!
          const row3 = list.value.find(r => r.id === t3.value.id)!
          expect(row1.status).toBe('in_progress')
          expect(row2.status).toBe('in_progress')
          expect(row3.status).toBe('todo')
          expect(row3.sessionId).toBeUndefined()
          expect(row1.sessionId).toBeTruthy()
          expect(row2.sessionId).toBeTruthy()
          expect(row1.sessionId).not.toBe(row2.sessionId)
          expect(row1.sessionMirror).toEqual({
            state: 'idle',
            preview: 'Summary for: # Audit auth flow'
          })
          expect(row2.sessionMirror?.state).toBe('waiting_approval')
          s1 = row1.sessionId!
          s2 = row2.sessionId!
        },
        { timeout: 6_000, interval: 80 }
      )

      // Verify structured Markdown prompt and zero task protocol/command/ID injection!
      const hist1 = await rpc.call<{ events: AgentEventEnvelope[] }>(RPC_METHOD.AGENT_HISTORY, { sessionId: s1 })
      if (!hist1.ok) throw Error(hist1.error.message)
      const turnStart = hist1.value.events.find(e => e.event.type === 'turn.started')
      expect(turnStart?.event).toMatchObject({
        type: 'turn.started',
        userPrompt: '# Audit auth flow\n\n## 任务描述\n\nCheck token rotation'
      })

      // 3. Human checks off t1 as `done` (with note) and explicitly starts downstream t3 ->
      //    t3 launches on the same Bot EVEN WHILE t2 is still paused in `waiting_approval`,
      //    receiving upstream dependency title, completion note, and session preview!
      const completed1 = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'complete',
        id: t1.value.id,
        note: 'All tokens rotated safely'
      })
      expect(completed1).toMatchObject({ ok: true, value: { status: 'done' } })
      const started3 = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'start',
        id: t3.value.id
      })
      expect(started3).toMatchObject({ ok: true, value: { status: 'in_progress' } })

      let s3 = ''
      await vi.waitFor(
        async () => {
          const list = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { compact: true })
          if (!list.ok) throw Error(list.error.message)
          const row3 = list.value.find(r => r.id === t3.value.id)!
          expect(row3.status).toBe('in_progress')
          expect(row3.sessionId).toBeTruthy()
          expect(row3.sessionId).not.toBe(s1)
          expect(row3.sessionId).not.toBe(s2)
          expect(row3.sessionMirror).toEqual({
            state: 'idle',
            preview: 'Summary for: # Draft release changelog'
          })
          s3 = row3.sessionId!
        },
        { timeout: 6_000, interval: 80 }
      )
      const hist3 = await rpc.call<{ events: AgentEventEnvelope[] }>(RPC_METHOD.AGENT_HISTORY, { sessionId: s3 })
      if (!hist3.ok) throw Error(hist3.error.message)
      const turnStart3 = hist3.value.events.find(e => e.event.type === 'turn.started')?.event
      const prompt3 = turnStart3?.type === 'turn.started' ? (turnStart3.userPrompt ?? '') : ''
      expect(prompt3).toContain('# Draft release changelog')
      expect(prompt3).toContain('## 上下文关系')
      expect(prompt3).toContain('Audit auth flow — All tokens rotated safely')
      expect(prompt3).toContain('关联会话摘要：Summary for: # Audit auth flow')
      expect(prompt3).not.toContain(t3.value.id)

      // Resolve t2's approval so all Bot sessions become idle, then verify independent plugin disablement!
      const sub2 = await rpc.call<{ events: AgentEventEnvelope[] }>(RPC_METHOD.AGENT_HISTORY, {
        sessionId: s2
      })
      if (!sub2.ok) throw Error(sub2.error.message)
      const approvalEvent = sub2.value.events.find(e => e.event.type === 'approval.requested')?.event
      const approvalId = approvalEvent?.type === 'approval.requested' ? approvalEvent.requestId : ''
      const approved = await rpc.call(RPC_METHOD.AGENT_APPROVE, {
        sessionId: s2,
        requestId: approvalId,
        decision: 'allow'
      })
      expect(approved, !approved.ok ? approved.error.message : '').toMatchObject({ ok: true })

      await vi.waitFor(
        async () => {
          const list = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
          if (!list.ok) throw Error(list.error.message)
          expect(list.value.find(r => r.id === t2.value.id)?.sessionMirror?.state).toBe('idle')
        },
        { timeout: 4_000, interval: 80 }
      )

      // 4. Disable `bot` plugin -> `task` board continues working cleanly with zero errors!
      const readBusiness = async (id: 'bot' | 'task') => {
        const res = await rpc.call<{ id: string; revision: string; business?: { generation: string } }[]>(
          RPC_METHOD.DAEMON_PLUGINS,
          { action: 'status', businessVersion: 1 }
        )
        if (!res.ok) throw Error(res.error.message)
        return res.value.find(p => p.id === id)!
      }
      const botMeta = await readBusiness('bot')
      const disableBot = await rpc.call(RPC_METHOD.DAEMON_PLUGINS, {
        action: 'setEnabled',
        id: 'bot',
        businessVersion: 1,
        revision: botMeta.revision,
        generation: botMeta.business?.generation,
        enabled: false
      })
      expect(disableBot.ok).toBe(true)

      const personalWhileBotDisabled = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'create',
        fields: { title: 'Personal errand while Bot off', assigneeBotId: botId }
      })
      expect(personalWhileBotDisabled).toMatchObject({
        ok: true,
        value: { status: 'todo' }
      })
      if (personalWhileBotDisabled.ok) {
        expect(personalWhileBotDisabled.value.sessionId).toBeUndefined()
      }

      // 5. Re-enable `bot` and disable `task` -> `bot` continues working cleanly with zero errors!
      const botDisabledMeta = await readBusiness('bot')
      expect(
        (
          await rpc.call(RPC_METHOD.DAEMON_PLUGINS, {
            action: 'setEnabled',
            id: 'bot',
            businessVersion: 1,
            revision: botDisabledMeta.revision,
            generation: botDisabledMeta.business?.generation,
            enabled: true
          })
        ).ok
      ).toBe(true)
      const taskMeta = await readBusiness('task')
      expect(
        (
          await rpc.call(RPC_METHOD.DAEMON_PLUGINS, {
            action: 'setEnabled',
            id: 'task',
            businessVersion: 1,
            revision: taskMeta.revision,
            generation: taskMeta.business?.generation,
            enabled: false
          })
        ).ok
      ).toBe(true)
      const standaloneBotChat = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
        botId,
        title: 'Standalone chat while Task off'
      })
      expect(standaloneBotChat.ok).toBe(true)
    } finally {
      await rpc.close()
    }
  } finally {
    await daemon.shutdown()
    await rm(harborHome, { recursive: true, force: true })
  }
}, 15000)

it('links and unlinks multiple existing project and Bot sessions as one-way bookmarks without sending messages or auto-launching duplicate chats', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-task-links-'))
  const dir = join(harborHome, 'config', 'agents')
  const project = join(harborHome, 'work')
  await mkdir(dir, { recursive: true })
  await mkdir(project)
  await writeTrustedSingleFilePlugin(dir, 'fixture.mjs', plugin)
  const daemon = await startHarborDaemon({
    harborHome,
    wsPort: 0,
    wsHost: '127.0.0.1',
    pluginImportModule: nativeEsmImport
  })
  async function taskCli(...args: string[]) {
    let line = ''
    const code = await runCli(['task', ...args, '--home', harborHome, '--json'], {
      stdout: (s) => (line = s),
      stderr: (s) => (line = s)
    })
    expect(code, line).toBe(0)
    return JSON.parse(line).data
  }
  try {
    const client = await connectRpcClient({ harborHome, autoStart: false })
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const ws = await rpc.call<{ workspaceId: string }>(RPC_METHOD.WORKSPACE_REGISTER, {
        repoPath: project,
        name: 'demo-repo'
      })
      if (!ws.ok) throw Error(ws.error.message)

      const projChat = await rpc.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
        workspaceId: ws.value.workspaceId,
        agentKind: 'task-fixture',
        title: 'Existing project chat',
        lazy: true
      })
      if (!projChat.ok) throw Error(projChat.error.message)

      const bot = await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
        name: 'LinkBot',
        agentKind: 'task-fixture'
      })
      if (!bot.ok) throw Error(bot.error.message)

      const botChat = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
        botId: bot.value.botId,
        title: 'Existing bot chat'
      })
      if (!botChat.ok) throw Error(botChat.error.message)

      // 1. Create a task assigned to LinkBot with an already-linked project session -> must NOT spawn a duplicate Bot conversation.
      const prelinked: TaskRecord = await taskCli(
        'create',
        '--title',
        'Follow existing work',
        '--bot',
        bot.value.botId,
        '--session',
        projChat.value.sessionId
      )
      expect(prelinked).toMatchObject({
        status: 'todo',
        sessionId: projChat.value.sessionId,
        sessionIds: [projChat.value.sessionId]
      })

      // 2. Link a 2nd existing Bot chat via CLI `harbor task link`.
      const linkedTwo: TaskRecord = await taskCli(
        'link',
        String(prelinked.id),
        '--session',
        botChat.value.sessionId
      )
      expect(linkedTwo.status).toBe('todo')
      expect(linkedTwo.sessionIds).toEqual([projChat.value.sessionId, botChat.value.sessionId])

      // Verify compact task.list preserves sessionIds & sessionMirrors, and neither session received any injected turn.
      const listed = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { compact: true })
      if (!listed.ok) throw Error(listed.error.message)
      const row = listed.value.find((r) => r.id === prelinked.id)!
      expect(row.sessionIds).toEqual([projChat.value.sessionId, botChat.value.sessionId])
      expect(Object.keys(row.sessionMirrors ?? {}).sort()).toEqual(
        [projChat.value.sessionId, botChat.value.sessionId].sort()
      )

      const histProj = await rpc.call<{ events: AgentEventEnvelope[] }>(RPC_METHOD.AGENT_HISTORY, {
        sessionId: projChat.value.sessionId
      })
      const histBot = await rpc.call<{ events: AgentEventEnvelope[] }>(RPC_METHOD.AGENT_HISTORY, {
        sessionId: botChat.value.sessionId
      })
      expect(histProj.ok ? histProj.value.events : []).toHaveLength(0)
      expect(histBot.ok ? histBot.value.events : []).toHaveLength(0)

      // Verify no extra Bot session was auto-spawned.
      const allSessions = await rpc.call<SessionRecord[]>(RPC_METHOD.SESSION_LIST)
      if (!allSessions.ok) throw Error(allSessions.error.message)
      expect(allSessions.value.filter((s) => s.botId === bot.value.botId)).toHaveLength(1)

      // 3. Complete + reopen (Undo) keeps all bookmarks without assuming execution.
      await taskCli('complete', String(prelinked.id))
      const undone: TaskRecord = await taskCli('reopen', String(prelinked.id))
      expect(undone).toMatchObject({
        status: 'todo',
        sessionIds: [projChat.value.sessionId, botChat.value.sessionId]
      })

      // 4. Unlink removes only the bookmark from the task and leaves the underlying session active.
      const afterUnlink: TaskRecord = await taskCli(
        'unlink',
        String(prelinked.id),
        '--session',
        projChat.value.sessionId
      )
      expect(afterUnlink.sessionIds).toEqual([botChat.value.sessionId])
      expect(afterUnlink.sessionId).toBe(botChat.value.sessionId)

      // A bookmark alone did nothing. Explicit start must send once and bind
      // the very same chat, including recovery from manual in-progress.
      const marked = await taskCli('take', prelinked.id)
      expect(marked.status).toBe('in_progress')
      expect(marked.launchSessionId).toBeUndefined()
      const delivered = await taskCli('start', prelinked.id)
      expect(delivered).toMatchObject({ status: 'in_progress', launchSessionId: botChat.value.sessionId })
      expect(delivered.pendingDelivery).toBeUndefined()
      const history = await rpc.call<{ events: AgentEventEnvelope[] }>(RPC_METHOD.AGENT_HISTORY, {
        sessionId: botChat.value.sessionId
      })
      if (!history.ok) throw Error(history.error.message)
      const turns = history.value.events.filter(e => e.event.type === 'turn.started')
      expect(turns).toHaveLength(1)
      expect(turns[0]?.event).toMatchObject({ userPrompt: expect.stringContaining(prelinked.title) })

      const other = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
        botId: bot.value.botId, title: 'Explicitly selected'
      })
      if (!other.ok) throw Error(other.error.message)
      await taskCli('complete', prelinked.id)
      const choice = await taskCli('create', '--title', 'Choose destination', '--bot', bot.value.botId,
        '--session', [botChat.value.sessionId, other.value.sessionId].join(','))
      let output = ''
      const code = await runCli(['task', 'start', choice.id, '--home', harborHome, '--json'], {
        stdout: s => { output = s }, stderr: s => { output = s }
      })
      expect(code).toBe(2)
      expect(output).toContain('--session')
      expect((await taskCli('get', choice.id)).status).toBe('todo')
      expect(await taskCli('start', choice.id, '--session', other.value.sessionId)).toMatchObject({
        status: 'in_progress', launchSessionId: other.value.sessionId
      })

      const stillAlive = await rpc.call<SessionRecord>(RPC_METHOD.SESSION_GET, {
        sessionId: projChat.value.sessionId
      })
      expect(stillAlive).toMatchObject({
        ok: true,
        value: { sessionId: projChat.value.sessionId, management: 'active' }
      })
    } finally {
      await rpc.close()
    }
  } finally {
    await daemon.shutdown()
    await rm(harborHome, { recursive: true, force: true })
  }
}, 15000)
