import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createHarborError, createTrace, err, ok } from '@harbor/contracts'
import type {
  AgentCatalogEntry,
  AgentConfigOption,
  AgentDetectionResult,
  AgentEvent,
  AgentEventEnvelope,
  AgentHookPayload,
  AgentHistoryPage,
  AgentHistoryQuery,
  AgentKind,
  BotId,
  ExternalAgentSessionSummary,
  IAgentRegistry,
  IEventBus,
  IPtyRuntime,
  ISessionStorage,
  IStructuredAgentSession,
  RequestId,
  Result,
  SessionId,
  SessionRecord,
  TraceContext,
  WorkspaceId
} from '@harbor/contracts'
import { eventMetadata, type RuntimeDiagnostics } from '../../event-bus/index.js'
import type { ISessionService, UpdateAgentStateInput } from '../../session/index.js'
import { createTurnReader, type AgentTurnSummary } from './history.js'

export type { AgentTurnSummary } from './history.js'

const DEFAULT_IDLE_HIBERNATE_MS = 30 * 60 * 1000

export interface AgentSupervisorOptions {
  readonly diagnostics?: RuntimeDiagnostics
  readonly storage: ISessionStorage
  readonly eventBus: IEventBus
  readonly sessionService: ISessionService
  readonly ptyRuntime: IPtyRuntime
  readonly agentRegistry: IAgentRegistry
  readonly idleHibernateMs?: number
  readonly harborHome?: string
  readonly harborBinDir?: string
}

export interface CreateStructuredAgentInput {
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly kind: AgentKind
  readonly title?: string
  readonly model?: string
  readonly initialPrompt?: string
  readonly botId?: BotId | null
  readonly createdBySessionId?: SessionId | null
  readonly createdByBotId?: BotId | null
  readonly defaultSafetyMode?: string
  readonly env?: Readonly<Record<string, string>>
  readonly commandOverride?: string
  readonly argsOverride?: readonly string[]
}

export interface ListExternalSessionsInput {
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly kind?: AgentKind
}

export interface ImportExternalSessionInput {
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly kind: AgentKind
  readonly externalSessionId: string
  readonly title?: string
}

export interface IAgentSupervisor {
  hasPendingCreations(): boolean
  hasLiveSession(sessionId: SessionId): boolean
  supportsResume(kind: AgentKind): boolean
  supportsInterrupt(kind: AgentKind): boolean
  supportsConfigure(sessionId: SessionId, kind: AgentKind): boolean
  catalog(): Promise<readonly AgentCatalogEntry[]>
  createStructuredAgent(input: CreateStructuredAgentInput): Promise<Result<SessionRecord>>
  listExternalSessions(
    input: ListExternalSessionsInput
  ): Promise<Result<readonly ExternalAgentSessionSummary[]>>
  importExternalSession(input: ImportExternalSessionInput): Promise<Result<SessionRecord>>
  sendTurn(
    sessionId: SessionId,
    content: string,
    options?: { readonly interrupt?: boolean }
  ): Promise<Result<void>>
  approve(
    sessionId: SessionId,
    requestId: RequestId,
    decision: 'allow' | 'deny',
    reason?: string
  ): Promise<Result<void>>
  setConfigOption(
    sessionId: SessionId,
    configId: string,
    value: string
  ): Promise<Result<readonly AgentConfigOption[]>>
  hibernate(sessionId: SessionId): Promise<Result<SessionRecord>>
  readLatestSummary(sessionId: SessionId): Result<AgentTurnSummary>
  waitForIdle(
    sessionId: SessionId,
    options?: { readonly afterSeq?: number; readonly timeoutMs?: number }
  ): Promise<Result<AgentTurnSummary>>
  stop(sessionId: SessionId): Promise<Result<void>>
  probePtySession(sessionId: SessionId): Promise<Result<AgentDetectionResult | null>>
  ingestHook(payload: AgentHookPayload): Result<readonly AgentEventEnvelope[]>
  listAgentEvents(sessionId: SessionId, afterSeq?: number): readonly AgentEventEnvelope[]
  lastAgentSeq(sessionId: SessionId): number
  pendingApprovalCount(sessionId: SessionId): number
  readAgentHistory(sessionId: SessionId, query: AgentHistoryQuery, includeRuntime?: boolean): AgentHistoryPage
  dispose(): Promise<void>
}

interface ActiveStructuredHandle {
  readonly liveSession: IStructuredAgentSession
  readonly unsubscribe: () => void
  readonly approvals: Map<RequestId, {
    localId: RequestId
    envelope: AgentEventEnvelope
    resolving: boolean
    submission?: TraceContext
    commitFailed?: boolean
  }>
  nextTurn?: TraceContext
  turn?: { id: string; trace: TraceContext }
  stopping: boolean
}

function isGenericDefaultTitle(title: string, agentKind: AgentKind | null): boolean {
  const normalized = title.trim().toLowerCase()
  if (normalized === '' || normalized === 'agent') return true
  if (agentKind && normalized === `${agentKind.toLowerCase()} agent`) return true
  return false
}

