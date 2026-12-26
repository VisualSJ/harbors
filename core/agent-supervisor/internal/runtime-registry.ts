import {
  createHarborError,
  err,
  ok,
  type AgentKind,
  type IAgentRegistry,
  type Result,
  type SessionId,
  type SessionRecord
} from '@harbor/contracts'
import type { ISessionService } from '../../session/index.js'
import type { ActiveStructuredHandle, PendingApprovalEntry } from './types.js'

export interface RuntimeRegistryDeps {
  readonly sessionService: ISessionService
  readonly agentRegistry: IAgentRegistry
  readonly idleHibernateMs: number
  readonly hasQueuedWork?: (sessionId: SessionId) => boolean
  readonly onHandleDetached?: (sessionId: SessionId, handle: ActiveStructuredHandle) => void
  readonly onDrainReady?: (sessionId: SessionId, handle: ActiveStructuredHandle) => void
  readonly isDisposed: () => boolean
}

export interface RuntimeRegistry {
  readonly activeStructured: Map<SessionId, ActiveStructuredHandle>
  pendingApprovals(id: SessionId): readonly PendingApprovalEntry[]
  pendingApprovalCount(id: SessionId): number
  supportsResume(kind: AgentKind, sessionId?: SessionId): boolean
  supportsInterrupt(kind: AgentKind, sessionId?: SessionId): boolean
  canResume(session: SessionRecord): boolean
  supportsConfigure(sessionId: SessionId, kind: AgentKind): boolean
  clearIdleTimer(sessionId: SessionId): void
  refreshIdleTimer(sessionId: SessionId, options?: { readonly skipDrainCheck?: boolean }): void
  detachActiveHandle(sessionId: SessionId): void
  stopHandle(sessionId: SessionId, handle: ActiveStructuredHandle): Promise<Result<void>>
  disposeAll(options?: { readonly preserveHosted?: boolean }): Promise<void>
}

export function createRuntimeRegistry(deps: RuntimeRegistryDeps): RuntimeRegistry {
  const { sessionService, agentRegistry, idleHibernateMs, isDisposed } = deps
  const activeStructured = new Map<SessionId, ActiveStructuredHandle>()
  const idleTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()

  function pendingApprovals(id: SessionId): readonly PendingApprovalEntry[] {
    const approvals = activeStructured.get(id)?.approvals
    return approvals ? [...approvals.values()].filter((request) => !request.resolving) : []
  }

  function pendingApprovalCount(id: SessionId): number {
    return pendingApprovals(id).length
  }

  function supportsResume(kind: AgentKind, sessionId?: SessionId): boolean {
    if (sessionId !== undefined) {
      const handle = activeStructured.get(sessionId)
      if (handle) return handle.supportsResume
    }
    const adapter = agentRegistry.getAdapter(kind)
    return !!adapter?.supportsStructured && adapter.manifest.supportsResume === true
  }

  function supportsInterrupt(kind: AgentKind, sessionId?: SessionId): boolean {
    if (sessionId !== undefined) {
      const handle = activeStructured.get(sessionId)
      if (handle) return handle.supportsInterrupt
    }
    const adapter = agentRegistry.getAdapter(kind)
    return !!adapter?.supportsStructured && adapter.manifest.supportsInterrupt === true
  }

  function canResume(session: SessionRecord): boolean {
    return (
      session.agentMode === 'structured' &&
      !!session.agentKind &&
      supportsResume(session.agentKind, session.sessionId) &&
      !!session.resumable &&
      !!session.externalSessionId?.trim()
    )
  }

  function supportsConfigure(sessionId: SessionId, kind: AgentKind): boolean {
    const handle = activeStructured.get(sessionId)
    return handle
      ? !!handle.liveSession.setConfigOption
      : agentRegistry.getAdapter(kind)?.manifest.supportsConfig === true
  }

  function clearIdleTimer(sessionId: SessionId): void {
    const timer = idleTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      idleTimers.delete(sessionId)
    }
  }

  function refreshIdleTimer(
    sessionId: SessionId,
    options?: { readonly skipDrainCheck?: boolean }
  ): void {
    clearIdleTimer(sessionId)
    if (isDisposed()) return
    if (!options?.skipDrainCheck) {
      const activeHandle = activeStructured.get(sessionId)
      if (activeHandle?.draining && !activeHandle.stopping) {
        setImmediate(() => {
          if (!isDisposed() && activeStructured.get(sessionId) === activeHandle) {
            deps.onDrainReady?.(sessionId, activeHandle)
          }
        })
      }
    }
    if (idleHibernateMs <= 0) return
    const session = sessionService.getSession(sessionId)
    if (
      !session ||
      session.keepAlive ||
      !activeStructured.has(sessionId) ||
      (session.status !== 'idle' && session.status !== 'error') ||
      !canResume(session)
    ) {
      return
    }
    const isManagedChild = Boolean(
      session.createdByBotId || session.delegatedFrom || session.launch?.delegatedFrom
    )
    const timer = setTimeout(() => {
      idleTimers.delete(sessionId)
      if (deps.hasQueuedWork?.(sessionId)) {
        return
      }
      const latest = sessionService.getSession(sessionId)
      if (
        !isDisposed() &&
        latest &&
        !latest.keepAlive &&
        (latest.status === 'idle' || latest.status === 'error') &&
        canResume(latest) &&
        activeStructured.has(sessionId)
      ) {
        const latestIsManagedChild = Boolean(
          latest.createdByBotId || latest.delegatedFrom || latest.launch?.delegatedFrom
        )
        if (latest.status === 'error' && !latestIsManagedChild) {
          const handle = activeStructured.get(sessionId)
          if (!handle) return
          void sessionService
            .reclaimIdleRuntime(sessionId, () => stopHandle(sessionId, handle))
            .then((result) => {
              if (!result.ok) refreshIdleTimer(sessionId, { skipDrainCheck: true })
            })
          return
        }
        void sessionService.hibernateSession(sessionId).then((result) => {
          if (!result.ok) refreshIdleTimer(sessionId, { skipDrainCheck: true })
        })
      }
    }, isManagedChild ? Math.min(120_000, idleHibernateMs) : idleHibernateMs)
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
      deps.onHandleDetached?.(sessionId, handle)
    }
  }

  async function stopHandle(
    sessionId: SessionId,
    handle: ActiveStructuredHandle
  ): Promise<Result<void>> {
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
      if (activeStructured.get(sessionId) === handle) {
        refreshIdleTimer(sessionId, { skipDrainCheck: true })
      }
    }
  }

  async function disposeAll(options?: { readonly preserveHosted?: boolean }): Promise<void> {
    for (const timer of idleTimers.values()) {
      clearTimeout(timer)
    }
    idleTimers.clear()
    const preserveHosted = options?.preserveHosted === true
    for (const [id, handle] of activeStructured) {
      if (preserveHosted && handle.liveSession.detach) {
        handle.stopping = true
        detachActiveHandle(id)
        await handle.liveSession.detach().catch((error) => {
          console.error('Agent detach failed', id, error)
        })
        continue
      }
      const result = await stopHandle(id, handle)
      if (!result.ok) console.error('Agent cleanup failed', id, result.error)
    }
  }

  return {
    activeStructured,
    pendingApprovals,
    pendingApprovalCount,
    supportsResume,
    supportsInterrupt,
    canResume,
    supportsConfigure,
    clearIdleTimer,
    refreshIdleTimer,
    detachActiveHandle,
    stopHandle,
    disposeAll
  }
}
