import { resolveDefaults } from '@harbor/contracts'
import { randomUUID } from 'node:crypto'
import {
  createHarborError,
  err,
  ok,
  type AgentCatalogEntry,
  type AgentConfigOption,
  type AgentEventEnvelope,
  type HostedProcessInfo,
  type RequestId,
  type Result,
  type SessionId,
  type SessionRecord,
  type TraceContext
} from '@harbor/contracts'
import { applySafety, safetyMode } from './safety.js'
import { createAgentEventBridge } from './event-bridge.js'
import { createExternalSessionManager } from './external-sessions.js'
import { createHibernateWakeController } from './hibernate-wake.js'
import { createTurnReader } from './history.js'
import { createPtyObserver } from './pty-observer.js'
import { createRuntimeRegistry } from './runtime-registry.js'
import {
  workerPolicy,
  buildSessionEnv,
  DEFAULT_IDLE_HIBERNATE_MS,
  summarizePromptTitle,
  type AgentSupervisorOptions,
  type AgentTurnSummary,
  type CreateStructuredAgentInput,
  type IAgentSupervisor,
  type ImportExternalSessionInput,
  type ListExternalSessionsInput,
  type PendingApprovalEntry
} from './types.js'

export {
  summarizePromptTitle,
  type AgentSupervisorOptions,
  type AgentTurnSummary,
  type CreateStructuredAgentInput,
  type IAgentSupervisor,
  type ImportExternalSessionInput,
  type ListExternalSessionsInput
}

