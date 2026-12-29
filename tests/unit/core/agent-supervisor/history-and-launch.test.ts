import { describe, expect, it, vi } from 'vitest'
import { createHarborError, err } from '@harbor/contracts'
import type { IAgentRegistry, ServerEvent } from '@harbor/contracts'
import { createEventBus } from '../../../../core/event-bus/index.js'
import { createSessionService } from '../../../../core/session/index.js'
import { createAgentSupervisor } from '../../../../core/agent-supervisor/index.js'

import { createTestStorage, createPtyStub, createAgentRegistryStub, gate, createRuntimeFixture } from './supervisor-fixture.js'

describe('committed history and runtime authority', () => {
  it('marks an incomplete turn and rejects a summary containing a single oversized event', async () => {
    const storage = createTestStorage()
    const { supervisor, sessionService, callbacks, start } = createRuntimeFixture({ storage })
    try {
      const sessionId = await start()
      callbacks[0]!({ type: 'turn.started', turnId: 't', userPrompt: 'request' })
      const seq = supervisor.lastAgentSeq(sessionId) + 2
      const envelope = { sessionId, workspaceId: 'ws', timestampMs: Date.now(), seq }
      const event = { type: 'message.delta', turnId: 't', messageId: 'm', role: 'assistant', delta: 'partial' } as const
      storage.appendAgentEvent({ ...envelope, event })
      expect(supervisor.readLatestSummary(sessionId)).toMatchObject({
        value: { assistantReply: 'partial', historyIncomplete: true, lastSeq: seq }
      })
      storage.appendAgentEvent({ ...envelope, seq: seq + 1, event: { ...event, delta: 'x'.repeat(2 * 1024 * 1024) } })
      expect(supervisor.readLatestSummary(sessionId)).toMatchObject({ ok: false, error: { code: 'BACKPRESSURE' } })
      expect(supervisor.readAgentHistory(sessionId, { afterSeq: seq }).gaps).toEqual([
        { fromSeq: seq + 1, toSeq: seq + 1, reason: 'oversized' }
      ])
    } finally {
      await supervisor.dispose()
      sessionService.dispose()
    }
  })

  it('does not advance history or retry a delivered approval when persistence fails', async () => {
    const { supervisor, sessionService, eventBus, callbacks, start, storage, calls } = createRuntimeFixture()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const id = await start()
      const before = supervisor.lastAgentSeq(id)
      const facts: ServerEvent[] = []
      const off = eventBus.subscribe(event => facts.push(event))
      const approval = { type: 'approval.requested', requestId: 'approval', action: 'read', title: 'Approve?', detail: {} } as const
      const commit = storage.commitAgentEvent
      const diskFull = () => { throw new Error('disk full') }
      storage.commitAgentEvent = diskFull
      callbacks[0]!(approval)
      storage.commitAgentEvent = commit
      expect(facts).toEqual([])
      expect(log).toHaveBeenCalled()
      expect(supervisor.lastAgentSeq(id)).toBe(before)
      expect(supervisor.pendingApprovalCount(id)).toBe(0)
      expect(sessionService.getSession(id)?.status).toBe('idle')
      expect((await supervisor.approve(id, 'approval', 'deny')).ok).toBe(false)

      callbacks[0]!(approval)
      expect(supervisor.lastAgentSeq(id)).toBe(before + 1)
      expect(facts.map(e => e.kind)).toEqual(['session', 'agent'])
      expect(sessionService.getSession(id)?.status).toBe('waiting_approval')
      expect(supervisor.pendingApprovalCount(id)).toBe(1)
      const page = supervisor.readAgentHistory(id, { afterSeq: before + 1 }, true)
      expect(page.events).toEqual([])
      expect(page.pendingApprovals).toMatchObject([{ seq: before + 1, event: approval }])
      callbacks[0]!({ type: 'turn.finished', turnId: 't', outcome: 'interrupted' })
      expect(supervisor.readAgentHistory(id, {}, true).pendingApprovals).toEqual([])
      expect(supervisor.readLatestSummary(id)).toMatchObject({ value: { pendingApprovals: 0 } })
      expect((await supervisor.approve(id, 'approval', 'allow')).ok).toBe(false)

      callbacks[0]!({ ...approval, requestId: 'delivered' })
      const last = supervisor.lastAgentSeq(id)
      storage.commitAgentEvent = diskFull
      expect(await supervisor.approve(id, 'delivered', 'deny')).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } })
      storage.commitAgentEvent = commit
      expect(supervisor.lastAgentSeq(id)).toBe(last)
      expect(supervisor.readAgentHistory(id, {}, true).pendingApprovals).toEqual([])
      expect(await supervisor.approve(id, 'delivered', 'allow')).toMatchObject({ error: { code: 'CONFLICT' } })
      expect(calls.filter(call => call === 'approve')).toHaveLength(1)
      off()
    } finally {
      log.mockRestore()
      await supervisor.dispose()
      sessionService.dispose()
    }
  })

  it('cancels outstanding waits on shutdown and ignores queued completion callbacks', async () => {
    vi.useFakeTimers()
    const { supervisor, storage, callbacks, start } = createRuntimeFixture()
    try {
      const id = await start()
      const afterSeq = supervisor.lastAgentSeq(id)
      const timed = supervisor.waitForIdle(id, { afterSeq, timeoutMs: 10 })
      await vi.advanceTimersByTimeAsync(10)
      expect(await timed).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
      const waiting = supervisor.waitForIdle(id, { afterSeq })
      const pages = vi.spyOn(storage, 'readAgentHistory')
      callbacks[0]!({ type: 'turn.finished', turnId: 'last', outcome: 'completed' })
      await supervisor.dispose()
      expect(vi.getTimerCount()).toBe(0)
      const cancelled = { ok: false, error: { code: 'CANCELLED' } }
      expect(await waiting).toMatchObject(cancelled)
      expect(await supervisor.waitForIdle(id)).toMatchObject(cancelled)
      expect(pages).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads only the current turn for summary and wait, even over multiple pages, with no full history read', async () => {
    const storage = createTestStorage()
    storage.listAgentEvents = () => { throw new Error('Unexpected full replay') }
    const { supervisor, sessionService, callbacks, start, controls } = createRuntimeFixture({ storage })
    try {
      const id = await start()
      const emit = callbacks[0]!
      emit({ type: 'turn.started', turnId: 'old', userPrompt: 'previous' })
      emit({ type: 'turn.finished', turnId: 'old', outcome: 'completed' })
      const before = supervisor.lastAgentSeq(id)
      emit({ type: 'turn.started', turnId: 'new', userPrompt: 'latest' })
      let settled = false
      const waiting = supervisor.waitForIdle(id, { timeoutMs: 3000 }).then(v => { settled = true; return v })
      emit({ type: 'turn.finished', turnId: 'old', outcome: 'completed' })
      emit({ type: 'turn.finished', turnId: 'old', outcome: 'completed' })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(settled).toBe(false)
      for (let i = 0; i < 503; i++) emit({
        type: 'message.delta', turnId: 'new', role: 'assistant', messageId: 'message', delta: 'a'
      })
      emit({ type: 'tool.started', turnId: 'new', toolName: 'read', toolCallId: 'tool', input: {} })
      const reads = vi.spyOn(storage, 'readAgentHistory')
      emit({ type: 'turn.finished', turnId: 'new', outcome: 'completed' })
      emit({ type: 'session.status', status: 'idle' })
      const summary = await waiting
      const cursors = reads.mock.calls.map(([, query]) => query.afterSeq)
      expect(cursors.length).toBeGreaterThan(1)
      expect(new Set(cursors).size).toBe(cursors.length)
      expect(summary).toMatchObject({ value: {
        turnId: 'new', userPrompt: 'latest', assistantReply: 'a'.repeat(503), toolCount: 1,
        lastSeq: supervisor.lastAgentSeq(id)
      } })
      expect(await supervisor.waitForIdle(id, { afterSeq: before, timeoutMs: 100 })).toEqual(summary)
      emit({ type: 'config.updated', options: [{ id: 'mode', name: 'mode', type: 'select', currentValue: 'x', options: [] }] })
      expect(supervisor.readAgentHistory(id, { limit: 1 }, true).configOptions).toMatchObject([{ id: 'mode' }])
      expect((await supervisor.hibernate(id)).ok).toBe(true)
      const closed = supervisor.readAgentHistory(id, {})
      controls.unavailable = true
      expect(await supervisor.sendTurn(id, 'do not retry')).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
      expect(supervisor.readAgentHistory(id, {})).toEqual(closed)
      expect((await sessionService.archiveSession(id)).ok).toBe(true)
      expect(supervisor.readAgentHistory(id, {})).toEqual(closed)
    } finally {
      await supervisor.dispose()
      sessionService.dispose()
    }
  })
})

