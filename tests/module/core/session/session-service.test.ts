import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createHarborError, err, ok } from '@harbor/contracts'
import type {
  AgentEventEnvelope,
  IPtyRuntime,
  ServerEvent,
  SessionId
} from '@harbor/contracts'
import { createEventBus } from '../../../../core/event-bus/index.js'
import { createSqliteStorage } from '../../../../core/storage/index.js'
import { createSessionService } from '../../../../core/session/index.js'

function createTestStorage() {
  const storage = createSqliteStorage(':memory:')
  onTestFinished(() => storage.close())
  return storage
}

function createPtyStub(liveSessionIds: SessionId[] = []): IPtyRuntime & {
  killMock: ReturnType<typeof vi.fn>
} {
  const live = new Set<SessionId>(liveSessionIds)
  const killMock = vi.fn(async (sessionId: SessionId) => {
    if (!live.has(sessionId)) {
      return err(createHarborError('NOT_FOUND', `PTY session "${sessionId}" not found`))
    }
    live.delete(sessionId)
    return ok(undefined)
  })

  return {
    killMock,
    create: async ({ sessionId, cwd, cols, rows }) => {
      live.add(sessionId)
      return ok({
        sessionId,
        snapshotAnsi: '',
        seq: 1,
        cols,
        rows,
        fgPgid: 100,
        title: 'zsh',
        cwd
      })
    },
    attach: async () => err(createHarborError('NOT_FOUND', 'stub')),
    detach: () => {},
    write: () => ok(undefined),
    fencedWrite: () => ok(undefined),
    resize: () => ok(undefined),
    pause: () => ok(undefined),
    resume: () => ok(undefined),
    kill: killMock,
    inspectForeground: async () => err(createHarborError('NOT_FOUND', 'stub')),
    listSessionIds: () => [...live],
    onData: () => () => {},
    onExit: () => () => {},
    dispose: async () => {}
  }
}

