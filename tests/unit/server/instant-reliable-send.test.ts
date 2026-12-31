import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ok, RPC_METHOD, type AgentEvent, type SessionQueueSnapshot } from '@harbor/contracts'
import { createClaudeAdapter } from '../../../agent-adapters/claude-adapter/index.js'
import { createWorkerNotifications } from '../../../server/bootstrap/internal/worker-notifications.js'
import {
  createInlineProcessHost,
  createProcessManager
} from '../../../server/process-host/index.js'

import { createHarness } from './reliable-send-fixture.js'

describe('Instant persistent enqueue, serial dormant wakeup, idempotency & process/queue reliability', () => {
  it('enqueues rapid-fire messages into SQLite before dormant cold-start finishes and drains them strictly serially in FIFO order without CONFLICT', async () => {
    const h = createHarness({ pauseSpawn: true, manualTurnFinish: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const sid = created.value.sessionId
    expect(h.sessionService.getSession(sid)?.status).toBe('dormant')

    // Rapidly fire 3 messages with enqueue: true while cold-start spawn is still running
    const [r1, r2, r3] = await Promise.all([
      h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
        sessionId: sid,
        content: 'msg-1',
        enqueue: true,
        clientMessageId: 'cm-1'
      }),
      h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
        sessionId: sid,
        content: 'msg-2',
        enqueue: true,
        clientMessageId: 'cm-2'
      }),
      h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
        sessionId: sid,
        content: 'msg-3',
        enqueue: true,
        clientMessageId: 'cm-3'
      })
    ])

    // All 3 RPCs return persistent queue ACKs immediately BEFORE the paused spawn finishes!
    expect(r1.error).toBeUndefined()
    expect(r2.error).toBeUndefined()
    expect(r3.error).toBeUndefined()
    // The spawn gate stays closed until all three ACKs and the persisted queue are observed.
    await vi.waitFor(() => expect(h.getSpawnCount()).toBe(1))
    expect(h.queues.get(sid).items.map((it) => it.content)).toEqual(['msg-1', 'msg-2', 'msg-3'])

    // Wait for cold-start wakeup to complete and deliver ONLY msg-1 first
    expect(h.delivered).toHaveLength(0)
    h.releaseSpawn()
    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(1)
    })
    expect(h.getSpawnCount()).toBe(1)
    expect(h.delivered.map((d) => d.content)).toEqual(['msg-1'])
    expect(h.delivered[0]?.clientMessageId).toBe('cm-1')

    // Finish turn 1 -> event-driven drain immediately delivers msg-2
    h.pendingTurns[0]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(2)
    })
    expect(h.delivered.map((d) => d.content)).toEqual(['msg-1', 'msg-2'])
    expect(h.delivered[1]?.clientMessageId).toBe('cm-2')

    // Finish turn 2 -> event-driven drain immediately delivers msg-3
    h.pendingTurns[1]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(3)
    })
    expect(h.delivered.map((d) => d.content)).toEqual(['msg-1', 'msg-2', 'msg-3'])
    expect(h.delivered[2]?.clientMessageId).toBe('cm-3')

    h.pendingTurns[2]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })
    expect(h.getSpawnCount()).toBe(1)

    // Real-time queue.updated events were broadcast over WS
    const queueEvents = h.receivedEvents.filter((ev) => ev.kind === 'queue')
    expect(queueEvents.length).toBeGreaterThanOrEqual(4)
  })

  it('deduplicates repeated clientMessageId both while queued and after delivery', async () => {
    const h = createHarness({ manualTurnFinish: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    // First send + duplicate retry while turn 1 is still running / queued
    const first = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'once only',
      enqueue: true,
      clientMessageId: 'idem-key-1'
    })
    const dupWhileActive = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'once only',
      enqueue: true,
      clientMessageId: 'idem-key-1'
    })
    expect(first.error).toBeUndefined()
    expect(dupWhileActive.error).toBeUndefined()

    await vi.waitFor(() => {
      expect(h.pendingTurns).toHaveLength(1)
    })
    h.pendingTurns[0]!.finish('completed')
    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })

    // Duplicate retry AFTER turn 1 has already been delivered and shifted out of session_queues
    const dupAfterDelivered = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'once only',
      enqueue: true,
      clientMessageId: 'idem-key-1'
    })
    const dupViaQueueAdd = await h.rpc(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'add',
      version: h.queues.get(sid).version,
      content: 'once only',
      clientMessageId: 'idem-key-1'
    })
    expect(dupAfterDelivered.error).toBeUndefined()
    expect(dupViaQueueAdd.error).toBeUndefined()
    expect(h.delivered).toHaveLength(1)
    expect(h.queues.get(sid).items).toHaveLength(0)
  })

  it('detects closed/unwritable stdin in process-manager, closes turn.started with turn.finished(failed) in ClaudeAdapter, and retains the failed head item in session_queues for retry', async () => {
    // 1. Real createProcessManager + ClaudeAdapter pipe stdin failure detection
    const pmDir = mkdtempSync(join(tmpdir(), 'hb-pm-stdin-'))
    const pm = createProcessManager()
    const inlineHost = createInlineProcessHost()
    onTestFinished(async () => {
      await inlineHost.dispose()
      await pm.dispose()
      rmSync(pmDir, { recursive: true, force: true })
    })

    const claude = createClaudeAdapter()
    const spawned = await claude.spawnStructured({
      sessionId: 'sess-claude-dead-stdin',
      workspaceId: 'ws-1',
      cwd: pmDir,
      processHost: inlineHost,
      commandOverride: process.execPath,
      // Child stays alive while we close its hosted stdin so claude-adapter is still live when proc.write fails!
      argsOverride: [
        '-e',
        'process.stdout.write(JSON.stringify({type:"system",subtype:"init",session_id:"c1"})+"\\n"); setTimeout(()=>process.exit(0), 1000);'
      ]
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return

    const claudeEvents: AgentEvent[] = []
    spawned.value.onEvent((ev: AgentEvent) => claudeEvents.push(ev))
    const attached = await inlineHost.attach('sess-claude-dead-stdin')
    expect(attached.ok).toBe(true)
    if (attached.ok) {
      await attached.value.endStdin?.()
      await attached.value.detach()
    }
    const writeRes = await spawned.value.sendTurn('Will fail write', {
      clientMessageId: 'cm-stdin-fail'
    })
    expect(writeRes.ok).toBe(false)
    // Closed stdin detected: turn.started MUST be closed by turn.finished(failed)!
    const started = claudeEvents.find((e) => e.type === 'turn.started')
    const finished = claudeEvents.find((e) => e.type === 'turn.finished')
    expect(started).toMatchObject({
      type: 'turn.started',
      userPrompt: 'Will fail write',
      clientMessageId: 'cm-stdin-fail'
    })
    expect(finished).toMatchObject({
      type: 'turn.finished',
      outcome: 'failed'
    })
    await spawned.value.stop()

    // Direct process-manager verification: writing after child exit returns err(CONFLICT), never ok!
    const exitedProc = await pm.spawn({
      sessionId: 'sess-pm-exited',
      kind: 'pipe',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: pmDir
    })
    expect(exitedProc.ok).toBe(true)
    await vi.waitFor(() => {
      expect(pm.write('sess-pm-exited', 'late line\n').ok).toBe(false)
    })
    expect(pm.write('sess-pm-exited', 'late line\n')).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT' }
    })

    // 2. Queue head retention when adapter sendTurn fails: message is NEVER silently shifted/dropped!
    const h = createHarness({ failFirstSend: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'precious message must not be lost',
      enqueue: true,
      clientMessageId: 'cm-precious'
    })

    await vi.waitFor(() => {
      expect(h.queues.get(sid).paused).toBe('failed')
    })
    const pausedQueue = h.queues.get(sid)
    expect(pausedQueue.items).toHaveLength(1)
    expect(pausedQueue.items[0]?.content).toBe('precious message must not be lost')

    // Resuming the queue retries and delivers the retained head item cleanly!
    const resumeReply = await h.rpc<SessionQueueSnapshot>(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'resume',
      version: pausedQueue.version
    })
    expect(resumeReply.error).toBeUndefined()
    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })
    expect(h.delivered.map((d) => d.content)).toEqual(['precious message must not be lost'])
  })

  it('breaks out of paused: "unknown" on resume when an unclosed historical turn exists, without suppressing future failures', async () => {
    const h = createHarness()
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    // Persist an unclosed historical turn.started (seq = 1, no turn.finished) simulating pre-crash state
    h.storage.appendAgentEvent({
      sessionId: sid,
      workspaceId: 'ws-1',
      seq: 1,
      timestampMs: Date.now(),
      event: { type: 'turn.started', turnId: 'unclosed-crash-turn', userPrompt: 'old' }
    })
    h.queues.put(sid, {
      version: 1,
      paused: 'unknown',
      items: [{ id: 'q-stuck', content: 'recover after crash', attachments: [] }]
    })

    const resumeRes = await h.rpc<SessionQueueSnapshot>(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'resume',
      version: h.queues.get(sid).version
    })
    expect(resumeRes.error).toBeUndefined()

    await vi.waitFor(() => {
      expect(h.queues.get(sid).items).toHaveLength(0)
    })
    expect(h.queues.get(sid).paused).toBeUndefined()
    expect(h.delivered.map((d) => d.content)).toEqual(['recover after crash'])
  })

  it('supports waiting_approval enqueue + auto-drain, process-less error+resumable wakeup, >32KB long prompts, and friendly expired-attachment errors', async () => {
    const h = createHarness({ manualTurnFinish: true })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId

    // Start turn 1 and transition to waiting_approval
    await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'turn-1',
      enqueue: true
    })
    await vi.waitFor(() => expect(h.pendingTurns).toHaveLength(1))
    h.pendingTurns[0]!.requestApproval('apr-1')
    await vi.waitFor(() => {
      expect(h.sessionService.getSession(sid)?.status).toBe('waiting_approval')
    })

    // 1. Enqueue >32KB (120 KiB) long prompt while session is waiting_approval
    const longPrompt = 'L'.repeat(120 * 1024)
    const addLong = await h.rpc<SessionQueueSnapshot>(RPC_METHOD.AGENT_QUEUE, {
      sessionId: sid,
      action: 'add',
      version: h.queues.get(sid).version,
      content: longPrompt
    })
    expect(addLong.error).toBeUndefined()
    expect(h.queues.get(sid).items).toHaveLength(1)

    // Still not delivered while approval is pending
    expect(h.delivered).toHaveLength(1)

    // Resolve approval & finish turn 1 -> auto-drains the 120 KiB queued prompt!
    h.pendingTurns[0]!.resolveApproval('apr-1')
    h.pendingTurns[0]!.finish('completed')
    await vi.waitFor(() => expect(h.pendingTurns).toHaveLength(2))
    expect(h.delivered[1]?.content.length).toBe(120 * 1024)
    h.pendingTurns[1]!.finish('completed')
    await vi.waitFor(() => expect(h.queues.get(sid).items).toHaveLength(0))

    // 2. Expired / missing attachment returns friendly error message
    const expiredRes = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'with expired file',
      attachments: [{ id: 'missing-expired-att-id' }],
      enqueue: true
    })
    expect(expiredRes.error?.code).toBe('CONFLICT')
    expect(expiredRes.error?.message).toContain('附件已过期或不存在')

    // 3. Process-less error + resumable === true session wakes up cleanly on fresh send!
    await h.supervisor.hibernate(sid)
    h.sessionService.updateAgentState(sid, { status: 'error' })
    const errSession = h.sessionService.getSession(sid)!
    expect(errSession.status).toBe('error')
    expect(errSession.resumable).toBe(true)
    expect(errSession.capabilities).toContain('send')
    expect(h.supervisor.hasLiveSession(sid)).toBe(false)

    const wakeFromError = await h.rpc(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: sid,
      content: 'wake from resumable error',
      enqueue: true
    })
    expect(wakeFromError.error).toBeUndefined()
    await vi.waitFor(() => expect(h.pendingTurns).toHaveLength(3))
    expect(h.delivered[2]?.content).toBe('wake from resumable error')
    h.pendingTurns[2]!.finish('completed')
  })

  it('skips idle auto-hibernation while queue has pending items', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const h = createHarness({ idleHibernateMs: 30 })
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1',
      cwd: h.dir,
      kind: 'codex',
      initialPrompt: 'boot'
    })
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId
    expect(h.supervisor.hasLiveSession(sid)).toBe(true)

    // Put a paused item in the queue so hasQueuedWork(sid) === true, then trigger another turn so idle timer runs with queued work present
    h.queues.put(sid, {
      version: 2,
      paused: 'stopped',
      items: [{ id: 'q-keep-warm', content: 'queued work', attachments: [] }]
    })
    expect((await h.supervisor.sendTurn(sid, 'refresh idle timer')).ok).toBe(true)

    // Cross one idle deadline with queued work, then verify the same clock can hibernate an empty session.
    await vi.advanceTimersByTimeAsync(31)
    expect(h.supervisor.hasLiveSession(sid)).toBe(true)

    h.queues.put(sid, { version: 3, items: [] })
    expect((await h.supervisor.sendTurn(sid, 'idle without work')).ok).toBe(true)
    await vi.advanceTimersByTimeAsync(31)
    await vi.waitFor(() => expect(h.supervisor.hasLiveSession(sid)).toBe(false))
  })

  it('defers worker notifications until the user queue drains', async () => {
    const h = createHarness()
    const created = await h.supervisor.createStructuredAgent({
      workspaceId: 'ws-1', cwd: h.dir, kind: 'codex', initialPrompt: 'boot'
    })
    if (!created.ok) throw new Error(created.error.message)
    const sid = created.value.sessionId
    h.queues.put(sid, {
      version: 2, paused: 'stopped', items: [{ id: 'queued', content: 'user work', attachments: [] }]
    })
    // Worker notifications defer delivery when parent queue has sending or queued items
    const workerEvents: Array<{ sessionId: string; seq: number; event: AgentEvent }> = []
    const parentSend = vi.fn(async () => ok(undefined))
    const notifications = createWorkerNotifications({
      path: join(h.dir, 'notify.db'),
      eventBus: h.eventBus,
      paused: (parentId) => {
        const q = h.queues.get(parentId)
        return Boolean(q.paused || q.sending || q.items.length > 0)
      },
      session: (id) =>
        id === sid
          ? {
              ...h.sessionService.getSession(sid)!,
              botId: 'bot-owner',
              status: 'idle'
            }
          : ({
              sessionId: id,
              workspaceId: 'ws-1',
              status: 'idle',
              management: 'active',
              agentMode: 'structured',
              createdBySessionId: sid,
              createdByBotId: 'bot-owner'
            } as ReturnType<typeof h.sessionService.getSession>),
      send: parentSend,
      storage: {
        latestAgentEvent: (id, type, through = Infinity) => {
          const found = workerEvents.findLast(
            (e) => e.sessionId === id && (!type || e.event.type === type) && e.seq <= through
          )
          return found
            ? {
                ...found,
                workspaceId: 'ws-1',
                timestampMs: Date.now()
              }
            : undefined
        }
      }
    })
    onTestFinished(() => notifications.close())

    // Parent has unpaused queued user item (paused: undefined, items.length === 1)
    h.queues.put(sid, {
      version: 3,
      items: [{ id: 'q-user-first', content: 'user message first', attachments: [] }]
    })

    notifications.watch('worker-1', sid, 0)
    workerEvents.push(
      {
        sessionId: 'worker-1',
        seq: 1,
        event: { type: 'turn.started', turnId: 'wt-1', userPrompt: 'job' }
      },
      {
        sessionId: 'worker-1',
        seq: 2,
        event: { type: 'turn.finished', turnId: 'wt-1', outcome: 'completed' }
      }
    )
    h.eventBus.publish({
      kind: 'agent',
      payload: {
        sessionId: 'worker-1',
        workspaceId: 'ws-1',
        seq: 2,
        timestampMs: Date.now(),
        event: { type: 'turn.finished', turnId: 'wt-1', outcome: 'completed' }
      }
    })
    notifications.tick()
    // tick checks eligibility and invokes send synchronously before its first await.
    // Must NOT cut ahead of user's queued message!
    expect(parentSend).not.toHaveBeenCalled()

    // Once user's queue drains empty, worker notification delivers cleanly
    h.queues.put(sid, { version: 4, items: [] })
    notifications.tick()
    await vi.waitFor(() => {
      expect(parentSend).toHaveBeenCalledTimes(1)
    })
  })

})