it('updates negotiated capabilities and records attachment turns with public metadata only', async () => {
  const { start, callbacks, supervisor, sessionService, storage } = createRuntimeFixture()
  try {
    const id = await start()
    const emit = callbacks[0]!
    const attachmentCapabilities = { images: true, files: false }
    emit({ type: 'agent.detected', agentKind: 'acp', mode: 'structured', confidence: 1,
      detectedBy: 'adapter', attachmentCapabilities })
    expect(sessionService.getSession(id)?.attachmentCapabilities).toEqual(attachmentCapabilities)
    const meta = { id: 'a', kind: 'image', mimeType: 'image/png', size: 80, name: 'a.png' } as const
    const attachments = [{ ...meta, path: '/private/path' }]
    expect((await supervisor.sendTurn(id, 'reply', { attachments })).ok).toBe(true)
    emit({ type: 'turn.started', turnId: 't', userPrompt: 'reply', attachments })
    const saved = storage.listAgentEvents(id).at(-1)!.event
    expect(saved).toMatchObject({ attachments: [meta], userPrompt: 'reply' })
    expect(JSON.stringify(saved)).not.toContain('/private')
  } finally { await supervisor.dispose(); sessionService.dispose() }
})

it('creates lazy blank project conversations without upfront spawning, configures pre-launch model, and survives restart', async () => {
  const { supervisor, sessionService, calls, callbacks, params } = createRuntimeFixture()
  try {
    const created = await supervisor.createStructuredAgent({
      ...params,
      title: '#1',
      lazy: true
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const id = created.value.sessionId
    expect(calls).toEqual([])
    expect(supervisor.hasLiveSession(id)).toBe(false)
    expect(created.value).toMatchObject({
      status: 'dormant',
      runtimeState: 'dormant',
      agentMode: 'structured'
    })
    expect(created.value.capabilities).toEqual(expect.arrayContaining(['send', 'configure', 'archive']))

    expect((await supervisor.setConfigOption(id, 'model', 'gpt-5-codex')).ok).toBe(true)
    expect((await supervisor.setConfigOption(id, 'thought_level', 'high')).ok).toBe(true)
    expect(calls).toEqual([])
    expect(sessionService.getSession(id)?.launch).toMatchObject({
      model: 'gpt-5-codex',
      effort: 'high'
    })

    sessionService.markStaleSessionsExited()
    expect(sessionService.getSession(id)?.status).toBe('dormant')
    expect(sessionService.getSession(id)?.capabilities).toContain('send')

    expect((await supervisor.sendTurn(id, 'Refactor workspace sidebar')).ok).toBe(true)
    expect(calls).toContain('spawn')
    expect(calls).toContain('send')
    callbacks[0]!({
      type: 'turn.started',
      turnId: 't1',
      userPrompt: 'Refactor workspace sidebar'
    })
    expect(sessionService.getSession(id)?.title).toBe('Refactor workspace sidebar')
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('does not acknowledge a dormant-only edit after first spawn captured the launch settings', async () => {
  const { supervisor, sessionService, controls, params, calls } = createRuntimeFixture()
  const spawning = gate()
  controls.beforeSpawn = spawning.promise
  try {
    const created = await supervisor.createStructuredAgent({ ...params, lazy: true, defaultSafetyMode: 'bypass' })
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.sessionId
    const send = supervisor.sendTurn(id, 'first turn')
    await vi.waitFor(() => expect(calls).toContain('spawn'))
    const edit = supervisor.setConfigOption(id, 'mode', 'auto')
    spawning.release()
    expect((await edit).ok).toBe(false)
    expect((await send).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch?.safetyMode).toBe('bypass')
    expect(calls.filter(call => call === 'spawn')).toHaveLength(1)
  } finally {
    spawning.release()
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('persists a runtime native mode for lazy creation', async () => {
  const { supervisor, sessionService, params } = createRuntimeFixture()
  try {
    const created = await supervisor.createStructuredAgent({
      ...params, lazy: true, runtimeNativeMode: { agent: params.kind, value: 'custom-mode' }
    })
    if (!created.ok) throw new Error(created.error.message)
    expect(sessionService.getSession(created.value.sessionId)?.launch?.runtimeNativeMode).toBe('custom-mode')
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('stops before sending when a resumed engine cannot restore explicit effort over stale history', async () => {
  const { supervisor, sessionService, start, callbacks, calls } = createRuntimeFixture()
  try {
    const id = await start()
    callbacks[0]!({ type: 'config.updated', options: [{
      id: 'thought_level', name: 'Thinking', type: 'select', currentValue: 'high',
      options: [{ value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra high' }]
    }] })
    expect(sessionService.updateAgentState(id, { launch: { effort: 'xhigh' } }).ok).toBe(true)
    expect((await supervisor.hibernate(id)).ok).toBe(true)
    const result = await supervisor.sendTurn(id, 'resume')
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(calls).not.toContain('send')
    expect(sessionService.getSession(id)?.status).toBe('dormant')
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('snapshots Bot defaults on creation and keeps only compatible thinking levels on first-turn model changes', async () => {
  const values = { agent: 'fixture', model: 'first', effort: 'high', safetyMode: 'plan' as const }
  const { supervisor, sessionService, params } = createRuntimeFixture({
    defaults: { list: () => [{ scope: 'bot', id: 'b', version: 1, values }], save: () => false }
  })
  try {
    const created = await supervisor.createStructuredAgent({ ...params, botId: 'b', lazy: true })
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.sessionId
    Object.assign(values, { model: 'changed', safetyMode: 'auto' })
    expect(sessionService.getSession(id)?.launch).toMatchObject({ model: 'first', effort: 'high', safetyMode: 'plan' })
    expect((await supervisor.setConfigOption(id, 'model', 'second')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch?.effort).toBe('high')
    expect((await supervisor.setConfigOption(id, 'model', 'cli-default')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch?.effort).toBeUndefined()
    expect(sessionService.getSession(id)?.launch?.model).toBeUndefined()
    expect(values.model).toBe('changed')
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})

it('refreshes expired model catalog via listModels(true) on dormant model switch so compatible effort is never lost, and applies target plugin defaults when switching agent on a blank project session', async () => {
  const storage = createTestStorage()
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

  const listModelsCalls: boolean[] = []
  const codexAdapter = {
    kind: 'codex',
    supportsStructured: true,
    // Simulate 60s TTL cache expired: listModels(false) returns [], listModels(true) fetches real catalog
    listModels: async (refresh = false) => {
      listModelsCalls.push(refresh)
      return refresh
        ? [
            { name: 'gpt-5-codex', levels: ['low', 'medium', 'high'] },
            { name: 'gpt-5-nano', levels: ['low'] }
          ]
        : []
    },
    manifest: {
      kind: 'codex',
      displayName: 'Codex',
      description: 'Codex',
      defaultCommand: 'codex',
      supportsStructured: true,
      supportsPty: true,
      supportsResume: true,
      source: 'builtin' as const
    },
    spawnStructured: async () => err(createHarborError('UNAVAILABLE', 'unused'))
  }
  const claudeAdapter = {
    kind: 'claude',
    supportsStructured: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
    nativeLaunchModes: [{ value: 'claude-native', name: 'Claude Native' }],
    manifest: {
      kind: 'claude',
      displayName: 'Claude',
      description: 'Claude',
      defaultCommand: 'claude',
      supportsStructured: true,
      supportsPty: true,
      supportsResume: true,
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
      source: 'builtin' as const
    },
    spawnStructured: async () => err(createHarborError('UNAVAILABLE', 'unused'))
  }
  const adapters = new Map<string, import('@harbor/contracts').IAgentAdapter>([
    ['codex', codexAdapter],
    ['claude', claudeAdapter]
  ])
  const registry: IAgentRegistry = {
    ...createAgentRegistryStub(),
    getAdapter: (k) => adapters.get(k),
    listKinds: () => [...adapters.keys()],
    listManifests: () => [...adapters.values()].map((a) => a.manifest)
  }

  storage.defaults.save({
    scope: 'agent',
    id: 'codex',
    version: 0,
    values: { model: 'gpt-5-codex', effort: 'high', safetyMode: 'auto' }
  })
  storage.defaults.save({
    scope: 'agent',
    id: 'claude',
    version: 0,
    values: { model: 'claude-sonnet-4-6', effort: 'xhigh', nativeLaunchMode: { agent: 'claude', value: 'claude-native' } }
  })

  const supervisor = createAgentSupervisor({
    storage,
    eventBus,
    sessionService,
    ptyRuntime,
    agentRegistry: registry,
    defaults: storage.defaults
  })
  sessionService.registerRuntime({
    kind: 'structured',
    isLive: supervisor.hasLiveSession,
    supportsResume: supervisor.supportsResume,
    supportsConfigure: supervisor.supportsConfigure,
    hibernate: supervisor.hibernate,
    stop: supervisor.stop
  })
  try {
    const created = await supervisor.createStructuredAgent({
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      kind: 'codex',
      lazy: true
    })
    if (!created.ok) throw new Error(created.error.message)
    const id = created.value.sessionId
    expect(sessionService.getSession(id)?.launch).toMatchObject({
      model: 'gpt-5-codex',
      effort: 'high',
      safetyMode: 'auto'
    })

    // 1. Switch model on dormant session when listModels(false) is empty -> triggers listModels(true) and preserves 'high'!
    expect((await supervisor.setConfigOption(id, 'model', 'gpt-5-codex')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch?.effort).toBe('high')

    // Switch to another model that also supports 'high' -> listModels(false) returns [] -> listModels(true) confirms compatibility!
    await supervisor.setConfigOption(id, 'thought_level', 'low')
    listModelsCalls.length = 0
    expect((await supervisor.setConfigOption(id, 'model', 'gpt-5-nano')).ok).toBe(true)
    expect(listModelsCalls).toEqual([false, true])
    expect(sessionService.getSession(id)?.launch).toMatchObject({
      model: 'gpt-5-nano',
      effort: 'low'
    })

    // Switching to gpt-5-nano when effort was 'high' clears incompatible effort after listModels(true) check
    await supervisor.setConfigOption(id, 'model', 'gpt-5-codex')
    await supervisor.setConfigOption(id, 'thought_level', 'high')
    expect((await supervisor.setConfigOption(id, 'model', 'gpt-5-nano')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch).toEqual({
      model: 'gpt-5-nano',
      safetyMode: 'auto'
    })

    // 2. Switching Agent plugin on a blank firstTurn project session automatically applies target plugin's defaults!
    expect((await supervisor.setConfigOption(id, 'agent', 'claude')).ok).toBe(true)
    const switched = sessionService.getSession(id)
    expect(switched?.agentKind).toBe('claude')
    expect(switched?.launch).toEqual({
      model: 'claude-sonnet-4-6',
      effort: 'xhigh',
      nativeLaunchMode: 'claude-native'
    })

    // And switching text model on dormant Claude session preserves compatible effort via declared effortLevels
    expect((await supervisor.setConfigOption(id, 'model', 'claude-opus-4-6')).ok).toBe(true)
    expect(sessionService.getSession(id)?.launch).toMatchObject({
      model: 'claude-opus-4-6',
      effort: 'xhigh'
    })
  } finally {
    await supervisor.dispose()
    sessionService.dispose()
  }
})
