import { randomUUID } from 'node:crypto'
import {
  defaultAttachmentCapabilities,
  createTrace,
  ok,
  sanitizeTurnStartedAttachments,
  type AgentEvent,
  type AgentEventEnvelope,
  type AgentKind,
  type AgentQuotaSnapshot,
  type IAgentAdapter,
  type IAgentRegistry,
  type IEventBus,
  type ISessionStorage,
  type IStructuredAgentSession,
  type Result,
  type SessionId,
  type WorkspaceId
} from '@harbor/contracts'
import { eventMetadata, type RuntimeDiagnostics } from '../../event-bus/index.js'
import type { ISessionService } from '../../session/index.js'
import type { RateLimitRetryCoordinator } from './rate-limit-retry.js'
import type { RuntimeRegistry } from './runtime-registry.js'
import { deriveSessionPatch, type ActiveStructuredHandle, type PendingApprovalEntry, type RecordEventOptions } from './types.js'

export interface AgentEventBridgeDeps {
  readonly storage: ISessionStorage
  readonly eventBus: IEventBus
  readonly sessionService: ISessionService
  readonly agentRegistry: IAgentRegistry
  readonly diagnostics?: RuntimeDiagnostics
  readonly registry: RuntimeRegistry
  readonly getRetryCoordinator?: () => RateLimitRetryCoordinator | undefined
  readonly onCommandsUpdated?: (
    agentKind: string | null | undefined,
    commands: readonly import('@harbor/contracts').AgentComposerCommand[]
  ) => void
  readonly onQuotaUpdated?: (
    agentKind: AgentKind,
    snapshot: AgentQuotaSnapshot,
    mergeWindows?: boolean
  ) => void
  readonly onDrainReady?: (sessionId: SessionId, handle: ActiveStructuredHandle) => void
  readonly isDisposed: () => boolean
}

export interface AdapterHandleSnapshot {
  readonly adapter?: IAgentAdapter
  readonly generation?: number
}

export interface AgentEventBridge {
  bindLiveSession(
    sessionId: SessionId,
    liveSession: IStructuredAgentSession,
    workspaceId: WorkspaceId,
    resumed?: boolean | string,
    initialApprovals?: readonly PendingApprovalEntry[],
    adapterSnapshot?: AdapterHandleSnapshot
  ): ActiveStructuredHandle
  recordAndPublishEvent(
    sessionId: SessionId,
    workspaceId: WorkspaceId,
    rawEvent: AgentEvent,
    options?: RecordEventOptions
  ): Result<AgentEventEnvelope | null>
  forgetSession(sessionId: SessionId): void
  clear(): void
}

