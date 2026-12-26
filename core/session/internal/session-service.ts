import {
  builtInSessionTypes, createLifecycle, stateFor, type SessionLifecycle, type SessionTypeDefinition
} from './lifecycle.js'
import { randomUUID } from 'node:crypto'
import { createHarborError, err, MAX_SESSION_TITLE_LENGTH, ok, truncateUtf16Safe } from '@harbor/contracts'
import type {
  AgentEventEnvelope,
  AgentKind,
  AgentMode,
  AgentStatus,
  BotId,
  IEventBus,
  IPtyRuntime,
  ISessionStorage,
  Result,
  SessionId,
  SessionRecord,
  TerminalSnapshot,
  WorkspaceId
} from '@harbor/contracts'

export interface SessionServiceOptions {
  readonly archiveBlocker?: (id:string)=>string|undefined
  readonly onSessionArchived?: (session: SessionRecord) => void
  readonly storage: ISessionStorage
  readonly eventBus: IEventBus
  readonly ptyRuntime: IPtyRuntime
  readonly types?: readonly SessionTypeDefinition[]
}

export interface CreateTerminalSessionInput {
  readonly sessionId?: SessionId
  readonly agentKind?: AgentKind
  readonly createdBySessionId?: SessionId | null
  readonly createdByBotId?: BotId
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly cols?: number
  readonly rows?: number
  readonly title?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export interface CreateSessionRecordInput {
  readonly sessionId?: SessionId
  readonly attachmentCapabilities?: SessionRecord['attachmentCapabilities']
  readonly launch?: SessionRecord['launch']
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly title?: string
  readonly agentMode: AgentMode
  readonly agentKind: AgentKind | null
  readonly status?: AgentStatus
  readonly externalSessionId?: string | null
  readonly resumable?: boolean
  readonly botId?: BotId | null
  readonly createdBySessionId?: SessionId | null
  readonly createdByBotId?: BotId | null
  readonly sideOfSessionId?: SessionId | null
  readonly cols?: number
  readonly rows?: number
}

export interface UpdateAgentStateInput {
  readonly attachmentCapabilities?: SessionRecord['attachmentCapabilities']
  readonly launch?: SessionRecord['launch']
  readonly agentMode?: AgentMode
  readonly agentKind?: AgentKind | null
  readonly status?: AgentStatus
  readonly title?: string
  readonly externalSessionId?: string | null
  readonly resumable?: boolean
  readonly botId?: BotId | null
  readonly createdByBotId?: BotId | null
  readonly sideOfSessionId?: SessionId | null
}

export interface TerminalSessionCreated {
  readonly session: SessionRecord
  readonly snapshot: TerminalSnapshot
}

export interface ISessionService extends SessionLifecycle {
  createTerminalSession(input: CreateTerminalSessionInput): Promise<Result<TerminalSessionCreated>>
  createAgentSessionRecord(input: CreateSessionRecordInput): SessionRecord
  attachTerminal(
    sessionId: SessionId,
    cols?: number,
    rows?: number,
    afterSeq?: number
  ): Promise<Result<TerminalSnapshot>>
  detachTerminal(sessionId: SessionId): Result<void>
  resizeTerminal(sessionId: SessionId, cols: number, rows: number): Result<void>
  markStaleSessionsExited(replayGaps?: ReadonlySet<SessionId>): number
  listSessions(workspaceId?: WorkspaceId): readonly SessionRecord[]
  listSideSessions(parentId: SessionId): readonly SessionRecord[]
  touchSession(sessionId: SessionId, minIntervalMs?: number): void
  getSession(sessionId: SessionId): SessionRecord | undefined
  promoteSideChat(sessionId: SessionId): Result<SessionRecord>
  updateAgentState(sessionId: SessionId, patch: UpdateAgentStateInput): Result<SessionRecord>
  /** Commits without publishing. The supervisor owns post-commit notifications. */
  commitAgentEvent(envelope: AgentEventEnvelope, patch: UpdateAgentStateInput | null): Result<SessionRecord>
  dispose(): void
}

const DEFAULT_COLS = 120
const DEFAULT_ROWS = 36

export function createSessionService(options: SessionServiceOptions): ISessionService {
  const { storage, eventBus, ptyRuntime } = options

  function hasNoConversation(sessionId: SessionId, lastSeq: number) {
    const events = storage.listAgentEvents(sessionId)
    return events.length === lastSeq && events.every(({ event, seq }, index) =>
      seq === index + 1 && (event.type === 'agent.detected' || event.type === 'config.updated' ||
        (event.type === 'session.status' && ['idle', 'exited', 'dormant'].includes(event.status))))
  }

  const { save, project, canResume, ...lifecycle } = createLifecycle(
    storage,
    eventBus,
    options.types ?? builtInSessionTypes,
    options.archiveBlocker,
    options.onSessionArchived
  )
  lifecycle.registerRuntime({
    kind: 'pty',
    isLive: id => ptyRuntime.listSessionIds().includes(id),
    stop: (id, signal) => ptyRuntime.kill(id, signal)
  })
  const unsubscribeExit = ptyRuntime.onExit((exitEvent) => {
    const existing = storage.getSession(exitEvent.sessionId)
    if (!existing || existing.management === 'archived' || existing.status === 'exited') return
    save({ ...existing, status: 'exited', runtimeState: 'exited', updatedAtMs: Date.now() }, 'session.updated')

    eventBus.publish({
      kind: 'session',
      payload: {
        type: 'session.exited',
        sessionId: exitEvent.sessionId,
        exitCode: exitEvent.exitCode
      }
    })
  })

  function prepareAgentState(sessionId: SessionId, patch: UpdateAgentStateInput | null): Result<SessionRecord> {
    const existing = storage.getSession(sessionId)
    if (!existing) {
      return err(createHarborError('NOT_FOUND', `Session not found: ${sessionId}`))
    }

    if (existing.management === 'archived' || existing.runtimeState === 'stopped') {
      return err(createHarborError('CONFLICT', 'Cannot update an archived or stopped session'))
    }
    if (!patch) return ok(existing)
    const updated: SessionRecord = {
      ...existing,
      runtimeState: stateFor(patch.status ?? existing.status),
      agentMode: patch.agentMode !== undefined ? patch.agentMode : existing.agentMode,
      attachmentCapabilities: patch.attachmentCapabilities ?? existing.attachmentCapabilities,
      launch: patch.launch !== undefined ? patch.launch : existing.launch,
      agentKind: patch.agentKind !== undefined ? patch.agentKind : existing.agentKind,
      status: patch.status !== undefined ? patch.status : existing.status,
      title: patch.title !== undefined ? patch.title : existing.title,
      externalSessionId:
        patch.externalSessionId !== undefined
          ? patch.externalSessionId
          : existing.externalSessionId,
      resumable: patch.resumable !== undefined ? patch.resumable : existing.resumable,
      botId: patch.botId !== undefined ? patch.botId : existing.botId,
      createdByBotId:
        patch.createdByBotId !== undefined ? patch.createdByBotId : existing.createdByBotId,
      ...(patch.sideOfSessionId !== undefined
        ? patch.sideOfSessionId
          ? { sideOfSessionId: patch.sideOfSessionId }
          : { sideOfSessionId: undefined }
        : existing.sideOfSessionId
          ? { sideOfSessionId: existing.sideOfSessionId }
          : {}),
      updatedAtMs: Date.now()
    }
    return ok(updated)
  }

  return {
    ...lifecycle,
    async createTerminalSession(
      input: CreateTerminalSessionInput
    ): Promise<Result<TerminalSessionCreated>> {
      if (!input.workspaceId || input.workspaceId.trim() === '') {
        return err(createHarborError('INVALID_ARGUMENT', 'workspaceId must not be empty'))
      }
      if (!input.cwd || input.cwd.trim() === '') {
        return err(createHarborError('INVALID_ARGUMENT', 'cwd must not be empty'))
      }

      const sessionKind = input.agentKind ? 'agent' : 'terminal'
      if (!lifecycle.canStartRuntime(sessionKind, 'pty')) {
        return err(createHarborError('UNAVAILABLE', 'PTY runtime unavailable'))
      }
      const cols = input.cols ?? DEFAULT_COLS
      const rows = input.rows ?? DEFAULT_ROWS
      if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
        return err(createHarborError('INVALID_ARGUMENT', 'cols and rows must be positive integers'))
      }

      const sessionId: SessionId = input.sessionId ?? `sess_${randomUUID()}`
      const created = await ptyRuntime.create({
        sessionId,
        cwd: input.cwd,
        cols,
        rows,
        command: input.command,
        args: input.args,
        env: input.env
      })

      if (!created.ok) {
        return created
      }

      const now = Date.now()
      const live = ptyRuntime.listSessionIds().includes(sessionId)
      const session: SessionRecord = {
        sessionId, sessionKind, runtimeKind: 'pty', management: 'active',
        runtimeState: live ? 'online' : 'exited',
        workspaceId: input.workspaceId,
        cwd: created.value.cwd || input.cwd,
        title: truncateUtf16Safe(
          input.title?.trim() || created.value.title?.trim() || 'Terminal',
          MAX_SESSION_TITLE_LENGTH
        ),
        agentMode: input.agentKind ? 'pty' : 'none',
        agentKind: input.agentKind ?? null,
        createdBySessionId: input.createdBySessionId ?? null,
        createdByBotId: input.createdByBotId ?? null,
        status: live ? 'idle' : 'exited',
        cols: created.value.cols,
        rows: created.value.rows,
        createdAtMs: now,
        updatedAtMs: now
      }

      return ok({ session: save(session, 'session.created'), snapshot: created.value })
    },

    createAgentSessionRecord(input: CreateSessionRecordInput): SessionRecord {
      const now = Date.now()
      const session: SessionRecord = {
        sessionKind: 'agent', runtimeKind: input.agentMode === 'structured' ? 'structured' : 'pty',
        management: 'active',
        runtimeState: input.status === 'exited' || input.status === 'dormant' ? input.status : 'starting',
        sessionId: input.sessionId ?? `sess_${randomUUID()}`,
        workspaceId: input.workspaceId,
        cwd: input.cwd,
        title: truncateUtf16Safe(
          input.title?.trim() || (input.agentKind ? `${input.agentKind} agent` : 'Agent'),
          MAX_SESSION_TITLE_LENGTH
        ),
        agentMode: input.agentMode,
        agentKind: input.agentKind,
        ...(input.attachmentCapabilities
          ? { attachmentCapabilities: input.attachmentCapabilities }
          : {}),
        launch: input.launch,
        ...(input.launch?.delegatedFrom && { delegatedFrom: input.launch.delegatedFrom }),
        status: input.status ?? 'running',
        externalSessionId: input.externalSessionId ?? null,
        resumable: input.resumable ?? false,
        botId: input.botId ?? null,
        createdBySessionId: input.createdBySessionId ?? null,
        createdByBotId: input.createdByBotId ?? null,
        ...(input.sideOfSessionId ? { sideOfSessionId: input.sideOfSessionId } : {}),
        cols: input.cols ?? DEFAULT_COLS,
        rows: input.rows ?? DEFAULT_ROWS,
        createdAtMs: now,
        updatedAtMs: now
      }

      if (storage.getSession(session.sessionId)) throw new Error('Duplicate session identity')
      return save(session, 'session.created')
    },

    async attachTerminal(
      sessionId: SessionId,
      cols?: number,
      rows?: number,
      afterSeq?: number
    ): Promise<Result<TerminalSnapshot>> {
      return lifecycle.withRuntimeUse(sessionId, async () => {
        const initial = storage.getSession(sessionId)
        if (!initial || !project(initial).capabilities?.includes('attach')) {
          return err(createHarborError('CONFLICT', 'No live PTY to attach'))
        }
        const res =
          afterSeq !== undefined
            ? await ptyRuntime.attach(sessionId, cols, rows, afterSeq)
            : await ptyRuntime.attach(sessionId, cols, rows)
        if (!res.ok) return res
        const current = storage.getSession(sessionId)
        if (!current || !project(current).capabilities?.includes('attach')) {
          return err(createHarborError('CONFLICT', 'PTY ended during attachment'))
        }
        if (res.value.cols !== current.cols || res.value.rows !== current.rows) {
          save({ ...current, cols: res.value.cols, rows: res.value.rows, updatedAtMs: Date.now() }, 'session.updated')
        }
        return res
      })
    },

    detachTerminal(sessionId: SessionId): Result<void> {
      const existing = storage.getSession(sessionId)
      if (!existing) {
        return err(createHarborError('NOT_FOUND', `Session not found: ${sessionId}`))
      }
      ptyRuntime.detach(sessionId)
      return ok(undefined)
    },

    resizeTerminal(sessionId: SessionId, cols: number, rows: number): Result<void> {
      const existing = storage.getSession(sessionId)
      if (!existing) {
        return err(createHarborError('NOT_FOUND', `Session not found: ${sessionId}`))
      }
      if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
        return err(createHarborError('INVALID_ARGUMENT', 'cols and rows must be positive integers'))
      }

      if (!lifecycle.acceptsRuntimeInput(sessionId) || !project(existing).capabilities?.includes('attach')) {
        return err(createHarborError('CONFLICT', 'No live PTY to resize'))
      }
      const res = ptyRuntime.resize(sessionId, cols, rows)
      if (!res.ok) {
        return res
      }

      const updated: SessionRecord = {
        ...existing,
        cols,
        rows,
        updatedAtMs: Date.now()
      }
      save(updated, 'session.updated')
      return ok(undefined)
    },