describe('persistent session lifecycle', () => {
  it('archives project children while leaving Bot correspondents independent', async () => {
    const service = createSessionService({
      storage: createTestStorage(), eventBus: createEventBus(), ptyRuntime: createPtyStub()
    })
    onTestFinished(() => service.dispose())
    const base = { workspaceId: '__harbor_bots__', cwd: '/tmp/ws', agentMode: 'structured',
      agentKind: 'claude', status: 'exited' } as const
    const parent = service.createAgentSessionRecord({ ...base, botId: 'a' })
    const origin = { ...base, createdBySessionId: parent.sessionId, createdByBotId: 'a' }
    const child = service.createAgentSessionRecord({ ...origin, workspaceId: 'ws' })
    const peer = service.createAgentSessionRecord({ ...origin, botId: 'b' })
    expect((await service.archiveSession(parent.sessionId)).ok).toBe(true)
    expect(service.getSession(child.sessionId)?.management).toBe('archived')
    expect(service.getSession(peer.sessionId)?.management).toBe('active')
  })

  it('takes one snapshot per list and checks live Bot ownership on individual reads', () => {
    const storage = createTestStorage()
    const ptyRuntime = createPtyStub(['live'])
    const service = createSessionService({ storage, eventBus: createEventBus(), ptyRuntime })
    onTestFinished(() => service.dispose())
    for (const sessionId of ['live', 'main', 'other']) {
      service.createAgentSessionRecord({
        sessionId, workspaceId: 'ws', cwd: '/unused', agentMode: 'pty', agentKind: 'generic', status: 'exited'
      })
    }
    storage.upsertBot!({
      botId: 'bot', name: 'test', purpose: '', homePath: '/unused',
      agentKind: 'generic', createdAtMs: 1, updatedAtMs: 1
    })
    const bots = vi.spyOn(storage, 'listBots')
    const ptys = vi.spyOn(ptyRuntime, 'listSessionIds')
    const listed = new Map(service.listSessions('ws').map(s => [s.sessionId, s.capabilities]))
    expect(listed.get('live')).toContain('attach')
    expect(listed.get('main')).toContain('archive')
    expect(listed.get('other')).toContain('archive')
    expect(ptys).toHaveBeenCalledTimes(1)
    expect(service.getSession('main')?.capabilities).toContain('archive')
    storage.deleteBot!('bot')
    expect(service.getSession('main')?.capabilities).toContain('archive')
    expect(bots).toHaveBeenCalledTimes(1)
    expect(service.listSessions().find(s => s.sessionId === 'main')?.capabilities).toContain('archive')
  })

  it('commits the event and projected state without notifications, even on a rejected write', () => {
    const storage = createTestStorage()
    const eventBus = createEventBus()
    const service = createSessionService({ storage, eventBus, ptyRuntime: createPtyStub() })
    try {
      const { sessionId, workspaceId } = service.createAgentSessionRecord({
        workspaceId: 'ws', cwd: '/unused', agentMode: 'structured', agentKind: 'generic'
      })
      const published = vi.fn()
      eventBus.subscribe(published)
      const env: AgentEventEnvelope = {
        sessionId, workspaceId, seq: 1, timestampMs: 1, event: { type: 'session.status', status: 'idle' }
      }
      expect(service.commitAgentEvent({ ...env, workspaceId: 'other' }, null).ok).toBe(false)
      expect(service.commitAgentEvent({ ...env, seq: 2 }, { status: 'idle' }).ok).toBe(false)
      expect(storage.lastAgentSeq(sessionId)).toBe(0)
      expect(storage.getSession(sessionId)?.status).toBe('running')
      expect(service.commitAgentEvent(env, { status: 'idle' })).toMatchObject({
        ok: true, value: { status: 'idle', runtimeState: 'online', activity: 'idle' }
      })
      expect(storage.getSession(sessionId)?.status).toBe('idle')
      const original = storage.getSession(sessionId)
      expect(service.commitAgentEvent({ ...env, seq: 2, event: { type: 'config.updated', options: [] } }, null).ok)
        .toBe(true)
      expect(storage.getSession(sessionId)).toEqual(original)
      expect(storage.lastAgentSeq(sessionId)).toBe(2)
      expect(published).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it('reconciles a damaged physical tail once on startup without replaying any session history', () => {
    const storage = createTestStorage()
    const service = createSessionService({ storage, eventBus: createEventBus(), ptyRuntime: createPtyStub() })
    try {
      const { sessionId, workspaceId } = service.createAgentSessionRecord({
        workspaceId: 'ws', cwd: '/unused', agentMode: 'structured', agentKind: 'generic'
      })
      storage.appendAgentEvent({
        sessionId, workspaceId, seq: 40, timestampMs: 1,
        event: { type: 'turn.started', turnId: '' }
      })
      const exhausted = service.createAgentSessionRecord({
        workspaceId, cwd: '/unused', agentMode: 'structured', agentKind: 'generic'
      })
      storage.appendAgentEvent({
        sessionId: exhausted.sessionId, workspaceId, seq: Number.MAX_SAFE_INTEGER, timestampMs: 1,
        event: { type: 'turn.started', turnId: '' }
      })
      const fullReplay = vi.spyOn(storage, 'listAgentEvents').mockImplementation(() => {
        throw new Error('Startup may only inspect the tail')
      })
      expect(service.markStaleSessionsExited()).toBe(2)
      expect(service.markStaleSessionsExited()).toBe(0)
      expect(storage.lastAgentSeq(exhausted.sessionId)).toBe(Number.MAX_SAFE_INTEGER)
      expect(service.getSession(exhausted.sessionId)?.status).toBe('exited')
      expect(storage.latestAgentEvent(sessionId)).toMatchObject({
        seq: 41, event: { type: 'session.status', status: 'exited' }
      })
      expect(storage.readAgentHistory(sessionId, { afterSeq: 39 }).gaps)
        .toEqual([{ fromSeq: 40, toSeq: 40, reason: 'invalid' }])
      expect(fullReplay).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it('requires explicit stop, archive, then confirmation to delete a PTY', async () => {
    const storage = createTestStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const events: ServerEvent[] = []
    eventBus.subscribe((event) => {
      events.push(event)
    })

    const created = await sessionService.createTerminalSession({
      workspaceId: 'ws_1',
      cwd: '/tmp/ws'
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const { sessionId } = created.value.session
    expect((await sessionService.archiveSession(sessionId)).ok).toBe(false)
    expect((await sessionService.deleteSession(sessionId, true)).ok).toBe(false)
    expect(ptyRuntime.killMock).not.toHaveBeenCalled()
    expect((await sessionService.stopSession(sessionId)).ok).toBe(true)
    expect((await sessionService.stopSession(sessionId)).ok).toBe(true)
    expect(ptyRuntime.killMock).toHaveBeenCalledTimes(1)
    expect(sessionService.getSession(sessionId)?.runtimeState).toBe('stopped')
    expect((await sessionService.archiveSession(sessionId)).ok).toBe(true)
    expect((await sessionService.deleteSession(sessionId, false)).ok).toBe(false)
    expect((await sessionService.deleteSession(sessionId, true)).ok).toBe(true)
    expect(sessionService.getSession(sessionId)).toBeUndefined()
    expect(events).toContainEqual({
      kind: 'session',
      payload: { type: 'session.removed', sessionId }
    })

    sessionService.dispose()
  })

  it('retains archived records during startup reconciliation, restores without processes and ignores stale writes', async () => {
    const storage = createTestStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const record = sessionService.createAgentSessionRecord({
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      agentMode: 'structured',
      agentKind: 'claude',
      status: 'exited'
    })

    const events: ServerEvent[] = []
    eventBus.subscribe((event) => {
      events.push(event)
    })

    const id = record.sessionId
    expect((await sessionService.archiveSession(id)).ok).toBe(true)
    expect((await sessionService.archiveSession(id)).ok).toBe(true)
    expect(sessionService.updateAgentState(id, { status: 'running' }).ok).toBe(false)
    expect(sessionService.markStaleSessionsExited()).toBe(0)
    expect((await sessionService.restoreSession(id)).ok).toBe(true)
    expect((await sessionService.restoreSession(id)).ok).toBe(true)
    expect(sessionService.getSession(id)).toMatchObject({ management: 'active', runtimeState: 'exited' })
    expect((await sessionService.deleteSession(id, true)).ok).toBe(false)
    expect((await sessionService.archiveSession(id)).ok).toBe(true)
    expect((await sessionService.deleteSession(id, true)).ok).toBe(true)
    expect(sessionService.updateAgentState(id, { title: 'stale' }).ok).toBe(false)
    expect(events.map(e => e.kind === 'session' && e.payload.type)).toEqual([
      'session.archived', 'session.restored', 'session.archived', 'session.removed'
    ])
    expect(ptyRuntime.killMock).not.toHaveBeenCalled()
    expect(sessionService.getSession(record.sessionId)).toBeUndefined()
    expect(events).toContainEqual({
      kind: 'session',
      payload: { type: 'session.removed', sessionId: record.sessionId }
    })

    const missing = await sessionService.deleteSession(id, true)
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND')
    }

    sessionService.dispose()
  })

  it('rejects conflicting definitions, busy agents, unsupported resume and stale cleanup', async () => {
    const deps = { storage: createTestStorage(), eventBus: createEventBus(), ptyRuntime: createPtyStub() }
    const type = { kind: 'agent', runtimes: ['structured'] } as const
    expect(() => createSessionService({ ...deps, types: [type, type] })).toThrow(/duplicate/)
    const service = createSessionService({ ...deps, types: [type] })
    expect((await service.createTerminalSession({ cwd: '/tmp', workspaceId: 'ws' })).ok).toBe(false)
    let live = true
    const driver = { kind: 'structured' as const, isLive: () => live, supportsResume: () => false,
      stop: async () => ok(undefined) }
    const unload = service.registerRuntime(driver)
    expect(() => service.registerRuntime(driver)).toThrow(/Duplicate/)
    const { sessionId } = service.createAgentSessionRecord({
      workspaceId: 'ws', cwd: '/tmp', agentMode: 'structured', agentKind: 'generic',
      status: 'idle', resumable: true, externalSessionId: 'external'
    })
    expect(unload().ok).toBe(false)
    for (const status of ['idle', 'running', 'waiting_input', 'waiting_approval'] as const) {
      service.updateAgentState(sessionId, { status })
      expect((await service.archiveSession(sessionId)).ok).toBe(false)
    }
    live = false
    expect(unload().ok).toBe(true)
    expect(service.canStartRuntime('agent', 'structured')).toBe(false)
    service.registerRuntime(driver)
    expect(unload().ok).toBe(true)
    expect(service.canStartRuntime('agent', 'structured')).toBe(true)
    service.dispose()
  })

  it('marks stale persisted sessions without live PTYs as exited while preserving live and exited ones', () => {
    const storage = createTestStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub(['sess_live'])
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const now = Date.now() - 10_000
    storage.upsertSession({
      sessionId: 'sess_stale_running',
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      title: 'Stale running',
      agentMode: 'structured',
      agentKind: 'antigravity',
      status: 'running',
      cols: 120,
      rows: 36,
      createdAtMs: now,
      updatedAtMs: now
    })
    storage.upsertSession({
      sessionId: 'sess_stale_idle',
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      title: 'Stale idle',
      agentMode: 'none',
      agentKind: null,
      status: 'idle',
      cols: 120,
      rows: 36,
      createdAtMs: now,
      updatedAtMs: now
    })
    storage.upsertSession({
      sessionId: 'sess_live',
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      title: 'Live terminal',
      agentMode: 'none',
      agentKind: null,
      status: 'idle',
      cols: 120,
      rows: 36,
      createdAtMs: now,
      updatedAtMs: now
    })
    storage.upsertSession({
      sessionId: 'sess_already_exited',
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      title: 'Old exited',
      agentMode: 'none',
      agentKind: null,
      status: 'exited',
      cols: 120,
      rows: 36,
      createdAtMs: now,
      updatedAtMs: now
    })

    const count = sessionService.markStaleSessionsExited()
    expect(count).toBe(2)
    expect(sessionService.getSession('sess_stale_running')?.status).toBe('exited')
    expect(sessionService.getSession('sess_stale_idle')?.status).toBe('exited')
    expect(sessionService.getSession('sess_live')?.status).toBe('idle')
    expect(sessionService.getSession('sess_already_exited')?.status).toBe('exited')
    expect(sessionService.getSession('sess_already_exited')?.updatedAtMs).toBe(now)

    sessionService.dispose()
  })

  it('transitions resumable structured sessions with externalSessionId into dormant instead of exited on restart', () => {
    const storage = createTestStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    sessionService.registerRuntime({
      kind: 'structured', isLive: () => false, supportsResume: kind => kind === 'antigravity',
      stop: async () => ok(undefined)
    })
    const now = Date.now() - 5000
    storage.upsertSession({
      sessionId: 'sess_resumable',
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      title: 'Resumable Antigravity',
      agentMode: 'structured',
      agentKind: 'antigravity',
      status: 'idle',
      externalSessionId: 'agy-ext-42',
      resumable: true,
      cols: 120,
      rows: 36,
      createdAtMs: now,
      updatedAtMs: now
    })
    storage.appendAgentEvent({
      seq: 1,
      timestampMs: now,
      sessionId: 'sess_resumable',
      workspaceId: 'ws_1',
      event: {
        type: 'agent.session_bound',
        externalSessionId: 'agy-ext-42',
        resumable: true
      }
    })

    const count = sessionService.markStaleSessionsExited()
    expect(count).toBe(1)
    expect(sessionService.getSession('sess_resumable')?.status).toBe('dormant')
    const events = storage.listAgentEvents('sess_resumable')
    expect(events[events.length - 1]?.event).toEqual({
      type: 'session.status',
      status: 'dormant',
      reason: 'Session hibernated'
    })

    sessionService.dispose()
  })

  it.each([false, true])('records interruption and distinguishes missing output (gap=%s)', (gap) => {
    const storage = createTestStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    sessionService.registerRuntime({
      kind: 'structured', isLive: () => false, supportsResume: kind => kind === 'antigravity',
      stop: async () => ok(undefined)
    })
    const now = Date.now() - 5000
    storage.upsertSession({
      sessionId: 'sess_active_resume',
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      title: 'Running Resumable',
      agentMode: 'structured',
      agentKind: 'antigravity',
      status: 'running',
      externalSessionId: 'agy-ext-99',
      resumable: true,
      cols: 120,
      rows: 36,
      createdAtMs: now,
      updatedAtMs: now
    })
    storage.appendAgentEvent({
      seq: 1,
      timestampMs: now,
      sessionId: 'sess_active_resume',
      workspaceId: 'ws_1',
      event: { type: 'turn.started', turnId: 'turn_1', userPrompt: 'hello' }
    })

    storage.upsertSession({
      sessionId: 'sess_active_end',
      workspaceId: 'ws_1',
      cwd: '/tmp/ws',
      title: 'Approval Nonresumable',
      agentMode: 'structured',
      agentKind: 'claude',
      status: 'waiting_approval',
      resumable: false,
      cols: 120,
      rows: 36,
      createdAtMs: now,
      updatedAtMs: now
    })
    storage.appendAgentEvent({
      seq: 1,
      timestampMs: now,
      sessionId: 'sess_active_end',
      workspaceId: 'ws_1',
      event: { type: 'turn.started', turnId: 'turn_2', userPrompt: 'work' }
    })

    const count = sessionService.markStaleSessionsExited(gap ? new Set(['sess_active_resume']) : undefined)
    expect(count).toBe(2)

    const resumeEvents = storage.listAgentEvents('sess_active_resume')
    expect(resumeEvents[resumeEvents.length - 1]?.event).toEqual({
      type: 'session.status',
      status: 'dormant',
      reason: gap ? 'Daemon restarted; output buffer overflow' : 'Daemon restarted; session hibernated'
    })

    const endEvents = storage.listAgentEvents('sess_active_end')
    expect(endEvents[endEvents.length - 1]?.event).toEqual({
      type: 'session.status',
      status: 'exited',
      reason: 'Daemon restarted; session ended'
    })

    sessionService.dispose()
  })
})