export function createAgentSupervisor(options: AgentSupervisorOptions): IAgentSupervisor {
  const { storage, eventBus, sessionService, ptyRuntime, agentRegistry, processHost, diagnostics } = options
  const idleHibernateMs = options.idleHibernateMs ?? DEFAULT_IDLE_HIBERNATE_MS
  const harborHome = options.harborHome?.trim()
  const harborBinDir = options.harborBinDir?.trim()

  const pendingCreations = new Set<SessionId>()
  let disposed = false
  const isDisposed = () => disposed

  const registry = createRuntimeRegistry({
    sessionService,
    agentRegistry,
    idleHibernateMs,
    isDisposed
  })

  const history = createTurnReader(storage, eventBus, registry.pendingApprovalCount)

  const eventBridge = createAgentEventBridge({
    storage,
    eventBus,
    sessionService,
    diagnostics,
    registry,
    isDisposed
  })

  function managedMode(session: SessionRecord) {
    const owner = session.createdByBotId || session.botId
    return owner ? safetyMode(storage.getBot?.(owner), session) : undefined
  }

  const lifecycle = createHibernateWakeController({
    managedMode,
    attachmentDir: options.attachmentDir,
    sessionService,
    agentRegistry,
    processHost,
    registry,
    eventBridge,
    getSavedConfig: (sessionId) => history.config(sessionId),
    harborHome,
    harborBinDir,
    protectedRoots: options.protectedRoots,
    beforeSessionSpawn: options.beforeSessionSpawn,
    isDisposed
  })

  const externalSessions = createExternalSessionManager({
    attachmentDir: options.attachmentDir,
    sessionService,
    agentRegistry,
    processHost,
    registry,
    eventBridge,
    pendingCreations,
    isDisposed
  })

  const ptyObserver = createPtyObserver({
    sessionService,
    ptyRuntime,
    agentRegistry,
    eventBridge,
    isDisposed
  })

  const unsubscribeRemoval = eventBus.subscribe((event) => {
    if (event.kind === 'session' && event.payload.type === 'session.removed') {
      eventBridge.forgetSession(event.payload.sessionId)
      registry.clearIdleTimer(event.payload.sessionId)
    }
  })

  async function sendTurn(
    sessionId: SessionId,
    content: string,
    turnOptions?: Parameters<IAgentSupervisor['sendTurn']>[2]
  ): Promise<Result<void>> {
    return sessionService.withRuntimeUse(sessionId, async () => {
      if (turnOptions?.interrupt) {
        const live = registry.activeStructured.get(sessionId)?.liveSession
        if (!live || !registry.supportsInterrupt(live.agentKind)) {
          return err(createHarborError('CONFLICT', 'No interruptible agent is active'))
        }
      }

      const handle = await lifecycle.ensureLiveHandle(sessionId)
      if (!handle.ok) return handle
      const memory = content.trim() && !handle.value.sending
        ? await options.prepareMemory?.(sessionId, content, undefined, turnOptions?.userMessage) : undefined
      if (registry.activeStructured.get(sessionId) !== handle.value) {
        return err(createHarborError('CONFLICT', 'Agent exited before receiving the turn'))
      }
      const stopping = turnOptions?.interrupt && !content.trim()
      if (!stopping && handle.value.sending) {
        return err(createHarborError('CONFLICT', 'A message is being sent to this session'))
      }
      const session = sessionService.getSession(sessionId)
      const mode = session && managedMode(session)
      if (mode && !turnOptions?.interrupt && handle.value.appliedMode !== mode) {
        handle.value.sending = true
        try {
          const checked = await applySafety(handle.value, mode)
          if (!checked.ok) return checked
          const latest = sessionService.getSession(sessionId)
          if (registry.activeStructured.get(sessionId) !== handle.value || !latest || managedMode(latest) !== mode)
            return err(createHarborError('CONFLICT', '会话或执行权限已变化，请重试'))
        } finally {
          handle.value.sending = false
        }
      }
      if (turnOptions?.beforeSend && !turnOptions.beforeSend()) {
        registry.refreshIdleTimer(sessionId)
        return err(createHarborError('CONFLICT', 'Background notification is no longer ready'))
      }
      registry.clearIdleTimer(sessionId)
      const send = async (trace?: TraceContext) => {
        if (trace) handle.value.nextTurn = trace
        const restriction = turnOptions?.readOnly && !turnOptions.decision
          ? '\n[Harbors] Read-only turn. Explain or inspect only. Do not edit, delegate, submit or perform side effects.'
          : ''
        const context = restriction + (turnOptions?.workerContext ?? '') +
          (stopping ? '' : options.turnContext?.(sessionId, content) ?? '') +
          (memory?.activate() ? memory.text : '')
        handle.value.workerContext = context || undefined
        const prefix = !stopping && sessionService.getSession(sessionId)?.createdByBotId ? workerPolicy : ''
        const notice = turnOptions?.workerNotice
        if (notice) handle.value.notification = {content, notice}
        const decision = turnOptions?.decision
        if (decision) handle.value.decision = decision
        const attachments = turnOptions?.attachments
        if (!stopping) handle.value.sending = true
        let sent: Result<void> | undefined
        try {
          sent = await handle.value.liveSession.sendTurn(
            prefix + content + (decision?.suffix ?? '') + context,
            turnOptions && { interrupt: turnOptions.interrupt, attachments, readOnly: turnOptions.readOnly }
          )
          return sent
        } finally {
          if (!stopping) handle.value.sending = false
          if (!sent?.ok) {
            if (handle.value.notification?.notice === notice) handle.value.notification = undefined
            if (handle.value.decision === decision) handle.value.decision = undefined
            if (handle.value.nextTurn === trace) handle.value.nextTurn = undefined
          }
        }
      }
      const sent = await (diagnostics?.atAdapter({ name: 'agent.sendTurn', sessionId }, send) ??
        send())
      if (!sent.ok) registry.refreshIdleTimer(sessionId)
      return sent
    })
  }

  return {
    hasPendingCreations: () => pendingCreations.size > 0,
    hasLiveSession: (sessionId) =>
      registry.activeStructured.has(sessionId) || lifecycle.hasInFlightResume(sessionId),
    supportsResume: registry.supportsResume,
    supportsInterrupt: registry.supportsInterrupt,
    supportsConfigure: registry.supportsConfigure,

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

      const defaults = resolveDefaults(options.defaults?.list() ?? [], {
        ...input, botAgent: input.botId ? input.kind : undefined, selected: input.botId ? undefined : input.kind
      })
      if (defaults.agent) input = { ...input, kind: defaults.agent }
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

      const sessionId: SessionId = input.reservedSessionId ?? `sess_${randomUUID()}`
      const hasPrompt = Boolean(input.initialPrompt && input.initialPrompt.trim().length > 0)
      const derivedInitialTitle =
        input.title?.trim() ||
        (hasPrompt && input.initialPrompt ? summarizePromptTitle(input.initialPrompt) : null) ||
        undefined
      const restrictWorker = input.createdByBotId && input.defaultSafetyMode === 'default'

      if (disposed || !sessionService.canStartRuntime('agent', 'structured')) {
        return err(createHarborError('UNAVAILABLE', 'Structured runtime unavailable'))
      }
      pendingCreations.add(sessionId)
      try {
        if (options.beforeSessionSpawn) {
          const now = Date.now()
          const pendingRecord: SessionRecord = {
            sessionId,
            workspaceId: input.workspaceId,
            cwd: input.cwd,
            title: derivedInitialTitle ?? `${input.kind} agent`,
            agentMode: 'structured',
            agentKind: input.kind,
            status: hasPrompt ? 'running' : 'idle',
            botId: input.botId ?? null,
            createdBySessionId: input.createdBySessionId ?? null,
            createdByBotId: input.createdByBotId ?? null,
            cols: 0,
            rows: 0,
            createdAtMs: now,
            updatedAtMs: now
          }
          await options.beforeSessionSpawn(pendingRecord).catch(() => {})
        }

        const spawned = await adapter.spawnStructured({
          attachmentDir: options.attachmentDir?.(sessionId),
          sessionId,
          workspaceId: input.workspaceId,
          cwd: input.cwd,
          model: input.model ?? (input.argsOverride || input.commandOverride ? undefined : defaults.model),
          effort: !input.model && !input.commandOverride && !input.argsOverride ? defaults.effort : undefined,
          isBotHome: Boolean(input.botId),
          env: buildSessionEnv(sessionId, input.env, input.botId, harborHome, harborBinDir, input.createdByBotId, options.protectedRoots, input.workspaceId),
          commandOverride: input.commandOverride,
          argsOverride: input.argsOverride,
          processHost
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
          ...(restrictWorker && { launch: { restrictWorker: true } }),
          createdByBotId: input.createdByBotId ?? null
        })

        const handle = eventBridge.bindLiveSession(sessionId, liveSession, input.workspaceId)
        if (registry.activeStructured.get(sessionId) !== handle) {
          return ok(sessionService.getSession(sessionId) ?? session)
        }
        eventBridge.recordAndPublishEvent(sessionId, input.workspaceId, {
          type: 'agent.detected',
          agentKind: input.kind,
          mode: 'structured',
          confidence: 1,
          detectedBy: 'adapter'
        })

        if (!input.botId && !input.createdByBotId && input.defaultSafetyMode) {
          await liveSession.setConfigOption?.('mode', input.defaultSafetyMode).catch(() => {})
        } else if (!hasPrompt) {
          const checked = await applySafety(handle, managedMode(session))
          if (!checked.ok) {
            await registry.stopHandle(sessionId, handle)
            return checked
          }
        }
        if (hasPrompt && input.initialPrompt) {
          const result = await sendTurn(sessionId, input.initialPrompt)
          if (!result.ok && registry.activeStructured.get(sessionId) === handle) {
            const stopped = await registry.stopHandle(sessionId, handle)
            if (!stopped.ok) return stopped
          }
          if (!result.ok) {
            // This ID has already been published. Preserve its diagnostics and history.
            if (!registry.activeStructured.has(sessionId)) {
              eventBridge.recordAndPublishEvent(sessionId, input.workspaceId, {
                type: 'session.status',
                status: 'error',
                reason: result.error.message
              })
            }
            return result
          }
        }

        if (!hasPrompt) {
          registry.refreshIdleTimer(sessionId)
        }

        return ok(sessionService.getSession(sessionId) ?? session)
      } finally {
        pendingCreations.delete(sessionId)
      }
    },

    listExternalSessions: externalSessions.listExternalSessions,
    importExternalSession: externalSessions.importExternalSession,

    sendTurn,

    async approve(
      sessionId: SessionId,
      requestId: RequestId,
      decision: 'allow' | 'deny',
      reason?: string
    ): Promise<Result<void>> {
      return sessionService.withRuntimeUse(sessionId, async () => {
        const handle = registry.activeStructured.get(sessionId)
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
          const result = await (diagnostics?.atAdapter(
            {
              name: 'agent.approve',
              sessionId,
              approvalId: requestId,
              workspaceId: request.envelope.workspaceId,
              seq: request.envelope.seq,
              turnId:
                request.envelope.event.type === 'approval.requested'
                  ? request.envelope.event.turnId
                  : undefined
            },
            resolve
          ) ?? resolve())
          if (
            request.commitFailed ||
            (!result.ok &&
              ['INTERNAL', 'TIMEOUT', 'OUTCOME_UNKNOWN', 'CANCELLED'].includes(result.error.code))
          ) {
            return err(
              createHarborError('OUTCOME_UNKNOWN', 'Approval outcome unknown. Check the session.')
            )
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
          return err(
            createHarborError('OUTCOME_UNKNOWN', 'Approval outcome unknown. Check the session.')
          )
        }
      })
    },

    async setConfigOption(
      sessionId: SessionId,
      configId: string,
      value: string
    ): Promise<Result<readonly AgentConfigOption[]>> {
      return sessionService.withRuntimeUse(sessionId, async () => {
        const handle = await lifecycle.ensureLiveHandle(sessionId)
        if (!handle.ok) return handle
        const { liveSession } = handle.value
        if (registry.activeStructured.get(sessionId) !== handle.value || !liveSession.setConfigOption) {
          return err(
            createHarborError(
              'UNAVAILABLE',
              `Agent "${liveSession.agentKind}" cannot update runtime config`
            )
          )
        }
        const session = sessionService.getSession(sessionId)
        if (configId === 'mode' && session && managedMode(session))
          return err(createHarborError('CONFLICT', '请在 Bot 设置中更改执行权限'))
        const res = await liveSession.setConfigOption(configId, value)
        registry.refreshIdleTimer(sessionId)
        return res
      })
    },

    hibernate: lifecycle.hibernate,

    async stop(sessionId: SessionId): Promise<Result<void>> {
      const handle = registry.activeStructured.get(sessionId)
      if (!handle) {
        return err(
          createHarborError('NOT_FOUND', `Active structured agent not found: ${sessionId}`)
        )
      }
      const result = await registry.stopHandle(sessionId, handle)
      if (!result.ok) return result
      const session = sessionService.getSession(sessionId)
      if (!session) return err(createHarborError('NOT_FOUND', 'Session removed during stop'))
      const recorded = eventBridge.recordAndPublishEvent(
        sessionId,
        session.workspaceId,
        {
          type: 'session.status',
          status: 'exited',
          reason: 'Agent stopped by user'
        },
        { permanentExit: true }
      )
      return recorded.ok ? ok(undefined) : recorded
    },

    probePtySession: ptyObserver.probePtySession,
    ingestHook: ptyObserver.ingestHook,

    listAgentEvents(sessionId: SessionId, afterSeq?: number): readonly AgentEventEnvelope[] {
      return storage.listAgentEvents(sessionId, afterSeq)
    },

    lastAgentSeq: (id) => storage.lastAgentSeq(id),
    pendingApprovalCount: registry.pendingApprovalCount,

    readAgentHistory(sessionId, query, includeRuntime = false) {
      const page = storage.readAgentHistory(sessionId, query)
      if (!includeRuntime) return page
      return {
        ...page,
        pendingApprovals: registry.pendingApprovals(sessionId).map((item) => item.envelope),
        configOptions: history.config(sessionId, page.throughSeq)
      }
    },

    refreshIdleTimer:registry.refreshIdleTimer,
    readLatestSummary: history.readLatestSummary,
    waitForIdle: history.waitForIdle,

    async attachHostedSession(info: HostedProcessInfo): Promise<Result<SessionRecord>> {
      if (disposed || !processHost) {
        return err(createHarborError('UNAVAILABLE', 'Structured runtime or processHost unavailable'))
      }
      const existing = sessionService.getSession(info.sessionId)
      if (!existing || existing.management === 'archived' || existing.agentMode !== 'structured') {
        return err(createHarborError('NOT_FOUND', `Session not eligible for reattach: ${info.sessionId}`))
      }
      if (registry.activeStructured.has(info.sessionId)) {
        return ok(existing)
      }
      const kind = info.meta.agentKind ?? existing.agentKind
      const adapter = kind ? agentRegistry.getAdapter(kind) : undefined
      if (!adapter?.attachStructured) {
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Adapter "${String(kind)}" does not support process-host reattach`
          )
        )
      }

      const pendingMap = new Map<RequestId, AgentEventEnvelope>()
      for (const envelope of storage.listAgentEvents(info.sessionId)) {
        const ev = envelope.event
        if (ev.type === 'approval.requested') {
          pendingMap.set(ev.requestId, envelope)
        } else if (ev.type === 'approval.resolved') {
          pendingMap.delete(ev.requestId)
        } else if (
          ev.type === 'agent.exited' ||
          (ev.type === 'session.status' && (ev.status === 'exited' || ev.status === 'dormant'))
        ) {
          pendingMap.clear()
        }
      }
      const initialApprovals: PendingApprovalEntry[] = []
      for (const [requestId, envelope] of pendingMap) {
        const slashIdx = requestId.indexOf('/')
        const suffix = slashIdx !== -1 ? requestId.slice(slashIdx + 1) : requestId
        const localId =
          info.meta.pendingApprovals && !info.meta.pendingApprovals[requestId] && slashIdx !== -1
            ? suffix
            : requestId
        initialApprovals.push({
          localId,
          envelope,
          resolving: false
        })
      }

      const attached = await adapter.attachStructured({
        processHost,
        hostedProcess: info,
        cwd: existing.cwd,
        workspaceId: existing.workspaceId
      })
      if (!attached.ok) {
        return attached
      }

      const liveSession = attached.value
      if (disposed) {
        await liveSession.detach?.()
        return err(createHarborError('UNAVAILABLE', 'Supervisor disposed'))
      }
      // A resumed CLI's local turn IDs were namespaced before handover.
      const start = storage.latestAgentEvent(info.sessionId, 'turn.started')?.event
      const localId = info.meta.turnId
      const prefix = start?.type === 'turn.started' && localId && start.turnId.endsWith('/' + localId)
        ? start.turnId.slice(0, -localId.length) : ''
      eventBridge.bindLiveSession(
        info.sessionId,
        liveSession,
        existing.workspaceId,
        prefix,
        initialApprovals
      )
      sessionService.updateAgentState(info.sessionId, {})
      registry.refreshIdleTimer(info.sessionId)
      return ok(sessionService.getSession(info.sessionId) ?? existing)
    },

    async dispose(disposeOpts?: { readonly preserveHosted?: boolean }): Promise<void> {
      disposed = true
      history.dispose()
      unsubscribeRemoval()
      await registry.disposeAll(disposeOpts)
      eventBridge.clear()
    }
  }
}