    markStaleSessionsExited(replayGaps?: ReadonlySet<SessionId>): number {
      const livePtyIds = new Set(ptyRuntime.listSessionIds())
      let updatedCount = 0
      const now = Date.now()
      for (const session of storage.listSessions()) {
        if (livePtyIds.has(session.sessionId) || lifecycle.isRuntimeLive(session) ||
            session.management === 'archived' || session.runtimeState === 'stopped') continue
        const { sessionId, workspaceId } = session
        const seq = session.agentMode === 'none' ? 0 : storage.lastAgentSeq(sessionId)
        // An exhausted history remains readable, but cannot record a resume or another event.
        const exhausted = seq === Number.MAX_SAFE_INTEGER
        // Some adapters allocate their thread only on the first turn. Older daemons
        // marked unused conversations exited. Never start a fresh thread over history.
        const blankChat = session.agentMode === 'structured' && !session.externalSessionId &&
          !session.resumable && !replayGaps?.has(sessionId) && seq < 256 &&
          ['idle', 'dormant', 'exited'].includes(session.status) &&
          (seq === 0 ? session.status === 'dormant' : !!session.botId && hasNoConversation(sessionId, seq))
        const awaitingFirstTurn = session.launch?.switchedAtSeq && !session.externalSessionId &&
          !session.resumable && !replayGaps?.has(sessionId) && !exhausted &&
          (session.status === 'dormant' || session.status === 'error' ||
            (session.status === 'idle' && (session.launch.lastActiveSeq ?? 0) < session.launch.switchedAtSeq))
        const switchedThread = session.launch?.switchedAtSeq && session.externalSessionId &&
          session.resumable && session.status !== 'exited' && !exhausted
        const canHibernate = switchedThread || awaitingFirstTurn || blankChat || (!exhausted && session.status !== 'exited' && canResume(session))
        const targetStatus: AgentStatus = canHibernate ? 'dormant' : 'exited'
        const wasActive = !['idle', 'dormant', 'exited', 'error'].includes(session.status)

        const updated = session.status !== targetStatus
          ? { ...session, status: targetStatus, runtimeState: stateFor(targetStatus), updatedAtMs: now }
          : undefined
        let reconciliation: AgentEventEnvelope | undefined
        if (seq && !exhausted) {
          const event = storage.latestAgentEvent(sessionId)?.event
          const matched = (event?.type === 'session.status' && event.status === targetStatus) ||
            (!canHibernate && event?.type === 'agent.exited' && event.confirmed)
          const lostOutput = replayGaps?.has(sessionId) && !(event?.type === 'session.status' && matched)
          if (!matched || lostOutput) {
            reconciliation = {
              sessionId, workspaceId, timestampMs: now, seq: seq + 1,
              event: {
                type: 'session.status', status: targetStatus,
                reason: lostOutput ? 'Daemon restarted; output buffer overflow' : wasActive
                  ? (canHibernate ? 'Daemon restarted; session hibernated' : 'Daemon restarted; session ended')
                  : (canHibernate ? 'Session hibernated' : 'Session ended')
              }
            }
          }
        }
        if (reconciliation) storage.commitAgentEvent(reconciliation, updated)
        else if (updated) storage.upsertSession(updated)
        if (updated) updatedCount++
      }
      return updatedCount
    },

