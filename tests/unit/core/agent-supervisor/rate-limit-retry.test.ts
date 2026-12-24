import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  createHarborError,
  err,
  isSessionAgentEvent,
  ok,
  type AgentEvent,
  type AgentQuotaSnapshot,
  type IAgentAdapter,
  type IAgentRegistry,
  type IPtyRuntime,
  type ResolvedChatAttachment,
  type ServerEvent
} from '@harbor/contracts'
import {
  classifyRateLimitFailure,
  computeRateLimitRetryDelayMs,
  createAgentSupervisor,
  createEventBus,
  createEvolutionService,
  createMessageQueues,
  createSessionService,
  createSqliteStorage,
  createWorkerService,
  enrichQuotaExhaustedMessage,
  parseExplicitWaitMs,
  RATE_LIMIT_CONTINUE_PROMPT
} from '@harbor/core'
import { createQueueHandler } from '../../../../server/rpc-dispatcher/internal/message-queue.js'
import type {
  DispatcherContext,
  RpcCallContext
} from '../../../../server/rpc-dispatcher/internal/rpc-helpers.js'

function createPtyStub(): IPtyRuntime {
  return {
    create: async () => err(createHarborError('UNAVAILABLE', 'stub')),
    attach: async () => err(createHarborError('NOT_FOUND', 'stub')),
    detach: () => {},
    write: () => ok(undefined),
    fencedWrite: () => ok(undefined),
    resize: () => ok(undefined),
    pause: () => ok(undefined),
    resume: () => ok(undefined),
    kill: async () => ok(undefined),
    inspectForeground: async () => err(createHarborError('NOT_FOUND', 'stub')),
    listSessionIds: () => [],
    onData: () => () => {},
    onExit: () => () => {},
    dispose: async () => {}
  }
}

interface MockLiveRun {
  readonly emit: (ev: AgentEvent) => void
  readonly sentTurns: Array<{
    readonly content: string
    readonly attachments?: readonly ResolvedChatAttachment[]
    readonly interrupt?: boolean
    readonly readOnly?: boolean
  }>
  readonly resumeExternalSessionId?: string
  stopped: boolean
}