export function summarizePromptTitle(prompt: string, maxLength = 42): string | null {
  const firstLine = prompt
    .split('\n')
    .map((line) => line.replace(/^[#>*\-\s`]+/, '').trim())
    .find((line) => line.length > 0)
  if (!firstLine) return null
  if (firstLine.length <= maxLength) return firstLine
  return `${firstLine.slice(0, maxLength - 1).trimEnd()}…`
}

function deriveSessionPatch(
  event: AgentEvent,
  currentSession?: SessionRecord
): UpdateAgentStateInput | null {
  switch (event.type) {
    case 'agent.detected':
      return { agentMode: event.mode, agentKind: event.agentKind }
    case 'agent.session_bound':
      return {
        externalSessionId: event.externalSessionId,
        resumable: event.resumable,
        ...(event.title && event.title.trim().length > 0 ? { title: event.title.trim() } : {})
      }
    case 'session.status':
      return { status: event.status }
    case 'turn.started': {
      const autoTitle =
        event.userPrompt &&
        currentSession &&
        isGenericDefaultTitle(currentSession.title, currentSession.agentKind)
          ? summarizePromptTitle(event.userPrompt)
          : null
      return {
        status: 'running',
        ...(autoTitle ? { title: autoTitle } : {})
      }
    }
    case 'approval.requested':
      return { status: 'waiting_approval' }
    case 'approval.resolved':
      return { status: 'running' }
    case 'turn.finished':
      return { status: 'idle' }
    case 'agent.exited':
      return event.confirmed ? { status: 'exited' } : null
    case 'message.delta':
    case 'tool.started':
    case 'tool.finished':
    case 'config.updated':
      return null
  }
}

export function createAgentSupervisor(options: AgentSupervisorOptions): IAgentSupervisor {
  const { storage, eventBus, sessionService, ptyRuntime, agentRegistry, diagnostics } = options
  const idleHibernateMs = options.idleHibernateMs ?? DEFAULT_IDLE_HIBERNATE_MS
  const harborHome = options.harborHome?.trim()
  const harborBinDir = options.harborBinDir?.trim()

  function buildSessionEnv(
    sessionId: SessionId,
    baseEnv: Readonly<Record<string, string>> | undefined,
    botId?: BotId | null
  ): Readonly<Record<string, string>> | undefined {
    if (!botId) return baseEnv
    const merged: Record<string, string> = baseEnv ? { ...baseEnv } : {}
    merged.HARBOR_BOT_SESSION_ID = sessionId
    merged.HARBOR_BOT_ID = botId
    if (harborHome) {
      merged.HARBOR_HOME = harborHome
    }
    if (harborBinDir) {
      const existingPath = merged.PATH ?? process.env.PATH ?? ''
      merged.PATH = existingPath
        ? `${harborBinDir}${path.delimiter}${existingPath}`
        : harborBinDir
    }
    return merged
  }

  const pendingCreations = new Set<SessionId>()
  const pendingImports = new Set<string>()
  const activeStructured = new Map<SessionId, ActiveStructuredHandle>()
  function pending(id: SessionId) {
    const approvals = activeStructured.get(id)?.approvals
    return approvals ? [...approvals.values()].filter(request => !request.resolving) : []
  }
  const pendingApprovalCount = (id: SessionId) => pending(id).length
  const history = createTurnReader(storage, eventBus, pendingApprovalCount)
  const inFlightResumes = new Map<SessionId, Promise<Result<ActiveStructuredHandle>>>()
  const idleTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const lastBySession = new Map<SessionId, {
    seq: number
    failedTurn?: { reason?: string }
  }>()
  const unsubscribeRemoval = eventBus.subscribe((event) => {
    if (event.kind === 'session' && event.payload.type === 'session.removed') {
      lastBySession.delete(event.payload.sessionId)
      clearIdleTimer(event.payload.sessionId)
    }
  })
  let disposed = false

  function supportsResume(kind: AgentKind): boolean {
    const adapter = agentRegistry.getAdapter(kind)
    return !!adapter?.supportsStructured && adapter.manifest.supportsResume === true
  }

  function supportsInterrupt(kind: AgentKind): boolean {
    const adapter = agentRegistry.getAdapter(kind)
    return !!adapter?.supportsStructured && adapter.manifest.supportsInterrupt === true
  }

  function canResume(session: SessionRecord): boolean {
    return session.agentMode === 'structured' && !!session.agentKind && supportsResume(session.agentKind) &&
      !!session.resumable && !!session.externalSessionId?.trim()
  }

  function clearIdleTimer(sessionId: SessionId): void {
    const timer = idleTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      idleTimers.delete(sessionId)
    }
  }

  function refreshIdleTimer(sessionId: SessionId): void {
    clearIdleTimer(sessionId)
    if (disposed || idleHibernateMs <= 0) return
    const session = sessionService.getSession(sessionId)
    if (
      !session ||
      !activeStructured.has(sessionId) ||
      session.status !== 'idle' ||
      !canResume(session)
    ) {
      return
    }
    const timer = setTimeout(() => {
      idleTimers.delete(sessionId)
      const latest = sessionService.getSession(sessionId)
      if (
        !disposed &&
        latest &&
        latest.status === 'idle' &&
        canResume(latest) &&
        activeStructured.has(sessionId)
      ) {
        void sessionService.hibernateSession(sessionId).then(result => {
          if (!result.ok) refreshIdleTimer(sessionId)
        })
      }
    }, idleHibernateMs)
    timer.unref?.()
    idleTimers.set(sessionId, timer)
  }

  function detachActiveHandle(sessionId: SessionId): void {
    clearIdleTimer(sessionId)
    const handle = activeStructured.get(sessionId)
    if (handle) {
      activeStructured.delete(sessionId)
      try {
        handle.unsubscribe()
      } catch (error) {
        console.error('Agent listener cleanup failed', error)
      }
    }
  }

  function bindLiveSession(
    sessionId: SessionId, liveSession: IStructuredAgentSession, workspaceId: WorkspaceId, resumed = false
  ) {
    // Local counters (including approval IDs) can restart at 1 in a resumed CLI.
    const prefix = resumed ? randomUUID() + '/' : ''
    // Some adapters synchronously replay buffered events (including exit) in onEvent.
    let unsubscribe = (): void => {}
    const handle: ActiveStructuredHandle = {
      liveSession, stopping: false, approvals: new Map(), unsubscribe: () => unsubscribe(),
      nextTurn: diagnostics?.current()
    }
    activeStructured.set(sessionId, handle)
    unsubscribe = liveSession.onEvent(event => {
      if (disposed || handle.stopping || activeStructured.get(sessionId) !== handle) return
      if (prefix && 'turnId' in event && event.turnId) event = { ...event, turnId: prefix + event.turnId }
      const localId = event.type === 'approval.requested' ? event.requestId : undefined
      if (event.type === 'approval.requested' || event.type === 'approval.resolved') {
        event = { ...event, requestId: prefix + event.requestId }
      }
      // A subprocess callback can run on a stream created long before the
      // current request. Link by the known Turn or approval, not its socket.
      const approval = event.type === 'approval.resolved' ? handle.approvals.get(event.requestId) : undefined
      const parent = event.type === 'turn.started' ? handle.nextTurn : approval?.submission ??
        ('turnId' in event && event.turnId && handle.turn?.id === event.turnId ? handle.turn.trace : undefined)
      const trace = diagnostics && createTrace(parent ?? diagnostics.current())
      const commit = () => recordAndPublishEvent(sessionId, workspaceId, event, { localId })
      const recorded = diagnostics && trace ? diagnostics.run(trace, commit) : commit()
      if (!recorded.ok) {
        if (approval) approval.commitFailed = true
        console.error('Agent event not committed', sessionId, recorded.error.code)
      }
    })
    if (activeStructured.get(sessionId) !== handle) unsubscribe()
    return handle
  }

  async function stopHandle(sessionId: SessionId, handle: ActiveStructuredHandle): Promise<Result<void>> {
    if (handle.stopping) return err(createHarborError('CONFLICT', 'Agent is already stopping'))
    handle.stopping = true
    clearIdleTimer(sessionId)
    try {
      const result = await handle.liveSession.stop()
      if (!result.ok) return result
      detachActiveHandle(sessionId)
      return ok(undefined)
    } catch (error) {
      return err(createHarborError('INTERNAL', 'Failed to stop agent: ' + String(error)))
    } finally {
      handle.stopping = false
      if (activeStructured.get(sessionId) === handle) refreshIdleTimer(sessionId)
    }
  }

  function recordAndPublishEvent(
    sessionId: SessionId,
    workspaceId: WorkspaceId,
    rawEvent: AgentEvent,
    { permanentExit, localId, detectedKind }: {
      permanentExit?: boolean; localId?: RequestId; detectedKind?: AgentKind
    } = {}
  ): Result<AgentEventEnvelope | null> {
    if (disposed) return ok(null)
    const currentSession = sessionService.getSession(sessionId)
    if (!currentSession || currentSession.management === 'archived') return ok(null)

    let event: AgentEvent = rawEvent
    const previous = lastBySession.get(sessionId)
    // Older adapters mirror a failed Turn into an adjacent status error. The process is still usable.
    if (rawEvent.type === 'session.status' && rawEvent.status === 'error' &&
        previous?.failedTurn && previous.failedTurn.reason === rawEvent.reason) {
      event = { type: 'session.status', status: 'idle' }
    }
    if (rawEvent.type === 'agent.session_bound') {
      if (currentSession.agentMode !== 'structured' || !currentSession.agentKind) return ok(null)
      if (!supportsResume(currentSession.agentKind)) event = { ...rawEvent, resumable: false }
    }

    const exiting = (rawEvent.type === 'agent.exited' && rawEvent.confirmed) ||
      (rawEvent.type === 'session.status' && rawEvent.status === 'exited')
    if (exiting) {
      if (!permanentExit && canResume(currentSession)) {
        if (currentSession.status === 'dormant') {
          detachActiveHandle(sessionId)
          return ok(null)
        }
        event = {
          type: 'session.status',
          status: 'dormant',
          reason: 'Process exited (resumable)'
        }
      }
    }

    const envelope: AgentEventEnvelope = {
      seq: (previous?.seq ?? storage.lastAgentSeq(sessionId)) + 1,
      timestampMs: Date.now(),
      sessionId,
      workspaceId,
      event
    }

    const active = activeStructured.get(sessionId)
    const approvals = active?.approvals
    if (event.type === 'approval.requested' && approvals?.get(event.requestId)?.resolving) return ok(null)
    const clearsApprovals = exiting || event.type === 'turn.finished' ||
      (event.type === 'session.status' && event.status === 'dormant')
    const resolving = event.type === 'approval.resolved' && approvals?.has(event.requestId)
    const remaining = clearsApprovals ? 0 : (approvals?.size ?? 0) - Number(!!resolving)
    let patch = permanentExit
      ? { status: 'exited' as const, resumable: false }
      : deriveSessionPatch(event, currentSession)
    if (detectedKind) patch = { ...patch, agentMode: 'pty', agentKind: detectedKind }
    if (patch?.status && remaining > 0) patch = { ...patch, status: 'waiting_approval' }

    const committed = sessionService.commitAgentEvent(envelope, patch)
    if (!committed.ok) {
      diagnostics?.record({
        name: event.type, sessionId, workspaceId, source: 'service', target: 'state',
        phase: 'failed', code: committed.error.code, outcome: 'error'
      })
      return committed
    }

    const trace = diagnostics?.current()
    if (active && trace && event.type === 'turn.started') {
      active.turn = { id: event.turnId, trace }
      active.nextTurn = undefined
    }
    if (active && event.type === 'turn.finished' && active.turn?.id === event.turnId) active.turn = undefined
    if (event.type === 'approval.requested' || event.type === 'approval.resolved' ||
        event.type === 'tool.started' || event.type === 'tool.finished') {
      diagnostics?.record({
        ...eventMetadata({ kind: 'agent', payload: envelope }), source: 'adapter', target: 'service', phase: 'received'
      })
    }

    lastBySession.set(sessionId, {
      seq: envelope.seq,
      failedTurn: event.type === 'turn.finished' && event.outcome === 'failed'
        ? { reason: event.errorMessage } : undefined
    })
    if (clearsApprovals) approvals?.clear()
    else if (event.type === 'approval.requested' && localId !== undefined) {
      approvals?.set(event.requestId, { localId, envelope, resolving: false })
    } else if (event.type === 'approval.resolved') approvals?.delete(event.requestId)

    if (exiting) detachActiveHandle(sessionId)
    if (patch) {
      // Exit changes live ownership. Re-project capabilities after releasing it.
      const session = exiting ? sessionService.getSession(sessionId) ?? committed.value : committed.value
      if (session.status === 'idle') refreshIdleTimer(sessionId)
      else clearIdleTimer(sessionId)
      eventBus.publish({ kind: 'session', payload: { type: 'session.updated', session } })
    }
    eventBus.publish({ kind: 'agent', payload: envelope })
    return ok(envelope)
  }

  async function hibernateInternal(sessionId: SessionId): Promise<Result<SessionRecord>> {
    const session = sessionService.getSession(sessionId)
    if (!session) {
      return err(createHarborError('NOT_FOUND', `Session not found: ${sessionId}`))
    }
    if (session.management === 'archived' || !canResume(session) || inFlightResumes.has(sessionId)) {
      return err(createHarborError('CONFLICT', `Session ${sessionId} cannot be hibernated`))
    }
    const handle = activeStructured.get(sessionId)
    if (!handle && session.status === 'dormant') return ok(session)
    if (!handle || handle.approvals.size > 0 || session.status !== 'idle') {
      return err(createHarborError('CONFLICT', 'Only idle live agents can hibernate'))
    }

    const stopped = await stopHandle(sessionId, handle)
    if (!stopped.ok) return stopped
    const recorded = recordAndPublishEvent(sessionId, session.workspaceId, {
      type: 'session.status',
      status: 'dormant',
      reason: 'Session hibernated'
    })
    if (!recorded.ok) return recorded
    const updated = sessionService.getSession(sessionId)
    return updated?.status === 'dormant'
      ? ok(updated)
      : err(createHarborError('CONFLICT', 'Session changed during hibernation'))
  }

  async function ensureLiveHandle(
    sessionId: SessionId
  ): Promise<Result<ActiveStructuredHandle>> {
    if (disposed || !sessionService.canStartRuntime('agent', 'structured')) {
      return err(createHarborError('UNAVAILABLE', 'Structured runtime unavailable'))
    }
    const inflight = inFlightResumes.get(sessionId)
    if (inflight) return inflight

    const existingHandle = activeStructured.get(sessionId)
    if (existingHandle) {
      return existingHandle.stopping
        ? err(createHarborError('CONFLICT', 'Agent is stopping'))
        : ok(existingHandle)
    }

    const session = sessionService.getSession(sessionId)
    if (
      !session ||
      session.agentMode !== 'structured' ||
      !session.agentKind ||
      !session.resumable ||
      !session.externalSessionId ||
      session.management === 'archived' ||
      session.status !== 'dormant'
    ) {
      return err(
        createHarborError('NOT_FOUND', `Active structured agent not found: ${sessionId}`)
      )
    }

    const adapter = agentRegistry.getAdapter(session.agentKind)
    if (!adapter || !supportsResume(session.agentKind)) {
      return err(
        createHarborError(
          'UNAVAILABLE',
          `Agent adapter "${session.agentKind}" is not available to resume session`
        )
      )
    }

    const externalId = session.externalSessionId

    const resumePromise = (async (): Promise<Result<ActiveStructuredHandle>> => {
      // Snapshot previously selected config values before spawning the fresh process
      const priorConfigOptions = history.config(sessionId)
      const savedConfigSelections = new Map<string, string>()
      for (const opt of priorConfigOptions) {
        savedConfigSelections.set(opt.id, opt.currentValue)
      }

      const spawned = await adapter.spawnStructured({
        sessionId,
        workspaceId: session.workspaceId,
        cwd: session.cwd,
        resumeExternalSessionId: externalId,
        resumeMode: 'resume',
        isBotHome: Boolean(session.botId),
        env: buildSessionEnv(sessionId, undefined, session.botId)
      })

      if (!spawned.ok) {
        if (spawned.error.code === 'NOT_FOUND') {
          recordAndPublishEvent(sessionId, session.workspaceId, {
            type: 'session.status',
            status: 'exited',
            reason: spawned.error.message
          }, { permanentExit: true })
        }
        return spawned
      }

      const liveSession = spawned.value
      if (disposed || !sessionService.acceptsRuntimeInput(sessionId)) {
        await liveSession.stop()
        return err(createHarborError('CONFLICT', 'Resume is no longer current'))
      }
      const handle = bindLiveSession(sessionId, liveSession, session.workspaceId, true)

      // Replay saved runtime config selections (model first so dependent options update cleanly)
      if (savedConfigSelections.size > 0 && liveSession.setConfigOption) {
        const orderedEntries = [...savedConfigSelections.entries()].sort(([a], [b]) =>
          a === 'model' ? -1 : b === 'model' ? 1 : 0
        )
        for (const [cfgId, desiredVal] of orderedEntries) {
          const currentOpts = history.config(sessionId)
          const currentOpt = currentOpts.find((o) => o.id === cfgId)
          const valueStillSupported =
            currentOpt === undefined ||
            currentOpt.options.some((choice) => choice.value === desiredVal)
          if (valueStillSupported && currentOpt?.currentValue !== desiredVal) {
            await liveSession.setConfigOption(cfgId, desiredVal).catch(() => {})
          }
        }
      }

      if (disposed || activeStructured.get(sessionId) !== handle) {
        return err(createHarborError('CONFLICT', 'Agent exited during resume'))
      }
      const current = sessionService.getSession(sessionId)
      if (current?.status === 'dormant') {
        recordAndPublishEvent(sessionId, session.workspaceId, {
          type: 'session.status',
          status: 'idle',
          reason: 'Session resumed'
        })
      }

      return ok(handle)
    })()

    inFlightResumes.set(sessionId, resumePromise)
    try {
      return await resumePromise
    } finally {
      inFlightResumes.delete(sessionId)
      if (!disposed && !activeStructured.has(sessionId) && sessionService.acceptsRuntimeInput(sessionId)) {
        // Publish the post-resume capabilities after an early exit or failed spawn.
        sessionService.updateAgentState(sessionId, {})
      }
    }
  }

  function acceptsPtyInput(session: SessionRecord): boolean {
    return !disposed && session.agentMode !== 'structured' && session.runtimeKind !== 'structured' &&
      session.status !== 'exited' && sessionService.acceptsRuntimeInput(session.sessionId)
  }

  return {
    hasPendingCreations: () => pendingCreations.size > 0,
    hasLiveSession: sessionId => activeStructured.has(sessionId) || inFlightResumes.has(sessionId),
    supportsResume,
    supportsInterrupt,
    supportsConfigure: (sessionId, kind) => {
      const handle = activeStructured.get(sessionId)
      return handle ? !!handle.liveSession.setConfigOption : agentRegistry.getAdapter(kind)?.manifest.supportsConfig === true
    },

    catalog(): Promise<readonly AgentCatalogEntry[]> {
      return agentRegistry.catalog()
    },

    async createStructuredAgent(
      input: CreateStructuredAgentInput
    ): Promise<Result<SessionRecord>> {
      if (!input.workspaceId || input.workspaceId.trim() === '') {
        return err(createHarborError('INVALID_ARGUMENT', 'workspaceId must not be empty'))
      }
      if (!input.cwd || input.cwd.trim() === '') {
        return err(createHarborError('INVALID_ARGUMENT', 'cwd must not be empty'))
      }

      const adapter = agentRegistry.getAdapter(input.kind)
      if (!adapter) {
        return err(
          createHarborError('NOT_FOUND', `Agent adapter not registered for kind: ${input.kind}`)
        )
      }
      if (!adapter.supportsStructured) {
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Agent adapter "${input.kind}" does not support structured mode`
          )
        )
      }

      const sessionId: SessionId = `sess_${randomUUID()}`
      const hasPrompt = Boolean(input.initialPrompt && input.initialPrompt.trim().length > 0)
      const derivedInitialTitle =
        input.title?.trim() ||
        (hasPrompt && input.initialPrompt ? summarizePromptTitle(input.initialPrompt) : null) ||
        undefined
      const effectiveSafetyMode =
        input.defaultSafetyMode?.trim() ||
        (input.botId || input.createdByBotId ? 'auto' : undefined)
      const deferPromptForSafetyConfig = Boolean(hasPrompt && effectiveSafetyMode)

      if (disposed || !sessionService.canStartRuntime('agent', 'structured')) {
        return err(createHarborError('UNAVAILABLE', 'Structured runtime unavailable'))
      }
      pendingCreations.add(sessionId)
      try {
        const spawned = await adapter.spawnStructured({
          sessionId,
          workspaceId: input.workspaceId,
          cwd: input.cwd,
          model: input.model,
          initialPrompt: deferPromptForSafetyConfig ? undefined : input.initialPrompt,
          isBotHome: Boolean(input.botId),
          env: buildSessionEnv(sessionId, input.env, input.botId),
          commandOverride: input.commandOverride,
          argsOverride: input.argsOverride
        })

        if (!spawned.ok) {
          return spawned
        }

        const liveSession = spawned.value
        if (disposed) {
          await liveSession.stop()
          return err(createHarborError('UNAVAILABLE', 'Supervisor disposed'))
        }
        const session = sessionService.createAgentSessionRecord({
          sessionId,
          workspaceId: input.workspaceId,
          cwd: input.cwd,
          title: derivedInitialTitle,
          agentMode: 'structured',
          agentKind: input.kind,
          status: hasPrompt ? 'running' : 'idle',
          botId: input.botId ?? null,
          createdBySessionId: input.createdBySessionId,
          createdByBotId: input.createdByBotId ?? null
        })

        const handle = bindLiveSession(sessionId, liveSession, input.workspaceId)
        if (activeStructured.get(sessionId) !== handle) {
          return ok(sessionService.getSession(sessionId) ?? session)
        }
        recordAndPublishEvent(sessionId, input.workspaceId, {
          type: 'agent.detected',
          agentKind: input.kind,
          mode: 'structured',
          confidence: 1,
          detectedBy: 'adapter'
        })

        if (effectiveSafetyMode) {
          const result = await sessionService.withRuntimeUse(sessionId, async () => {
            await liveSession.setConfigOption?.('mode', effectiveSafetyMode).catch(() => {})
            if (!deferPromptForSafetyConfig || !input.initialPrompt) return ok(undefined)
            if (activeStructured.get(sessionId) !== handle) {
              return err(createHarborError('CONFLICT', 'Agent exited before the initial prompt'))
            }
            const turn = await liveSession.sendTurn(input.initialPrompt)
            if (!turn.ok && activeStructured.get(sessionId) === handle) {
              const stopped = await stopHandle(sessionId, handle)
              if (!stopped.ok) return stopped
            }
            return turn
          })
          if (!result.ok) {
            // This ID has already been published. Preserve its diagnostics and history.
            if (!activeStructured.has(sessionId)) {
              recordAndPublishEvent(sessionId, input.workspaceId, {
                type: 'session.status', status: 'error', reason: result.error.message
              })
            }
            return result
          }
        }

        if (!hasPrompt) {
          refreshIdleTimer(sessionId)
        }

        return ok(sessionService.getSession(sessionId) ?? session)
      } finally {
        pendingCreations.delete(sessionId)
      }
    },

    async listExternalSessions(
      input: ListExternalSessionsInput
    ): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
      if (!input.workspaceId || !input.cwd) {
        return err(createHarborError('INVALID_ARGUMENT', 'workspaceId and cwd are required'))
      }

      const alreadyTrackedIds = new Set(
        sessionService
          .listSessions(input.workspaceId)
          .filter(s => !!s.externalSessionId)
          .map(s => JSON.stringify([s.agentKind, s.externalSessionId]))
      )

      const kindsToQuery = input.kind ? [input.kind] : [...agentRegistry.listKinds()]
      const discovered: ExternalAgentSessionSummary[] = []

      await Promise.all(
        kindsToQuery.map(async (kind) => {
          const adapter = agentRegistry.getAdapter(kind)
          if (!adapter?.listExternalSessions || !supportsResume(kind)) return
          const res = await adapter.listExternalSessions({ cwd: input.cwd }).catch(() => null)
          if (!res || !res.ok) return
          for (const item of res.value) {
            if (!alreadyTrackedIds.has(JSON.stringify([kind, item.externalSessionId]))) {
              discovered.push(item)
            }
          }
        })
      )

      discovered.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
      return ok(discovered)
    },

    async importExternalSession(
      input: ImportExternalSessionInput
    ): Promise<Result<SessionRecord>> {
      const extId = input.externalSessionId.trim()
      if (!input.workspaceId || !input.cwd || !input.kind || !extId) {
        return err(
          createHarborError(
            'INVALID_ARGUMENT',
            'workspaceId, cwd, kind, and externalSessionId are required'
          )
        )
      }

      const existing = sessionService
        .listSessions(input.workspaceId)
        .find((s) => s.agentKind === input.kind && s.externalSessionId === extId)
      if (existing) {
        return existing.management === 'archived'
          ? err(createHarborError('CONFLICT', 'Restore the archived session before using it'))
          : ok(existing)
      }

      const adapter = agentRegistry.getAdapter(input.kind)
      if (!adapter || !supportsResume(input.kind)) {
        return err(
          createHarborError(
            'NOT_FOUND',
            `Structured agent adapter not available for kind: ${input.kind}`
          )
        )
      }

      const sessionId: SessionId = `sess_${randomUUID()}`
      if (disposed || !sessionService.canStartRuntime('agent', 'structured')) {
        return err(createHarborError('UNAVAILABLE', 'Structured runtime unavailable'))
      }
      const importKey = JSON.stringify([input.workspaceId, input.kind, extId])
      if (pendingImports.has(importKey)) {
        return err(createHarborError('CONFLICT', 'Session import already in progress'))
      }
      pendingImports.add(importKey)
      pendingCreations.add(sessionId)
      try {
        const spawned = await adapter.spawnStructured({
          sessionId,
          workspaceId: input.workspaceId,
          cwd: input.cwd,
          resumeExternalSessionId: extId,
          resumeMode: 'load'
        })

        if (!spawned.ok) {
          return spawned
        }

        const liveSession = spawned.value
        if (disposed) {
          await liveSession.stop()
          return err(createHarborError('UNAVAILABLE', 'Supervisor disposed'))
        }
        const session = sessionService.createAgentSessionRecord({
          sessionId,
          workspaceId: input.workspaceId,
          cwd: input.cwd,
          title: input.title?.trim() || `${input.kind} (${extId.slice(0, 8)})`,
          agentMode: 'structured',
          agentKind: input.kind,
          status: 'idle',
          externalSessionId: extId,
          resumable: true
        })

        bindLiveSession(sessionId, liveSession, input.workspaceId)
        sessionService.updateAgentState(sessionId, {})
        refreshIdleTimer(sessionId)

        return ok(sessionService.getSession(sessionId) ?? session)
      } finally {
        pendingCreations.delete(sessionId)
        pendingImports.delete(importKey)
      }
    },

    async sendTurn(
      sessionId: SessionId,
      content: string,
      turnOptions?: { readonly interrupt?: boolean }
    ): Promise<Result<void>> {
      return sessionService.withRuntimeUse(sessionId, async () => {
        if (turnOptions?.interrupt) {
          const live = activeStructured.get(sessionId)?.liveSession
          if (!live || !supportsInterrupt(live.agentKind)) {
            return err(createHarborError('CONFLICT', 'No interruptible agent is active'))
          }
        }

        const handle = await ensureLiveHandle(sessionId)
        if (!handle.ok) return handle
        if (activeStructured.get(sessionId) !== handle.value) {
          return err(createHarborError('CONFLICT', 'Agent exited before receiving the turn'))
        }
        clearIdleTimer(sessionId)
        const send = async (trace?: TraceContext) => {
          if (trace) handle.value.nextTurn = trace
          const sent = await handle.value.liveSession.sendTurn(content, turnOptions)
          if (!sent.ok && handle.value.nextTurn === trace) handle.value.nextTurn = undefined
          return sent
        }
        const sent = await (diagnostics?.atAdapter({ name: 'agent.sendTurn', sessionId }, send) ?? send())
        if (!sent.ok) refreshIdleTimer(sessionId)
        return sent
      })
    },

    async approve(
      sessionId: SessionId,
      requestId: RequestId,
      decision: 'allow' | 'deny',
      reason?: string
    ): Promise<Result<void>> {
      return sessionService.withRuntimeUse(sessionId, async () => {
        const handle = activeStructured.get(sessionId)
        const request = handle?.approvals.get(requestId)
        if (!handle || handle.stopping || !request || request.resolving) {
          return err(createHarborError('CONFLICT', 'This approval is no longer pending'))
        }
        // Claim the adapter call once. Only a committed resolution removes the approval.
        request.resolving = true
        try {
          const resolve = (trace?: TraceContext) => {
            request.submission = trace
            return handle.liveSession.resolveApproval(request.localId, decision, reason)
          }
          const result = await (diagnostics?.atAdapter({
            name: 'agent.approve', sessionId, approvalId: requestId, workspaceId: request.envelope.workspaceId,
            seq: request.envelope.seq, turnId: request.envelope.event.type === 'approval.requested'
              ? request.envelope.event.turnId : undefined
          }, resolve) ?? resolve())
          if (request.commitFailed || (!result.ok &&
              ['INTERNAL', 'TIMEOUT', 'OUTCOME_UNKNOWN', 'CANCELLED'].includes(result.error.code))) {
            return err(createHarborError('OUTCOME_UNKNOWN', 'Approval outcome unknown. Check the session.'))
          }
          // NOT_FOUND/CONFLICT also means the adapter has no actionable
          // request. Only a definite, pre-delivery rejection can be retried.
          if (!result.ok && !['NOT_FOUND', 'CONFLICT'].includes(result.error.code)) {
            request.resolving = false
            request.submission = undefined
          }
          return result
        } catch {
          // The adapter may already have delivered the decision. Never offer a
          // second attempt while its outcome is unknown, even after reconnect.
          return err(createHarborError('OUTCOME_UNKNOWN', 'Approval outcome unknown. Check the session.'))
        }
      })
    },

    async setConfigOption(
      sessionId: SessionId,
      configId: string,
      value: string
    ): Promise<Result<readonly AgentConfigOption[]>> {
      return sessionService.withRuntimeUse(sessionId, async () => {
        const handle = await ensureLiveHandle(sessionId)
        if (!handle.ok) return handle
        const { liveSession } = handle.value
        if (activeStructured.get(sessionId) !== handle.value || !liveSession.setConfigOption) {
          return err(createHarborError(
            'UNAVAILABLE', `Agent "${liveSession.agentKind}" cannot update runtime config`
          ))
        }
        const res = await liveSession.setConfigOption(configId, value)
        refreshIdleTimer(sessionId)
        return res
      })
    },

    hibernate(sessionId: SessionId): Promise<Result<SessionRecord>> {
      return hibernateInternal(sessionId)
    },

    async stop(sessionId: SessionId): Promise<Result<void>> {
      const handle = activeStructured.get(sessionId)
      if (!handle) {
        return err(createHarborError('NOT_FOUND', `Active structured agent not found: ${sessionId}`))
      }
      const result = await stopHandle(sessionId, handle)
      if (!result.ok) return result
      const session = sessionService.getSession(sessionId)
      if (!session) return err(createHarborError('NOT_FOUND', 'Session removed during stop'))
      const recorded = recordAndPublishEvent(sessionId, session.workspaceId, {
        type: 'session.status',
        status: 'exited',
        reason: 'Agent stopped by user'
      }, { permanentExit: true })
      return recorded.ok ? ok(undefined) : recorded
    },

    async probePtySession(sessionId: SessionId): Promise<Result<AgentDetectionResult | null>> {
      const session = sessionService.getSession(sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `Session not found: ${sessionId}`))
      }

      if (!acceptsPtyInput(session)) {
        return err(createHarborError('CONFLICT', 'PTY session is not active'))
      }
      const fgRes = await ptyRuntime.inspectForeground(sessionId)
      if (!fgRes.ok) return fgRes
      const latest = sessionService.getSession(sessionId)
      if (!latest || !acceptsPtyInput(latest)) {
        return err(createHarborError('CONFLICT', 'PTY session is no longer active'))
      }

      const detected = agentRegistry.detector.detectFromProcess(fgRes.value)
      if (!detected) {
        if (latest.sessionKind === 'terminal' && latest.agentKind) {
          sessionService.updateAgentState(sessionId, { agentMode: 'none', agentKind: null })
        }
        return ok(null)
      }

      if (!(latest.agentMode === 'pty' && latest.agentKind === detected.agentKind)) {
        const recorded = recordAndPublishEvent(session.sessionId, session.workspaceId, {
          type: 'agent.detected',
          agentKind: detected.agentKind,
          mode: 'pty',
          confidence: detected.confidence,
          detectedBy: detected.detectedBy
        })
        if (!recorded.ok) return recorded
      }

      return ok(detected)
    },

    ingestHook(payload: AgentHookPayload): Result<readonly AgentEventEnvelope[]> {
      const session = sessionService.getSession(payload.sessionId)
      if (!session) {
        return err(createHarborError('NOT_FOUND', `Session not found: ${payload.sessionId}`))
      }

      if (!acceptsPtyInput(session)) {
        return err(createHarborError('CONFLICT', 'PTY session is not active'))
      }
      const events = agentRegistry.hookBridge.parseHook(payload)
      if (events.length === 0) {
        return ok([])
      }

      const hasDetectedEvent = events.some((event) => event.type === 'agent.detected')
      const detectedKind = !hasDetectedEvent && session.agentKind !== payload.agentKind ? payload.agentKind : undefined
      const envelopes: AgentEventEnvelope[] = []
      for (const event of events) {
        const recorded = recordAndPublishEvent(session.sessionId, session.workspaceId, event, {
          detectedKind: envelopes.length === 0 ? detectedKind : undefined
        })
        if (!recorded.ok) return recorded
        if (recorded.value) envelopes.push(recorded.value)
      }

      return ok(envelopes)
    },

    listAgentEvents(sessionId: SessionId, afterSeq?: number): readonly AgentEventEnvelope[] {
      return storage.listAgentEvents(sessionId, afterSeq)
    },

    lastAgentSeq: id => storage.lastAgentSeq(id),
    pendingApprovalCount,

    readAgentHistory(sessionId, query, includeRuntime = false) {
      const page = storage.readAgentHistory(sessionId, query)
      if (!includeRuntime) return page
      return {
        ...page,
        pendingApprovals: pending(sessionId).map(item => item.envelope),
        configOptions: history.config(sessionId, page.throughSeq)
      }
    },

    readLatestSummary: history.readLatestSummary,
    waitForIdle: history.waitForIdle,

    async dispose(): Promise<void> {
      disposed = true
      history.dispose()
      unsubscribeRemoval()
      for (const timer of idleTimers.values()) {
        clearTimeout(timer)
      }
      idleTimers.clear()
      for (const [id, handle] of activeStructured) {
        const result = await stopHandle(id, handle)
        if (!result.ok) console.error('Agent cleanup failed', id, result.error)
      }
      lastBySession.clear()
    }
  }
}