    listSessions(workspaceId?: WorkspaceId): readonly SessionRecord[] {
      const sessions = storage.listSessions().filter(s => !workspaceId || s.workspaceId === workspaceId)
      if (!sessions.length) return []
      const bots = storage.listBots?.()
      const ownership = {
        livePtys: new Set(ptyRuntime.listSessionIds()),
        botIds: bots && new Set(bots.map(b => b.botId)),
      }
      return sessions.map(s => project(s, ownership))
    },

    listSideSessions(parentId: SessionId): readonly SessionRecord[] {
      return storage.listSessions().filter(s => s.sideOfSessionId === parentId && s.management !== 'archived')
    },

    touchSession(sessionId: SessionId, minIntervalMs = 60_000): void {
      const existing = storage.getSession(sessionId)
      if (!existing || existing.management === 'archived') return
      const now = Date.now()
      if (now - existing.updatedAtMs < minIntervalMs) return
      save({ ...existing, updatedAtMs: now }, 'session.updated')
    },

    getSession(sessionId: SessionId): SessionRecord | undefined {
      const s = storage.getSession(sessionId)
      return s && project(s)
    },

    promoteSideChat(sessionId: SessionId): Result<SessionRecord> {
      const existing = storage.getSession(sessionId)
      if (!existing) {
        return err(createHarborError('NOT_FOUND', `Session not found: ${sessionId}`))
      }
      if (existing.management === 'archived') {
        return err(createHarborError('CONFLICT', 'Cannot promote an archived side chat'))
      }
      if (!existing.sideOfSessionId) {
        return ok(project(existing))
      }
      const { sideOfSessionId: _removed, ...rest } = existing
      return ok(
        save(
          {
            ...rest,
            updatedAtMs: Date.now()
          },
          'session.updated'
        )
      )
    },

    updateAgentState(sessionId, patch) {
      const prepared = prepareAgentState(sessionId, patch)
      return prepared.ok ? ok(save(prepared.value, 'session.updated')) : prepared
    },

    commitAgentEvent(envelope, patch) {
      try {
        const prepared = prepareAgentState(envelope.sessionId, patch)
        if (!prepared.ok) return prepared
        if (prepared.value.workspaceId !== envelope.workspaceId) {
          return err(createHarborError('CONFLICT', 'Event outside its workspace'))
        }
        const session = project(prepared.value)
        storage.commitAgentEvent(envelope, patch ? prepared.value : undefined)
        return ok(session)
      } catch {
        return err(createHarborError('INTERNAL', 'Could not persist agent event'))
      }
    },

    dispose(): void {
      unsubscribeExit()
    }
  }
}