export function createAgentEventBridge(deps: AgentEventBridgeDeps): AgentEventBridge {
  const { storage, eventBus, sessionService, diagnostics, registry, isDisposed } = deps
  const lastBySession = new Map<
    SessionId,
    {
      seq: number
      staleStatus?: string
      failedTurn?: { reason?: string }
    }
  >()

  function recordAndPublishEvent(
    sessionId: SessionId,
    workspaceId: WorkspaceId,
    rawEvent: AgentEvent,
    recordOptions: RecordEventOptions = {}
  ): Result<AgentEventEnvelope | null> {
    const { permanentExit, localId, detectedKind } = recordOptions
    if (isDisposed()) return ok(null)
    const currentSession = sessionService.getSession(sessionId)
    if (!currentSession || currentSession.management === 'archived') return ok(null)

    if (rawEvent.type === 'quota.updated') {
      const kind = currentSession.agentKind ?? rawEvent.snapshot.agentKind
      if (kind) {
        deps.onQuotaUpdated?.(kind, rawEvent.snapshot, rawEvent.mergeWindows)
      }
      return ok(null)
    }

    const activeBefore = registry.activeStructured.get(sessionId)
    const traceBefore = diagnostics?.current()
    if (activeBefore && traceBefore && rawEvent.type === 'turn.started') {
      activeBefore.turn = { id: rawEvent.turnId, trace: traceBefore }
      activeBefore.nextTurn = undefined
    }

    const retryCoordinator = deps.getRetryCoordinator?.()
    if (retryCoordinator) {
      const intercept = retryCoordinator.onBeforeRecord(
        sessionId,
        workspaceId,
        currentSession,
        rawEvent,
        recordOptions
      )
      if (intercept.action === 'suppress') {
        return ok(null)
      }
      if (intercept.action === 'replace') {
        rawEvent = intercept.event
      } else if (intercept.event) {
        rawEvent = intercept.event
      }
    }

    let event: AgentEvent = rawEvent
    if (event.type === 'config.updated') {
      const handle = registry.activeStructured.get(sessionId)
      const mode = event.options.find(o => o.id === 'mode')
      if (handle && mode && mode.currentValue !== handle.appliedMode) delete handle.appliedMode
    }
    if (event.type === 'commands.updated') {
      deps.onCommandsUpdated?.(currentSession.agentKind, event.commands)
    }
    if (event.type === 'agent.detected') {
      const manifestCaps = deps.agentRegistry.getAdapter(event.agentKind)?.manifest.attachmentCapabilities
      const attachmentCapabilities =
        event.mode === 'pty'
          ? defaultAttachmentCapabilities()
          : event.attachmentCapabilities ??
            (currentSession.agentKind === event.agentKind
              ? currentSession.attachmentCapabilities
              : undefined) ??
            defaultAttachmentCapabilities(event.agentKind, manifestCaps)
      event = { ...event, attachmentCapabilities }
    }
    if (event.type === 'turn.started' && event.attachments !== undefined) {
      const hadRawAttachments = Array.isArray(event.attachments) && event.attachments.length > 0
      const cleanAttachments = sanitizeTurnStartedAttachments(event.attachments)
      const { attachments: _rawAttachments, ...rest } = event
      const needsFallbackPrompt =
        hadRawAttachments &&
        !cleanAttachments &&
        (!rest.userPrompt || !rest.userPrompt.trim()) &&
        !rest.workerNotice
      event = {
        ...rest,
        ...(needsFallbackPrompt ? { userPrompt: '[附件]' } : {}),
        ...(cleanAttachments ? { attachments: cleanAttachments } : {})
      }
    }
    const previous = lastBySession.get(sessionId)
    // Some adapters pair a finish with a separate, unscoped status.
    if (rawEvent.type === 'session.status' && previous?.staleStatus === rawEvent.status) {
      delete previous.staleStatus
      return ok(null)
    }
    // Suppress an adjacent unlabeled idle status right after a failed turn so error state stays visible.
    if (
      rawEvent.type === 'session.status' &&
      rawEvent.status === 'idle' &&
      rawEvent.reason === undefined &&
      previous?.failedTurn
    ) {
      return ok(null)
    }
    if (rawEvent.type === 'agent.session_bound') {
      if (currentSession.agentMode !== 'structured' || !currentSession.agentKind) return ok(null)
      if (!registry.supportsResume(currentSession.agentKind, sessionId)) {
        event = { ...rawEvent, resumable: false }
      }
    }

    const exiting =
      (rawEvent.type === 'agent.exited' && rawEvent.confirmed) ||
      (rawEvent.type === 'session.status' && rawEvent.status === 'exited')
    if (exiting) {
      const failedBeforeBinding = currentSession.launch?.switchedAtSeq && !currentSession.externalSessionId &&
        !currentSession.resumable && currentSession.status === 'error'
      if (!permanentExit && (failedBeforeBinding || registry.canResume(currentSession))) {
        if (currentSession.status === 'dormant') {
          registry.detachActiveHandle(sessionId)
          return ok(null)
        }
        if (currentSession.status === 'error') {
          registry.detachActiveHandle(sessionId)
          const updated = sessionService.updateAgentState(sessionId, {})
          if (updated.ok) {
            eventBus.publish({
              kind: 'session',
              payload: { type: 'session.updated', session: updated.value }
            })
          }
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

    const active = registry.activeStructured.get(sessionId)
    const approvals = active?.approvals
    if (event.type === 'approval.requested' && approvals?.get(event.requestId)?.resolving) {
      return ok(null)
    }
    // Answering an interactive question can start the next turn before
    // closing the previous one. Keep that history without settling the new turn.
    const start = event.type === 'turn.finished' ? storage.latestAgentEvent(sessionId, 'turn.started') : undefined
    const staleFinish = event.type === 'turn.finished' && start?.event.type === 'turn.started' &&
      start.event.turnId !== event.turnId
    const clearsApprovals =
      exiting ||
      (event.type === 'turn.finished' && !staleFinish) ||
      (event.type === 'session.status' && event.status === 'dormant')
    const resolving = event.type === 'approval.resolved' && approvals?.has(event.requestId)
    const remaining = clearsApprovals ? 0 : (approvals?.size ?? 0) - Number(!!resolving)
    let patch = permanentExit
      ? { status: 'exited' as const, resumable: false }
      : staleFinish ? null : deriveSessionPatch(event, currentSession)
    if (recordOptions.switchPatch) patch = recordOptions.switchPatch
    if (currentSession.launch?.switchedAtSeq && (event.type === 'turn.started' || event.type === 'turn.finished')) {
      patch = { ...patch, launch: { ...currentSession.launch, lastActiveSeq: envelope.seq } }
    }
    if (detectedKind) patch = { ...patch, agentMode: 'pty', agentKind: detectedKind }
    if (patch?.status && remaining > 0) patch = { ...patch, status: 'waiting_approval' }

    const committed = sessionService.commitAgentEvent(envelope, patch)
    if (!committed.ok) {
      diagnostics?.record({
        name: event.type,
        sessionId,
        workspaceId,
        source: 'service',
        target: 'state',
        phase: 'failed',
        code: committed.error.code,
        outcome: 'error'
      })
      return committed
    }

    const trace = diagnostics?.current()
    if (active && trace && event.type === 'turn.started') {
      active.turn = { id: event.turnId, trace }
      active.nextTurn = undefined
    }
    if (active && event.type === 'turn.finished' && active.turn?.id === event.turnId) {
      active.turn = undefined
    }
    if (
      event.type === 'approval.requested' ||
      event.type === 'approval.resolved' ||
      event.type === 'tool.started' ||
      event.type === 'tool.finished'
    ) {
      diagnostics?.record({
        ...eventMetadata({ kind: 'agent', payload: envelope }),
        source: 'adapter',
        target: 'service',
        phase: 'received'
      })
    }

    lastBySession.set(sessionId, {
      seq: envelope.seq,
      staleStatus: staleFinish && event.type === 'turn.finished'
        ? (event.outcome === 'failed' ? 'error' : 'idle') : undefined,
      failedTurn:
        event.type === 'turn.finished' && !staleFinish && event.outcome === 'failed'
          ? { reason: event.errorMessage }
          : event.type === 'session.status' && event.status === 'error' && previous?.failedTurn
            ? previous.failedTurn
            : undefined
    })
    if (clearsApprovals) approvals?.clear()
    else if (event.type === 'approval.requested' && localId !== undefined) {
      approvals?.set(event.requestId, { localId, envelope, resolving: false })
    } else if (event.type === 'approval.resolved') approvals?.delete(event.requestId)

    if (exiting) registry.detachActiveHandle(sessionId)
    if (patch) {
      // Exit changes live ownership. Re-project capabilities after releasing it.
      const session = exiting
        ? (sessionService.getSession(sessionId) ?? committed.value)
        : committed.value
      if (session.status === 'idle' || session.status === 'error') registry.refreshIdleTimer(sessionId)
      else registry.clearIdleTimer(sessionId)
      eventBus.publish({ kind: 'session', payload: { type: 'session.updated', session } })
    }
    eventBus.publish({ kind: 'agent', payload: envelope })

    const postHandle = registry.activeStructured.get(sessionId)
    if (
      postHandle?.draining &&
      !postHandle.stopping &&
      !postHandle.sending &&
      !postHandle.turn &&
      postHandle.approvals.size === 0
    ) {
      const latestSession = sessionService.getSession(sessionId)
      if (latestSession && (latestSession.status === 'idle' || latestSession.status === 'error')) {
        setImmediate(() => {
          if (!isDisposed() && registry.activeStructured.get(sessionId) === postHandle) {
            deps.onDrainReady?.(sessionId, postHandle)
          }
        })
      }
    }

    return ok(envelope)
  }

  function bindLiveSession(
    sessionId: SessionId,
    liveSession: IStructuredAgentSession,
    workspaceId: WorkspaceId,
    resumed: boolean | string = false,
    initialApprovals: readonly PendingApprovalEntry[] = [],
    adapterSnapshot?: AdapterHandleSnapshot
  ): ActiveStructuredHandle {
    // Local counters (including approval IDs) can restart at 1 in a resumed CLI.
    const prefix = typeof resumed === 'string' ? resumed : resumed ? randomUUID() + '/' : ''
    // Some adapters synchronously replay buffered events (including exit) in onEvent.
    let unsubscribe = (): void => {}
    const approvals = new Map<string, PendingApprovalEntry>()
    for (const entry of initialApprovals) {
      approvals.set(entry.envelope.event.type === 'approval.requested' ? entry.envelope.event.requestId : entry.localId, entry)
    }
    const resolvedAdapter =
      adapterSnapshot?.adapter ?? deps.agentRegistry.getAdapter(liveSession.agentKind)
    const adapterGeneration =
      adapterSnapshot?.generation ?? deps.agentRegistry.getGeneration?.(liveSession.agentKind) ?? 1
    const latestGeneration =
      deps.agentRegistry.getGeneration?.(liveSession.agentKind) ?? adapterGeneration
    const supportsInterrupt = resolvedAdapter
      ? Boolean(
          resolvedAdapter.supportsStructured && resolvedAdapter.manifest.supportsInterrupt === true
        )
      : true
    const supportsResume = resolvedAdapter
      ? Boolean(resolvedAdapter.supportsStructured && resolvedAdapter.manifest.supportsResume === true)
      : false
    const handle: ActiveStructuredHandle = {
      adapterInstance: resolvedAdapter,
      adapterGeneration,
      supportsInterrupt,
      supportsResume,
      ...(latestGeneration > adapterGeneration ? { draining: true } : {}),
      liveSession,
      stopping: false,
      approvals,
      unsubscribe: () => unsubscribe(),
      nextTurn: diagnostics?.current()
    }
    registry.activeStructured.set(sessionId, handle)
    unsubscribe = liveSession.onEvent((event) => {
      if (isDisposed() || handle.stopping || registry.activeStructured.get(sessionId) !== handle) {
        return
      }
      // Only the supervisor can commit a switch.
      if (event.type === 'session.status' && event.agentSwitch) return
      if(event.type==='turn.started'&& handle.workerContext && event.userPrompt?.endsWith(handle.workerContext)){
        event={...event,userPrompt:event.userPrompt.slice(0,-handle.workerContext.length)}
        handle.workerContext=undefined
      }
      const notification = handle.notification
      if (notification && event.type === 'turn.started' && event.userPrompt === notification.content) {
        event = { ...event, userPrompt: undefined, workerNotice: notification.notice }
        handle.notification = undefined
      }
      if (prefix && 'turnId' in event && event.turnId) {
        event = { ...event, turnId: prefix + event.turnId }
      }
      const localId = event.type === 'approval.requested' ? event.requestId : undefined
      if (event.type === 'approval.requested' || event.type === 'approval.resolved') {
        event = { ...event, requestId: prefix + event.requestId }
      }
      // A subprocess callback can run on a stream created long before the
      // current request. Link by the known Turn or approval, not its socket.
      const approval =
        event.type === 'approval.resolved' ? handle.approvals.get(event.requestId) : undefined
      const parent =
        event.type === 'turn.started'
          ? handle.nextTurn
          : (approval?.submission ??
            ('turnId' in event && event.turnId && handle.turn?.id === event.turnId
              ? handle.turn.trace
              : undefined))
      const trace = diagnostics && createTrace(parent ?? diagnostics.current())
      const commit = () => recordAndPublishEvent(sessionId, workspaceId, event, { localId })
      const recorded = diagnostics && trace ? diagnostics.run(trace, commit) : commit()
      if (!recorded.ok) {
        if (approval) approval.commitFailed = true
        console.error('Agent event not committed', sessionId, recorded.error.code)
      }
    })
    if (registry.activeStructured.get(sessionId) !== handle) unsubscribe()
    return handle
  }

  return {
    bindLiveSession,
    recordAndPublishEvent,
    forgetSession: (sessionId) => {
      lastBySession.delete(sessionId)
      deps.getRetryCoordinator?.()?.forgetSession(sessionId)
    },
    clear: () => {
      lastBySession.clear()
      deps.getRetryCoordinator?.()?.clear()
    }
  }
}