function createRetryHarness(options?: {
  readonly supportsResume?: boolean
  readonly supportsInterrupt?: boolean
  readonly getQuota?: IAgentAdapter['getQuota']
  readonly random?: () => number
  readonly now?: () => number
  readonly maxAttempts?: number
  readonly backoffStepsMs?: readonly number[]
  readonly onSendTurn?: (
    run: MockLiveRun,
    turnIndex: number,
    content: string,
    turnOpts?: {
      readonly attachments?: readonly ResolvedChatAttachment[]
      readonly interrupt?: boolean
      readonly readOnly?: boolean
    }
  ) => void
}) {
  const storage = createSqliteStorage(':memory:')
  onTestFinished(() => storage.close())
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

  const runs: MockLiveRun[] = []
  const supportsResume = options?.supportsResume ?? true
  const supportsInterrupt = options?.supportsInterrupt ?? true

  const adapter: IAgentAdapter = {
    kind: 'claude',
    supportsStructured: true,
    manifest: {
      kind: 'claude',
      displayName: 'Claude Code',
      description: 'Test adapter',
      defaultCommand: 'claude',
      supportsStructured: true,
      supportsPty: true,
      supportsResume,
      supportsInterrupt,
      supportsConfig: true,
      ...(options?.getQuota ? { supportsQuota: true, quotaMode: 'active' as const } : {}),
      source: 'builtin'
    },
    ...(options?.getQuota ? { getQuota: options.getQuota } : {}),
    async spawnStructured(spawnOpts) {
      const listeners = new Set<(ev: AgentEvent) => void>()
      const sentTurns: MockLiveRun['sentTurns'] = []
      let localTurnCounter = 0
      const run: MockLiveRun = {
        emit: (ev) => {
          for (const cb of [...listeners]) cb(ev)
        },
        sentTurns,
        resumeExternalSessionId: spawnOpts.resumeExternalSessionId,
        stopped: false
      }
      runs.push(run)
      return ok({
        sessionId: spawnOpts.sessionId,
        agentKind: 'claude',
        async sendTurn(content, turnOpts) {
          sentTurns.push({
            content,
            attachments: turnOpts?.attachments,
            interrupt: turnOpts?.interrupt,
            readOnly: turnOpts?.readOnly
          })
          if (turnOpts?.interrupt && !content.trim()) {
            return ok(undefined)
          }
          localTurnCounter += 1
          if (options?.onSendTurn) {
            options.onSendTurn(run, localTurnCounter, content, turnOpts)
          } else {
            run.emit({
              type: 'turn.started',
              turnId: `hop-turn-${localTurnCounter}`,
              userPrompt: content,
              ...(turnOpts?.attachments ? { attachments: turnOpts.attachments } : {})
            })
            run.emit({ type: 'session.status', status: 'running' })
          }
          return ok(undefined)
        },
        async resolveApproval() {
          return ok(undefined)
        },
        async setConfigOption() {
          return ok([])
        },
        async stop() {
          run.stopped = true
          return ok(undefined)
        },
        onEvent(cb) {
          listeners.add(cb)
          return () => listeners.delete(cb)
        }
      })
    }
  }

  const agentRegistry: IAgentRegistry = {
    getAdapter: (kind) => (kind === 'claude' ? adapter : undefined),
    listKinds: () => ['claude'],
    listManifests: () => [adapter.manifest],
    catalog: async () => [
      {
        ...adapter.manifest,
        installed: true,
        resolvedBinaryPath: '/usr/bin/claude'
      }
    ],
    register: () => {},
    unregister: () => false,
    detector: { detectFromProcess: () => null },
    hookBridge: { parseHook: () => [] }
  }

  const supervisor = createAgentSupervisor({
    storage,
    eventBus,
    sessionService,
    ptyRuntime,
    agentRegistry,
    rateLimitRetry: {
      random: options?.random ?? (() => 0.5),
      ...(options?.now ? { now: options.now } : {}),
      ...(options?.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      ...(options?.backoffStepsMs ? { backoffStepsMs: options.backoffStepsMs } : {})
    }
  })
  onTestFinished(() => supervisor.dispose())

  sessionService.registerRuntime({
    kind: 'structured',
    isLive: supervisor.hasLiveSession,
    supportsResume: supervisor.supportsResume,
    supportsInterrupt: supervisor.supportsInterrupt,
    supportsConfigure: supervisor.supportsConfigure,
    hibernate: supervisor.hibernate,
    stop: supervisor.stop
  })

  const publishedEvents: ServerEvent[] = []
  eventBus.subscribe((ev) => publishedEvents.push(ev))

  return {
    storage,
    eventBus,
    sessionService,
    supervisor,
    runs,
    publishedEvents
  }
}

describe('rate-limit failure classifier & delay computation', () => {
  it('parses official wait durations from Retry-After, retryDelay JSON, natural language phrases, and ISO timestamps', () => {
    const baseNow = Date.parse('2026-12-24T10:00:00.000Z')
    expect(parseExplicitWaitMs('HTTP 429 Too Many Requests. Retry-After: 28', baseNow)).toBe(28_000)
    expect(parseExplicitWaitMs('Rate limited; retry after 28s', baseNow)).toBe(28_000)
    expect(parseExplicitWaitMs('Overloaded, please try again in 45 seconds.', baseNow)).toBe(45_000)
    expect(parseExplicitWaitMs('429 RESOURCE_EXHAUSTED: retry in 12.5s', baseNow)).toBe(12_500)
    expect(parseExplicitWaitMs('{"error":{"details":[{"retryDelay":"18.2s"}]}}', baseNow)).toBe(
      18_200
    )
    expect(parseExplicitWaitMs('Rate limit reached, resets in 2m 15s', baseNow)).toBe(135_000)
    expect(
      parseExplicitWaitMs('Quota window resets at 2026-12-24T10:01:30.000Z', baseNow)
    ).toBe(90_000)
  })

  it('distinguishes transient 429/overloaded errors from hard billing/plan exhaustion and >3m waits', () => {
    const nowMs = 1_700_000_000_000

    // Transient 429 / RESOURCE_EXHAUSTED / overloaded / throttled
    expect(classifyRateLimitFailure({ errorMessage: '429 Too Many Requests', nowMs })).toEqual({
      kind: 'retryable_rate_limit'
    })
    expect(
      classifyRateLimitFailure({
        errorMessage: 'RPC error: RESOURCE_EXHAUSTED (try again in 20s)',
        nowMs
      })
    ).toEqual({
      kind: 'retryable_rate_limit',
      explicitWaitMs: 20_000
    })
    expect(
      classifyRateLimitFailure({
        errorMessage: 'Anthropic API error 529: overloaded_error',
        nowMs
      })
    ).toEqual({
      kind: 'retryable_rate_limit'
    })
    expect(
      classifyRateLimitFailure({
        errorMessage: 'ThrottlingException: Rate exceeded',
        nowMs
      })
    ).toEqual({
      kind: 'retryable_rate_limit'
    })

    // Hard billing / plan quota exhaustion -> never auto-retry
    for (const hardMsg of [
      'Error: insufficient_quota - You exceeded your current quota, please check your plan and billing details.',
      'Billing hard limit has been reached for this organization.',
      'Your credit balance is too low to access the Anthropic API.',
      'Spend control reached on subscription',
      'Weekly usage limit reached'
    ]) {
      expect(classifyRateLimitFailure({ errorMessage: hardMsg, nowMs }).kind).toBe(
        'quota_exhausted'
      )
    }

    // Explicit wait > 180_000 ms (3 minutes) -> treated as long-cycle quota exhaustion
    expect(
      classifyRateLimitFailure({
        errorMessage: '429 rate_limit_exceeded: please try again in 15m',
        nowMs
      })
    ).toMatchObject({
      kind: 'quota_exhausted',
      waitMs: 900_000
    })

    // QuotaTracker exhausted window > 180_000 ms overrides ambiguous 429 into quota_exhausted
    const longExhaustedQuota: AgentQuotaSnapshot = {
      agentKind: 'claude',
      source: 'passive',
      supportsActiveRefresh: false,
      status: 'available',
      updatedAtMs: nowMs,
      windows: [
        {
          id: '5h',
          label: '5h',
          remainingPercent: 0,
          state: 'exhausted',
          resetsAtMs: nowMs + 3_600_000
        }
      ]
    }
    const longCls = classifyRateLimitFailure({
      errorMessage: '429 rate_limit_error',
      quotaSnapshot: longExhaustedQuota,
      nowMs
    })
    expect(longCls).toEqual({
      kind: 'quota_exhausted',
      waitMs: 3_600_000,
      resetsAtMs: nowMs + 3_600_000
    })
    expect(
      enrichQuotaExhaustedMessage('429 rate_limit_error', nowMs + 3_600_000, nowMs)
    ).toContain('quota resets at')

    // QuotaTracker exhausted window <= 180_000 ms guides exact retry wait
    const shortExhaustedQuota: AgentQuotaSnapshot = {
      ...longExhaustedQuota,
      windows: [
        {
          id: '1m',
          label: '1m',
          remainingPercent: 0,
          state: 'exhausted',
          resetsAtMs: nowMs + 25_000
        }
      ]
    }
    expect(
      classifyRateLimitFailure({
        errorMessage: '429 rate_limit_error',
        quotaSnapshot: shortExhaustedQuota,
        nowMs
      })
    ).toEqual({
      kind: 'retryable_rate_limit',
      explicitWaitMs: 25_000
    })

    // Non-rate-limit errors are ignored
    expect(
      classifyRateLimitFailure({ errorMessage: '401 Unauthorized: invalid API key', nowMs })
    ).toEqual({ kind: 'other' })
    expect(
      classifyRateLimitFailure({ errorMessage: 'Context length exceeded maximum tokens', nowMs })
    ).toEqual({ kind: 'other' })
  })

  it('prioritizes official wait + 1.5s buffer and applies ±20% jitter across the [5s, 15s, 40s, 60s] staircase', () => {
    expect(computeRateLimitRetryDelayMs(1, 28_000, { random: () => 0 })).toBe(29_500)

    // Minimum jitter (random = 0 -> 0.8x), midpoint (0.5 -> 1.0x), maximum (1 -> 1.2x)
    expect(computeRateLimitRetryDelayMs(1, undefined, { random: () => 0 })).toBe(4_000)
    expect(computeRateLimitRetryDelayMs(1, undefined, { random: () => 0.5 })).toBe(5_000)
    expect(computeRateLimitRetryDelayMs(1, undefined, { random: () => 1 })).toBe(6_000)

    expect(computeRateLimitRetryDelayMs(2, undefined, { random: () => 0.5 })).toBe(15_000)
    expect(computeRateLimitRetryDelayMs(3, undefined, { random: () => 0.5 })).toBe(40_000)
    expect(computeRateLimitRetryDelayMs(4, undefined, { random: () => 0.5 })).toBe(60_000)
    expect(computeRateLimitRetryDelayMs(4, undefined, { random: () => 1 })).toBe(72_000)
  })

  it('validates session.status retry payloads in isSessionAgentEvent while staying backward-compatible', () => {
    expect(
      isSessionAgentEvent({
        type: 'session.status',
        status: 'running',
        reason: '429 Too Many Requests',
        retry: {
          turnId: 'turn-1',
          attempt: 1,
          maxAttempts: 4,
          delayMs: 5000,
          retryAtMs: 105000,
          reason: '429 Too Many Requests'
        }
      })
    ).toBe(true)

    expect(
      isSessionAgentEvent({
        type: 'session.status',
        status: 'running',
        retry: {
          turnId: 'turn-1',
          attempt: 0, // invalid (< 1)
          maxAttempts: 4,
          delayMs: 5000,
          retryAtMs: 105000
        }
      })
    ).toBe(false)
  })
})

describe('supervisor rate-limit auto-retry, downstream isolation, interrupt & smart re-send', () => {
  it('re-sends original prompt + attachments when 429 occurs before substantive progress and emits no duplicate user bubble', async () => {
    vi.useFakeTimers()
    try {
      const quotaCalls: number[] = []
      const { supervisor, sessionService, storage, runs } = createRetryHarness({
        random: () => 0.5,
        getQuota: async () => {
          quotaCalls.push(Date.now())
          return ok({
            agentKind: 'claude',
            source: 'active',
            supportsActiveRefresh: true,
            status: 'available',
            windows: [{ id: '5h', label: '5h', remainingPercent: 60, state: 'ok' }],
            updatedAtMs: Date.now()
          })
        }
      })

      const created = await supervisor.createStructuredAgent({
        workspaceId: 'ws-1',
        cwd: '/tmp/ws-1',
        kind: 'claude'
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const sessionId = created.value.sessionId
      const run = runs[0]!
      run.emit({ type: 'agent.session_bound', externalSessionId: 'ext-1', resumable: true })

      const fakeAttachment: ResolvedChatAttachment = {
        id: 'att_1',
        name: 'spec.md',
        mimeType: 'text/markdown',
        size: 120,
        kind: 'file',
        path: '/tmp/spec.md'
      }

      const sentRes = await supervisor.sendTurn(sessionId, 'Implement feature X', {
        attachments: [fakeAttachment]
      })
      expect(sentRes.ok).toBe(true)

      // Only thinking delta occurred before 429 (0 tools, 0 assistant text)
      run.emit({
        type: 'message.delta',
        turnId: 'hop-turn-1',
        messageId: 'th-1',
        role: 'thinking',
        delta: 'Planning...'
      })
      run.emit({
        type: 'turn.finished',
        turnId: 'hop-turn-1',
        outcome: 'failed',
        errorMessage: '429 Too Many Requests: retry after 6s'
      })
      run.emit({
        type: 'session.status',
        status: 'error',
        reason: '429 Too Many Requests: retry after 6s'
      })

      // Session remains running (no leaked turn.finished or error status), background quota refresh triggered
      await Promise.resolve()
      expect(sessionService.getSession(sessionId)?.status).toBe('running')
      expect(quotaCalls).toHaveLength(1)
      const midEvents = storage.listAgentEvents(sessionId).map((e) => e.event)
      expect(midEvents.filter((e) => e.type === 'turn.finished')).toHaveLength(0)
      const retryStatus = midEvents.at(-1)
      expect(retryStatus).toMatchObject({
        type: 'session.status',
        status: 'running',
        retry: {
          turnId: 'hop-turn-1',
          attempt: 1,
          maxAttempts: 4,
          delayMs: 7_500 // 6000 + 1500 buffer
        }
      })

      // Advance 7.5s -> triggers retry hop 1 with original prompt + original attachments
      await vi.advanceTimersByTimeAsync(7_500)
      expect(run.sentTurns).toHaveLength(2)
      expect(run.sentTurns[1]).toMatchObject({
        content: 'Implement feature X',
        attachments: [fakeAttachment]
      })

      // Hop 1 completes using local turnId hop-turn-2 -> rewritten to canonical hop-turn-1!
      run.emit({
        type: 'message.delta',
        turnId: 'hop-turn-2',
        messageId: 'msg-1',
        role: 'assistant',
        delta: 'Feature X implemented.'
      })
      run.emit({
        type: 'turn.finished',
        turnId: 'hop-turn-2',
        outcome: 'completed'
      })

      expect(sessionService.getSession(sessionId)?.status).toBe('idle')
      const allEvents = storage.listAgentEvents(sessionId).map((e) => e.event)
      // Strictly ONE turn.started (no duplicate user bubble!) and ONE final turn.finished
      const turnStarts = allEvents.filter((e) => e.type === 'turn.started')
      const turnFinishes = allEvents.filter((e) => e.type === 'turn.finished')
      expect(turnStarts).toHaveLength(1)
      expect(turnFinishes).toEqual([
        {
          type: 'turn.finished',
          turnId: 'hop-turn-1',
          outcome: 'completed'
        }
      ])
      expect(supervisor.readLatestSummary(sessionId)).toMatchObject({
        ok: true,
        value: {
          turnId: 'hop-turn-1',
          userPrompt: 'Implement feature X',
          assistantReply: 'Feature X implemented.'
        }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends continuation prompt when partial progress exists, wakes exited resumable process, and resets attempt counter on new progress', async () => {
    vi.useFakeTimers()
    try {
      const { supervisor, sessionService, storage, runs } = createRetryHarness({
        random: () => 0.5,
        maxAttempts: 2,
        backoffStepsMs: [2_000, 4_000]
      })

      const created = await supervisor.createStructuredAgent({
        workspaceId: 'ws-2',
        cwd: '/tmp/ws-2',
        kind: 'claude'
      })
      if (!created.ok) throw new Error('create failed')
      const sessionId = created.value.sessionId
      const run0 = runs[0]!
      run0.emit({ type: 'agent.session_bound', externalSessionId: 'claude-sess-99', resumable: true })

      await supervisor.sendTurn(sessionId, 'Very long initial specification prompt...')

      // Partial progress (a tool call) happens before first 429, and process also exits!
      run0.emit({
        type: 'tool.started',
        turnId: 'hop-turn-1',
        toolCallId: 'tool-a',
        toolName: 'edit_file',
        input: { path: 'a.ts' }
      })
      run0.emit({
        type: 'tool.finished',
        turnId: 'hop-turn-1',
        toolCallId: 'tool-a',
        ok: true,
        outputSummary: 'Edited a.ts'
      })
      run0.emit({
        type: 'turn.finished',
        turnId: 'hop-turn-1',
        outcome: 'failed',
        errorMessage: '529 overloaded_error'
      })
      run0.emit({
        type: 'agent.exited',
        agentKind: 'claude',
        exitCode: 1,
        confirmed: true
      })

      // Subprocess exited, yet session stays running during backoff wait and retains interrupt capability!
      expect(sessionService.getSession(sessionId)?.status).toBe('running')
      expect(sessionService.getSession(sessionId)?.capabilities).toContain('interrupt')

      // Attempt 1/2 fires at 2000ms -> automatically spawns --resume and sends continuation prompt!
      await vi.advanceTimersByTimeAsync(2_000)
      expect(runs).toHaveLength(2)
      const run1 = runs[1]!
      expect(run1.resumeExternalSessionId).toBe('claude-sess-99')
      expect(run1.sentTurns[0]?.content).toBe(RATE_LIMIT_CONTINUE_PROMPT)

      // Attempt 1 hits 429 again WITHOUT new progress -> Attempt 2/2 (4000ms)
      const hop1TurnId = `${storage.listAgentEvents(sessionId).length}-unused`
      void hop1TurnId
      // Note: bindLiveSession on resume prefixes local turnId; mock adapter emitted 'hop-turn-1'
      run1.emit({
        type: 'turn.finished',
        turnId: 'hop-turn-1',
        outcome: 'failed',
        errorMessage: '529 overloaded_error'
      })
      await vi.advanceTimersByTimeAsync(4_000)
      expect(run1.sentTurns).toHaveLength(2)
      expect(run1.sentTurns[1]?.content).toBe(RATE_LIMIT_CONTINUE_PROMPT)

      // Attempt 2 makes NEW substantive progress (assistant output) before hitting 429 -> resets counter back to 1/2!
      run1.emit({
        type: 'message.delta',
        turnId: 'hop-turn-2',
        messageId: 'm1',
        role: 'assistant',
        delta: 'Step 2 done. '
      })
      run1.emit({
        type: 'turn.finished',
        turnId: 'hop-turn-2',
        outcome: 'failed',
        errorMessage: '429 rate_limit_exceeded'
      })
      const latestRetryEvent = storage.listAgentEvents(sessionId).at(-1)?.event
      expect(latestRetryEvent).toMatchObject({
        type: 'session.status',
        status: 'running',
        retry: { attempt: 1, maxAttempts: 2, delayMs: 2_000 }
      })

      // Advance 2000ms and finish!
      await vi.advanceTimersByTimeAsync(2_000)
      run1.emit({
        type: 'message.delta',
        turnId: 'hop-turn-3',
        messageId: 'm1',
        role: 'assistant',
        delta: 'All done!'
      })
      run1.emit({
        type: 'turn.finished',
        turnId: 'hop-turn-3',
        outcome: 'completed'
      })

      expect(sessionService.getSession(sessionId)?.status).toBe('idle')
      const events = storage.listAgentEvents(sessionId).map((e) => e.event)
      expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1)
      expect(supervisor.readLatestSummary(sessionId)).toMatchObject({
        ok: true,
        value: {
          assistantReply: 'Step 2 done. All done!',
          toolCount: 1
        }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops retrying after 4 consecutive attempts without progress, enters error status without locking send/wake, and isolates downstream queue/worker/evolution during retries', async () => {
    vi.useFakeTimers()
    const auxDb = new DatabaseSync(':memory:')
    onTestFinished(() => auxDb.close())
    try {
      const { supervisor, sessionService, storage, eventBus, runs } = createRetryHarness({
        random: () => 0.5
      })

      // Wire downstream WorkerService, MessageQueue, and EvolutionService
      const workers = createWorkerService(':memory:', eventBus)
      onTestFinished(() => workers.close())

      let evoRuns = 0
      const evolution = createEvolutionService({
        debounceMs: 0,
        listBots: () => [],
        getBot: (id) =>
          id === 'bot_1'
            ? {
                botId: 'bot_1',
                name: 'Bot',
                purpose: '',
                agentKind: 'claude',
                homePath: '/tmp/nonexistent-evo-home',
                createdAtMs: 1,
                updatedAtMs: 1
              }
            : undefined,
        getSession: (id) => sessionService.getSession(id),
        listSessionsByBot: () => [],
        listAgentEvents: (id, after) => storage.listAgentEvents(id, after),
        getBotMemory: async () =>
          ok({
            botId: 'bot_1',
            soulMarkdown: '',
            memoryMarkdown: '',
            soulHash: 'a',
            memoryHash: 'b',
            overriddenInstructionFiles: [],
            noteFiles: []
          }),
        setBotMemory: async () => err(createHarborError('UNAVAILABLE', 'stub')),
        manageBotNote: async () => ({ name: 'n.md', text: '', version: '1', files: [] }),
        runReplyOnlyTurn: async () => {
          evoRuns += 1
          return err(createHarborError('INTERNAL', 'should not run during retry'))
        }
      })
      onTestFinished(() => evolution.dispose())
      eventBus.subscribe((ev) => {
        if (ev.kind === 'agent' && ev.payload.event.type === 'turn.finished') {
          evolution.notifyBotTurnFinished(ev.payload.sessionId, ev.payload.seq)
        }
      })

      const parentRes = await supervisor.createStructuredAgent({
        workspaceId: '__harbor_bots__',
        cwd: '/tmp/bot-home',
        kind: 'claude',
        botId: 'bot_1'
      })
      const workerRes = await supervisor.createStructuredAgent({
        workspaceId: 'ws-w',
        cwd: '/tmp/ws-w',
        kind: 'claude',
        createdBySessionId: parentRes.ok ? parentRes.value.sessionId : null,
        createdByBotId: 'bot_1'
      })
      if (!parentRes.ok || !workerRes.ok) throw new Error('setup failed')
      const parentId = parentRes.value.sessionId
      const workerId = workerRes.value.sessionId
      const workerRun = runs[1]!
      workerRun.emit({ type: 'agent.session_bound', externalSessionId: 'w-ext', resumable: true })

      const dispatch = workers.start({
        workerSessionId: workerId,
        parentSessionId: parentId,
        botId: 'bot_1',
        requestId: 'req-w-1',
        title: 'Run task',
        beforeSeq: storage.lastAgentSeq(workerId),
        source: 'bot'
      })

      const queues = createMessageQueues(auxDb)
      const queueTurn = (sid: string) => {
        const start = storage.latestAgentEvent(sid, 'turn.started')
        const end = storage.latestAgentEvent(sid, 'turn.finished')
        if (!start) return { seq: 0 }
        if (end && end.seq > start.seq && end.event.type === 'turn.finished') {
          return { seq: start.seq, outcome: end.event.outcome }
        }
        return { seq: start.seq }
      }
      const queueHandler = createQueueHandler(
        {
          deps: {
            queues,
            queueTurn,
            sessionService,
            agentSupervisor: supervisor
          },
          denied: () => undefined
        } as unknown as DispatcherContext,
        async (id, params, beforeSend) => {
          const res = await supervisor.sendTurn(
            String(params.sessionId),
            String(params.content),
            beforeSend ? { beforeSend } : undefined
          )
          return res.ok ? { id, result: {} } : { id, error: res.error }
        }
      )
      onTestFinished(() => queueHandler.dispose())

      await supervisor.sendTurn(workerId, 'Execute build')
      // Enqueue a follow-up message while running
      await queueHandler.handle({
        id: 'q1',
        params: {
          sessionId: workerId,
          action: 'add',
          content: 'Queued follow-up',
          version: queues.get(workerId).version
        },
        conn: { transport: 'ws', clientKind: 'frontend' }
      } as unknown as RpcCallContext)

      // 4 consecutive 429 failures -> attempts 1..4 at 5s, 15s, 40s, 60s
      const expectedDelays = [5_000, 15_000, 40_000, 60_000]
      for (let i = 0; i < 4; i += 1) {
        workerRun.emit({
          type: 'turn.finished',
          turnId: `hop-turn-${i + 1}`,
          outcome: 'failed',
          errorMessage: '429 Too Many Requests'
        })
        await vi.advanceTimersByTimeAsync(1_000)
        // Downstream isolation checks during retry wait:
        expect(queues.get(workerId).paused).toBeUndefined()
        expect(workers.get(dispatch.dispatchId)?.status).toBe('running')
        expect(evoRuns).toBe(0)

        await vi.advanceTimersByTimeAsync(expectedDelays[i]! - 1_000)
      }

      expect(workerRun.sentTurns).toHaveLength(5) // 1 initial + 4 retries

      // 5th consecutive 429 exhausts maxAttempts=4 -> finally fails!
      workerRun.emit({
        type: 'turn.finished',
        turnId: 'hop-turn-5',
        outcome: 'failed',
        errorMessage: '429 Too Many Requests'
      })
      // Subprocess also exits after failure
      workerRun.emit({
        type: 'agent.exited',
        agentKind: 'claude',
        exitCode: 1,
        confirmed: true
      })

      await vi.advanceTimersByTimeAsync(700)
      const failedSession = sessionService.getSession(workerId)!
      expect(failedSession.status).toBe('error')
      expect(failedSession.runtimeState).toBe('failed')
      // Session is NOT locked: send, configure, archive, rename remain available!
      expect(failedSession.capabilities).toEqual(
        expect.arrayContaining(['rename', 'send', 'configure', 'archive'])
      )
      expect(workers.get(dispatch.dispatchId)?.status).toBe('failed')
      expect(queues.get(workerId).paused).toBe('failed')

      // Waking from error status via sendTurn spawns --resume and transitions back to running!
      const wakeSend = await supervisor.sendTurn(workerId, 'Manual retry after cooldown')
      expect(wakeSend.ok).toBe(true)
      expect(runs).toHaveLength(3)
      expect(runs[2]!.resumeExternalSessionId).toBe('w-ext')
      expect(sessionService.getSession(workerId)?.status).toBe('running')
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels pending retry timer immediately on interrupt without firing delayed retry hop', async () => {
    vi.useFakeTimers()
    try {
      const { supervisor, sessionService, storage, runs } = createRetryHarness({
        random: () => 0.5
      })
      const created = await supervisor.createStructuredAgent({
        workspaceId: 'ws-int',
        cwd: '/tmp/ws-int',
        kind: 'claude'
      })
      if (!created.ok) throw new Error('create failed')
      const sessionId = created.value.sessionId
      const run = runs[0]!

      await supervisor.sendTurn(sessionId, 'Start job')
      run.emit({
        type: 'turn.finished',
        turnId: 'hop-turn-1',
        outcome: 'failed',
        errorMessage: '429 Too Many Requests: retry after 30s'
      })
      expect(sessionService.getSession(sessionId)?.status).toBe('running')

      // User clicks Stop / Interrupt at second 2 of 31.5s wait
      await vi.advanceTimersByTimeAsync(2_000)
      const intRes = await supervisor.sendTurn(sessionId, '', { interrupt: true })
      expect(intRes.ok).toBe(true)
      expect(sessionService.getSession(sessionId)?.status).toBe('idle')

      const events = storage.listAgentEvents(sessionId).map((e) => e.event)
      expect(events.filter((e) => e.type === 'turn.finished')).toEqual([
        {
          type: 'turn.finished',
          turnId: 'hop-turn-1',
          outcome: 'interrupted'
        }
      ])

      // Advancing past 35s must NEVER fire the cancelled retry timer
      await vi.advanceTimersByTimeAsync(35_000)
      expect(run.sentTurns).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
