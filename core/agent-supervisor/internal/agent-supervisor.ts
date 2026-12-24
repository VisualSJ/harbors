import {
  defaultAttachmentCapabilities,
  normalizePermissionTier,
  resolveDefaults
} from '@harbor/contracts'
import { randomUUID } from 'node:crypto'
import {
  createHarborError,
  err,
  ok,
  type AgentCatalogEntry,
  type AgentConfigOption,
  type AgentEventEnvelope,
  type HostedProcessInfo,
  type PermissionTier,
  type RequestId,
  type Result,
  type SessionId,
  type SessionRecord,
  type TraceContext
} from '@harbor/contracts'
import { applySafety, checkAdapterSafetyCapabilities, safetyMode } from './safety.js'
import { createComposerCommandCache } from './composer-discovery.js'
import { createAgentEventBridge } from './event-bridge.js'
import { createExternalSessionManager } from './external-sessions.js'
import { createHibernateWakeController } from './hibernate-wake.js'
import { createTurnReader } from './history.js'
import { createPtyObserver } from './pty-observer.js'
import { createAgentQuotaTracker } from './quota-tracker.js'
import {
  createRateLimitRetryCoordinator,
  type RateLimitRetryCoordinator
} from './rate-limit-retry.js'
import { createRuntimeRegistry } from './runtime-registry.js'
import {
  buildSessionEnv,
  DEFAULT_IDLE_HIBERNATE_MS,
  isGenericDefaultTitle,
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
    hasQueuedWork: options.hasQueuedWork,
    isDisposed
  })

  const history = createTurnReader(storage, eventBus, registry.pendingApprovalCount)
  const commandCache = createComposerCommandCache()
  const quotaTracker = createAgentQuotaTracker({
    agentRegistry,
    onUpdated: (snapshot) => {
      if (!disposed) {
        eventBus.publish({ kind: 'quota', payload: { type: 'quota.updated', snapshot } })
      }
    }
  })

  let retryCoordinator: RateLimitRetryCoordinator | undefined

  const eventBridge = createAgentEventBridge({
    storage,
    eventBus,
    sessionService,
    diagnostics,
    registry,
    getRetryCoordinator: () => retryCoordinator,
    onCommandsUpdated: (kind, cmds) => commandCache.recordProtocolCommands(kind, cmds),
    onQuotaUpdated: (kind, snapshot, mergeWindows) =>
      quotaTracker.recordPassive(kind, snapshot, mergeWindows),
    isDisposed
  })

  function managedMode(session: SessionRecord) {
    if (session.launch?.nativeLaunchMode || session.launch?.runtimeNativeMode) return undefined
    const owner = session.botId || session.createdByBotId
    return safetyMode(owner ? storage.getBot?.(owner) : undefined, session, options.defaults?.list() ?? [])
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
    beforeSessionSpawn: options.beforeSessionSpawn,
    isDisposed
  })

  retryCoordinator = createRateLimitRetryCoordinator({
    options: options.rateLimitRetry,
    peekQuota: (kind) => quotaTracker.peek(kind),
    refreshQuotaAsync: (kind) => {
      if (!kind || disposed) return
      const adapter = agentRegistry.getAdapter(kind)
      if (!adapter || typeof adapter.getQuota !== 'function') return
      void quotaTracker.query({ agentKind: kind, refresh: true }).catch(() => {})
    },
    hasActiveHandle: (sessionId) => registry.activeStructured.has(sessionId),
    canResume: (session) => registry.canResume(session),
    detachActiveHandle: (sessionId) => registry.detachActiveHandle(sessionId),
    isDisposed,
    recordEvent: (sessionId, workspaceId, ev, opts) =>
      eventBridge.recordAndPublishEvent(sessionId, workspaceId, ev, opts),
    executeRetrySend: async ({
      sessionId,
      track,
      content,
      attachments,
      readOnly,
      workerContext
    }) => {
      return sessionService.withRuntimeUse(sessionId, async () => {
        if (disposed || !retryCoordinator?.isWaitingOrLaunching(sessionId) || track.phase !== 'waiting_timer') {
          return ok(undefined)
        }
        const handle = await lifecycle.ensureLiveHandle(sessionId, { forRetry: true })
        if (!handle.ok) return handle
        if (registry.activeStructured.get(sessionId) !== handle.value) {
          return err(createHarborError('CONFLICT', 'Agent exited before receiving retry turn'))
        }
        if (disposed || !retryCoordinator.isWaitingOrLaunching(sessionId) || track.phase !== 'waiting_timer') {
          return ok(undefined)
        }
        const session = sessionService.getSession(sessionId)
        const mode = session && managedMode(session)
        if (mode && handle.value.appliedMode !== mode) {
          handle.value.sending = true
          try {
            const checked = await applySafety(handle.value, mode, history.config(sessionId))
            if (!checked.ok) return checked
            const latest = sessionService.getSession(sessionId)
            if (
              registry.activeStructured.get(sessionId) !== handle.value ||
              !latest ||
              managedMode(latest) !== mode
            ) {
              return err(createHarborError('CONFLICT', '会话或执行权限已变化，请重试'))
            }
          } finally {
            handle.value.sending = false
          }
        }
        if (disposed || !retryCoordinator.isWaitingOrLaunching(sessionId) || track.phase !== 'waiting_timer') {
          return ok(undefined)
        }
        registry.clearIdleTimer(sessionId)
        track.totalHops += 1
        track.phase = 'launching_hop'
        const send = async (trace?: TraceContext) => {
          if (trace) handle.value.nextTurn = trace
          const restriction = readOnly
            ? '\n[Harbors] Read-only turn. Explain or inspect only. Do not edit, delegate or perform side effects.'
            : ''
          const context =
            restriction +
            (workerContext ?? '') +
            (options.turnContext?.(sessionId, content) ?? '')
          handle.value.workerContext = context || undefined
          handle.value.sending = true
          let sent: Result<void> | undefined
          try {
            sent = await handle.value.liveSession.sendTurn(
              content + context,
              attachments || readOnly !== undefined ? { attachments, readOnly } : undefined
            )
            return sent
          } finally {
            handle.value.sending = false
            if (!sent?.ok && handle.value.nextTurn === trace) {
              handle.value.nextTurn = undefined
            }
          }
        }
        const sent = await (diagnostics?.atAdapter({ name: 'agent.sendTurn', sessionId }, send) ??
          send())
        if (!sent.ok) registry.refreshIdleTimer(sessionId)
        return sent
      })
    }
  })

  const externalSessions = createExternalSessionManager({
    attachmentDir: options.attachmentDir,
    harborHome,
    harborBinDir,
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

  const recentClientMessageIds = new Map<SessionId, string[]>()

  const unsubscribeRemoval = eventBus.subscribe((event) => {
    if (event.kind === 'session' && event.payload.type === 'session.removed') {
      eventBridge.forgetSession(event.payload.sessionId)
      registry.clearIdleTimer(event.payload.sessionId)
      recentClientMessageIds.delete(event.payload.sessionId)
    }
  })

  async function sendTurn(
    sessionId: SessionId,
    content: string,
    turnOptions?: Parameters<IAgentSupervisor['sendTurn']>[2]
  ): Promise<Result<void>> {
    const clientMessageId = turnOptions?.clientMessageId?.trim() || undefined
    if (clientMessageId && !turnOptions?.interrupt) {
      const recent = recentClientMessageIds.get(sessionId)
      if (recent?.includes(clientMessageId)) {
        return ok(undefined)
      }
      const latestStart = storage.latestAgentEvent(sessionId, 'turn.started')
      if (
        latestStart?.event.type === 'turn.started' &&
        latestStart.event.clientMessageId === clientMessageId
      ) {
        const latestFinish = storage.latestAgentEvent(sessionId, 'turn.finished', Infinity)
        const didFail =
          latestFinish &&
          latestFinish.seq > latestStart.seq &&
          latestFinish.event.type === 'turn.finished' &&
          latestFinish.event.outcome === 'failed'
        if (!didFail) {
          return ok(undefined)
        }
      }
    }
    return sessionService.withRuntimeUse(sessionId, async () => {
      if (clientMessageId && !turnOptions?.interrupt) {
        const recent = recentClientMessageIds.get(sessionId)
        if (recent?.includes(clientMessageId)) {
          return ok(undefined)
        }
      }
      let effectiveOptions = turnOptions
      if (effectiveOptions?.interrupt) {
        const interruptedRetry = retryCoordinator?.interruptRetry(sessionId)
        if (interruptedRetry) {
          const live = registry.activeStructured.get(sessionId)?.liveSession
          if (interruptedRetry.wasLaunching && live && registry.supportsInterrupt(live.agentKind)) {
            await live.sendTurn('', { interrupt: true }).catch(() => {})
          }
          eventBridge.recordAndPublishEvent(
            sessionId,
            interruptedRetry.workspaceId,
            {
              type: 'turn.finished',
              turnId: interruptedRetry.canonicalTurnId,
              outcome: 'interrupted'
            },
            { bypassRetry: true }
          )
          const cur = sessionService.getSession(sessionId)
          if (!registry.activeStructured.has(sessionId)) {
            if (cur) {
              eventBridge.recordAndPublishEvent(
                sessionId,
                interruptedRetry.workspaceId,
                {
                  type: 'session.status',
                  status: registry.canResume(cur) ? 'dormant' : 'exited',
                  reason: 'Retry interrupted'
                },
                { bypassRetry: true }
              )
            }
          } else {
            eventBridge.recordAndPublishEvent(
              sessionId,
              interruptedRetry.workspaceId,
              { type: 'session.status', status: 'idle' },
              { bypassRetry: true }
            )
            registry.refreshIdleTimer(sessionId)
          }
          if (!content.trim() && !effectiveOptions.attachments?.length) {
            return ok(undefined)
          }
          effectiveOptions = { ...effectiveOptions, interrupt: undefined }
        } else {
          const live = registry.activeStructured.get(sessionId)?.liveSession
          if (!live || !registry.supportsInterrupt(live.agentKind)) {
            return err(createHarborError('CONFLICT', 'No interruptible agent is active'))
          }
        }
      }

      if (!effectiveOptions?.interrupt && retryCoordinator?.isWaitingOrLaunching(sessionId)) {
        return err(createHarborError('CONFLICT', 'Session is waiting to retry a rate-limited turn'))
      }

      const handle = await lifecycle.ensureLiveHandle(sessionId)
      if (!handle.ok) return handle
      if (registry.activeStructured.get(sessionId) !== handle.value) {
        return err(createHarborError('CONFLICT', 'Agent exited before receiving the turn'))
      }
      const stopping = effectiveOptions?.interrupt && !content.trim()
      if (!stopping && handle.value.sending) {
        return err(createHarborError('CONFLICT', 'A message is being sent to this session'))
      }
      const session = sessionService.getSession(sessionId)
      const mode = session && managedMode(session)
      if (mode && !effectiveOptions?.interrupt && handle.value.appliedMode !== mode) {
        handle.value.sending = true
        try {
          const checked = await applySafety(handle.value, mode, history.config(sessionId))
          if (!checked.ok) return checked
          const latest = sessionService.getSession(sessionId)
          if (registry.activeStructured.get(sessionId) !== handle.value || !latest || managedMode(latest) !== mode)
            return err(createHarborError('CONFLICT', '会话或执行权限已变化，请重试'))
        } finally {
          handle.value.sending = false
        }
      }
      if (effectiveOptions?.beforeSend && !effectiveOptions.beforeSend()) {
        registry.refreshIdleTimer(sessionId)
        return err(createHarborError('CONFLICT', 'Background notification is no longer ready'))
      }
      registry.clearIdleTimer(sessionId)
      const send = async (trace?: TraceContext) => {
        if (trace) handle.value.nextTurn = trace
        const restriction = effectiveOptions?.readOnly
          ? '\n[Harbors] Read-only turn. Explain or inspect only. Do not edit, delegate or perform side effects.'
          : ''
        const context = restriction + (effectiveOptions?.workerContext ?? '') +
          (stopping ? '' : options.turnContext?.(sessionId, content) ?? '')
        handle.value.workerContext = context || undefined
        const notice = effectiveOptions?.workerNotice
        if (notice) handle.value.notification = {content, notice}
        const attachments = effectiveOptions?.attachments
        if (!stopping) {
          handle.value.sending = true
          retryCoordinator?.prepareSubmission(sessionId, {
            content,
            attachments,
            readOnly: effectiveOptions?.readOnly,
            workerContext: effectiveOptions?.workerContext
          })
        }
        let sent: Result<void> | undefined
        try {
          sent = await handle.value.liveSession.sendTurn(
            content + context,
            effectiveOptions && {
              interrupt: effectiveOptions.interrupt,
              attachments,
              readOnly: effectiveOptions.readOnly,
              ...(clientMessageId ? { clientMessageId } : {})
            }
          )
          if (sent.ok && clientMessageId && !stopping) {
            const list = recentClientMessageIds.get(sessionId) ?? []
            list.push(clientMessageId)
            if (list.length > 32) list.splice(0, list.length - 32)
            recentClientMessageIds.set(sessionId, list)
          }
          return sent
        } finally {
          if (!stopping) handle.value.sending = false
          if (!sent?.ok) {
            if (!stopping) retryCoordinator?.cancelPendingSubmission(sessionId)
            if (handle.value.notification?.notice === notice) handle.value.notification = undefined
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
      registry.activeStructured.has(sessionId) ||
      lifecycle.hasInFlightResume(sessionId) ||
      Boolean(retryCoordinator?.hasPendingRetry(sessionId)),
    supportsResume: registry.supportsResume,
    supportsInterrupt: (kind, sessionId) =>
      Boolean(sessionId && retryCoordinator?.hasPendingRetry(sessionId)) ||
      registry.supportsInterrupt(kind),
    supportsConfigure: registry.supportsConfigure,

    catalog(): Promise<readonly AgentCatalogEntry[]> {
      return agentRegistry.catalog()
    },

    async queryQuotas(input) {
      if (disposed) return []
      return quotaTracker.query(input)
    },

    async discoverCommands(input): Promise<readonly import('@harbor/contracts').AgentComposerCommand[]> {
      const session = input.sessionId ? sessionService.getSession(input.sessionId) : undefined
      const effectiveKind = input.agentKind ?? session?.agentKind ?? 'claude'
      const effectiveCwd = input.cwd ?? session?.cwd
      const sessionCommands = input.sessionId ? history.commands(input.sessionId) : undefined
      if (sessionCommands && sessionCommands.length > 0) {
        commandCache.recordProtocolCommands(effectiveKind, sessionCommands)
      }
      return commandCache.discover({
        agentKind: effectiveKind,
        cwd: effectiveCwd,
        sessionCommands
      })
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

      const ownerBotId = input.botId || input.createdByBotId
      const ownerBot = ownerBotId ? storage.getBot?.(ownerBotId) : undefined
      const defaults = resolveDefaults(options.defaults?.list() ?? [], {
        ...input,
        botAgent: input.botId ? input.kind : ownerBot?.agentKind,
        botSafetyMode: ownerBot?.safetyMode,
        selected: input.botId ? undefined : input.kind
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
      const explicitSafety = normalizePermissionTier(input.defaultSafetyMode, input.kind)
      if (input.nativeLaunchMode && input.nativeLaunchMode.agent !== input.kind) {
        return err(createHarborError('CONFLICT', '指定的原厂模式不属于目标引擎，请重新选择'))
      }
      if (input.runtimeNativeMode && input.runtimeNativeMode.agent !== input.kind) {
        return err(createHarborError('CONFLICT', '运行时模式不属于目标引擎，请重新选择'))
      }
      const runtimeNativeMode = input.runtimeNativeMode?.value
      const nativeLaunchMode = input.nativeLaunchMode?.value ?? (explicitSafety || runtimeNativeMode || input.fallbackUnsupportedSafetyToDefault ? undefined : defaults.nativeLaunchMode)
      if (nativeLaunchMode && !adapter.nativeLaunchModes?.some(choice => choice.value === nativeLaunchMode && !choice.disabled)) {
        return err(createHarborError('CONFLICT', `${input.kind} 未声明支持启动模式 ${nativeLaunchMode}，请重新选择`))
      }
      const isManagedBotOrChild = Boolean(input.botId || input.createdByBotId || input.delegatedFrom)
      const botPolicyTier = isManagedBotOrChild
        ? safetyMode(
            ownerBot,
            {
              agentKind: input.kind,
              botId: input.botId ?? null,
              createdByBotId: input.createdByBotId ?? null,
              delegatedFrom: input.delegatedFrom,
              launch: undefined
            },
            options.defaults?.list() ?? []
          )
        : undefined

      const effectiveLaunchSafety: PermissionTier | undefined = nativeLaunchMode || runtimeNativeMode || input.fallbackUnsupportedSafetyToDefault
        ? undefined : explicitSafety ?? botPolicyTier ?? defaults.safetyMode
      // Capture defaults once. Later edits to Bot defaults belong to future sessions.
      const persistedSafetyMode = effectiveLaunchSafety

      const preSpawnCapCheck = checkAdapterSafetyCapabilities(
        adapter.safetyCapabilities,
        effectiveLaunchSafety,
        input.kind
      )
      if (!preSpawnCapCheck.ok) {
        return preSpawnCapCheck
      }

      const suppressDefaults = Boolean(input.commandOverride || input.argsOverride)
      const effectiveModel = input.model ?? (suppressDefaults ? undefined : defaults.model)
      const effectiveEffort = suppressDefaults
        ? undefined
        : input.effort !== undefined
          ? input.effort
          : !input.model || input.model === defaults.model
            ? defaults.effort
            : undefined

      if (disposed || !sessionService.canStartRuntime('agent', 'structured')) {
        return err(createHarborError('UNAVAILABLE', 'Structured runtime unavailable'))
      }
      if (
        input.lazy === true &&
        !hasPrompt &&
        !input.createdBySessionId &&
        !input.commandOverride &&
        !input.argsOverride
      ) {
        return ok(
          sessionService.createAgentSessionRecord({
            sessionId,
            workspaceId: input.workspaceId,
            cwd: input.cwd,
            title: derivedInitialTitle,
            agentMode: 'structured',
            agentKind: input.kind,
            status: 'dormant',
            botId: input.botId ?? null,
            createdBySessionId: null,
            createdByBotId: null,
            sideOfSessionId: input.sideOfSessionId ?? null,
            ...((effectiveModel || effectiveEffort || persistedSafetyMode || nativeLaunchMode || runtimeNativeMode) && {
              launch: {
                ...(effectiveModel ? { model: effectiveModel } : {}),
                ...(effectiveEffort ? { effort: effectiveEffort } : {}),
                ...(persistedSafetyMode ? { safetyMode: persistedSafetyMode } : {}),
                ...(nativeLaunchMode ? { nativeLaunchMode } : {}),
                ...(runtimeNativeMode ? { runtimeNativeMode } : {})
              }
            })
          })
        )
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
            sideOfSessionId: input.sideOfSessionId ?? null,
            ...(input.delegatedFrom && { delegatedFrom: input.delegatedFrom }),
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
          model: effectiveModel,
          effort: effectiveEffort,
          ...(effectiveLaunchSafety ? { safetyMode: effectiveLaunchSafety } : {}),
          ...(nativeLaunchMode ? { nativeLaunchMode } : {}),
          isBotHome: Boolean(input.botId),
          env: buildSessionEnv(
            sessionId,
            input.env,
            input.botId,
            harborHome,
            harborBinDir,
            input.createdByBotId,
            input.delegatedFrom?.botId ?? null
          ),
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
          ...((effectiveModel || effectiveEffort || persistedSafetyMode || nativeLaunchMode || runtimeNativeMode || input.delegatedFrom) && {
            launch: {
              ...(effectiveModel ? { model: effectiveModel } : {}),
              ...(effectiveEffort ? { effort: effectiveEffort } : {}),
              ...(persistedSafetyMode && { safetyMode: persistedSafetyMode }),
              ...(nativeLaunchMode && { nativeLaunchMode }),
              ...(runtimeNativeMode && { runtimeNativeMode }),
              ...(input.delegatedFrom && { delegatedFrom: input.delegatedFrom })
            }
          }),
          createdByBotId: input.createdByBotId ?? null,
          sideOfSessionId: input.sideOfSessionId ?? null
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

        const effectiveSession = session

        if (nativeLaunchMode && !history.config(sessionId)?.some(option =>
          option.id === 'mode' && option.currentValue === nativeLaunchMode)) {
          await registry.stopHandle(sessionId, handle)
          return err(createHarborError('CONFLICT', `${input.kind} 未确认启动模式 ${nativeLaunchMode}`))
        }
        if (runtimeNativeMode) {
          const option = history.config(sessionId)?.find(item => item.id === 'mode')
          if (!option?.options.some(choice => choice.value === runtimeNativeMode && !choice.disabled) || !liveSession.setConfigOption) {
            await registry.stopHandle(sessionId, handle)
            return err(createHarborError('CONFLICT', `${input.kind} 未提供运行时模式 ${runtimeNativeMode}`))
          }
          if (option.currentValue !== runtimeNativeMode) {
            const changed = await liveSession.setConfigOption('mode', runtimeNativeMode)
            if (!changed.ok || !changed.value.some(item => item.id === 'mode' && item.currentValue === runtimeNativeMode)) {
              await registry.stopHandle(sessionId, handle)
              return err(createHarborError('CONFLICT', `${input.kind} 未确认运行时模式 ${runtimeNativeMode}`))
            }
          }
        }
        let fallbackMode: string | undefined
        if (input.fallbackUnsupportedSafetyToDefault) {
          const current = history.config(sessionId)?.find(option => option.id === 'mode')?.currentValue
          if (!current) {
            await registry.stopHandle(sessionId, handle)
            return err(createHarborError('CONFLICT', `${input.kind} 未声明默认模式，无法安全回退`))
          }
          const tier = normalizePermissionTier(current, input.kind)
          fallbackMode = current
          const saved = sessionService.updateAgentState(sessionId, { launch: { ...session.launch,
            ...(tier ? { safetyMode: tier } : { runtimeNativeMode: current }) } })
          if (!saved.ok) {
            await registry.stopHandle(sessionId, handle)
            return saved
          }
        }
        const requiredMode: PermissionTier | undefined = nativeLaunchMode || runtimeNativeMode || input.fallbackUnsupportedSafetyToDefault ? undefined :
          !input.botId && !input.createdByBotId && !input.delegatedFrom
            ? effectiveLaunchSafety
            : (managedMode(effectiveSession) ?? effectiveLaunchSafety)
        if (requiredMode) {
          const checked = await applySafety(handle, requiredMode, history.config(sessionId))
          if (!checked.ok) {
            await registry.stopHandle(sessionId, handle)
            eventBridge.recordAndPublishEvent(sessionId, input.workspaceId, {
              type: 'session.status',
              status: 'error',
              reason: checked.error.message
            })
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

        if (fallbackMode) {
          const latest = sessionService.getSession(sessionId)
          const tier = normalizePermissionTier(fallbackMode, input.kind)
          const saved = sessionService.updateAgentState(sessionId, { launch: { ...latest?.launch,
            ...(tier ? { safetyMode: tier } : { runtimeNativeMode: fallbackMode }) } })
          if (!saved.ok) return saved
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
        // Consult only a locally available catalog. Never hold a stale session
        // snapshot across this read or trigger network discovery during edits.
        const before = sessionService.getSession(sessionId)
        const available = configId === 'model' && (before?.status === 'dormant' || before?.status === 'error') &&
          before.launch?.effort && before.agentKind && !before.externalSessionId
          ? await agentRegistry.getAdapter(before.agentKind)?.listModels?.(false).catch(() => undefined)
          : undefined
        const initialRecord = sessionService.getSession(sessionId)
        if (initialRecord?.sideOfSessionId && configId === 'mode') {
          const requestedTier = normalizePermissionTier(value, initialRecord.agentKind)
          if (requestedTier !== 'plan') {
            return err(
              createHarborError(
                'CONFLICT',
                'Side Q&A is locked to read-only Plan mode. Promote it to a standalone session to change permissions.'
              )
            )
          }
        }
        // A pending spawn already captured launch. Join it below instead of mutating its snapshot.
        if (!registry.activeStructured.has(sessionId) && !lifecycle.hasInFlightResume(sessionId)) {
          const current = initialRecord
          const isFreshBlank =
            current &&
            current.management === 'active' &&
            current.agentMode === 'structured' &&
            !current.externalSessionId &&
            !current.resumable &&
            (current.status === 'dormant' || current.status === 'error')
          if (
            isFreshBlank &&
            (configId === 'agent' ||
              configId === 'model' ||
              configId === 'thought_level' ||
              configId === 'mode')
          ) {
            if (configId === 'agent') {
              if (current.botId || current.createdByBotId || current.delegatedFrom) {
                return err(createHarborError('CONFLICT', '请在 Bot 设置中修改默认引擎'))
              }
              const nextAdapter = agentRegistry.getAdapter(value)
              if (!nextAdapter?.supportsStructured) {
                return err(createHarborError('INVALID_ARGUMENT', `Agent "${value}" does not support structured chat`))
              }
              const compatibility = checkAdapterSafetyCapabilities(
                nextAdapter.safetyCapabilities, normalizePermissionTier(current.launch?.safetyMode, value), value
              )
              if (!compatibility.ok) return compatibility
              const nextTitle = isGenericDefaultTitle(current.title, current.agentKind)
                ? `${value} agent`
                : current.title
              const updated = sessionService.updateAgentState(sessionId, {
                agentKind: value,
                title: nextTitle,
                attachmentCapabilities: defaultAttachmentCapabilities(value),
                launch: { ...current.launch, model: undefined, effort: undefined, nativeLaunchMode: undefined, runtimeNativeMode: undefined }
              })
              return updated.ok ? ok([]) : updated
            }
            if (configId === 'mode') {
              const tier = normalizePermissionTier(value, current.agentKind)
              if (!tier) {
                return err(createHarborError('INVALID_ARGUMENT', `Unsupported permission mode "${value}"`))
              }
              const updated = sessionService.updateAgentState(sessionId, {
                launch: { ...current.launch, safetyMode: tier, nativeLaunchMode: undefined, runtimeNativeMode: undefined }
              })
              return updated.ok ? ok([]) : updated
            }
            if (configId === 'model') {
              const model = value === 'cli-default' || !value.trim() ? undefined : value.trim()
              const previous = current.launch?.effort
              const compatible = current.agentKind === before?.agentKind && previous &&
                available?.some(entry => entry.name === model && entry.levels.includes(previous))
              const effort = model && (model === current.launch?.model || compatible) ? previous : undefined
              const updated = sessionService.updateAgentState(sessionId, {
                launch: { ...current.launch, model, effort }
              })
              return updated.ok ? ok([]) : updated
            }
            const effort = value === 'cli-default' || !value.trim() ? undefined : value.trim()
            const updated = sessionService.updateAgentState(sessionId, {
              launch: { ...current.launch, effort }
            })
            return updated.ok ? ok([]) : updated
          }
        }
        if (configId === 'agent') {
          return err(createHarborError('CONFLICT', '启动后无法切换引擎，请新建会话'))
        }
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
        const res = await liveSession.setConfigOption(configId, value)
        if (res.ok) {
          if (registry.activeStructured.get(sessionId) !== handle.value) {
            return err(createHarborError('CONFLICT', '配置期间会话已变化，请重试'))
          }
          const latest = sessionService.getSession(sessionId)
          if (latest && configId === 'mode') {
            const appliedTier = normalizePermissionTier(value, latest.agentKind)
            const actual = res.value.find(o => o.id === 'mode')?.currentValue
            if (actual !== value && (!appliedTier || normalizePermissionTier(actual, latest.agentKind) !== appliedTier)) {
              return err(createHarborError('CONFLICT', '引擎未确认请求的权限模式'))
            }
            if (appliedTier) {
              handle.value.appliedMode = appliedTier
              sessionService.updateAgentState(sessionId, {
                launch: { ...latest.launch, safetyMode: appliedTier, nativeLaunchMode: undefined, runtimeNativeMode: undefined }
              })
            } else {
              sessionService.updateAgentState(sessionId, {
                launch: { ...latest.launch, safetyMode: undefined, nativeLaunchMode: undefined, runtimeNativeMode: value }
              })
            }
          } else if (latest && configId === 'model') {
            const nextModel = value === 'cli-default' || !value.trim() ? undefined : value.trim()
            const effortOpt = res.value.find((o) => o.id === 'thought_level')
            const nextEffort =
              effortOpt !== undefined
                ? effortOpt.currentValue === 'cli-default' || !effortOpt.currentValue.trim()
                  ? undefined
                  : effortOpt.currentValue.trim()
                : nextModel !== latest.launch?.model
                  ? undefined
                  : latest.launch?.effort
            sessionService.updateAgentState(sessionId, {
              launch: { ...latest.launch, model: nextModel, effort: nextEffort }
            })
          } else if (latest && (configId === 'thought_level' || configId === 'effort')) {
            const nextEffort = value === 'cli-default' || !value.trim() ? undefined : value.trim()
            sessionService.updateAgentState(sessionId, {
              launch: { ...latest.launch, effort: nextEffort }
            })
          }
        }
        registry.refreshIdleTimer(sessionId)
        return res
      })
    },

    hibernate: lifecycle.hibernate,

    async stop(sessionId: SessionId): Promise<Result<void>> {
      const cancelledRetry = retryCoordinator?.cancelForStop(sessionId)
      const handle = registry.activeStructured.get(sessionId)
      if (!handle && !cancelledRetry) {
        return err(
          createHarborError('NOT_FOUND', `Active structured agent not found: ${sessionId}`)
        )
      }
      if (handle) {
        const result = await registry.stopHandle(sessionId, handle)
        if (!result.ok) return result
      }
      if (cancelledRetry) {
        eventBridge.recordAndPublishEvent(
          sessionId,
          cancelledRetry.workspaceId,
          {
            type: 'turn.finished',
            turnId: cancelledRetry.canonicalTurnId,
            outcome: 'interrupted'
          },
          { bypassRetry: true }
        )
      }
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
        { permanentExit: true, bypassRetry: true }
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
    getPendingApproval: (sessionId, requestId) =>
      registry.activeStructured.get(sessionId)?.approvals.get(requestId)?.envelope,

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

      const delegatedBy =
        existing.delegatedFrom?.botId ?? existing.launch?.delegatedFrom?.botId ?? null

      const attached = await adapter.attachStructured({
        processHost,
        hostedProcess: info,
        cwd: existing.cwd,
        workspaceId: existing.workspaceId,
        isBotHome: Boolean(existing.botId),
        env: buildSessionEnv(
          existing.sessionId,
          undefined,
          existing.botId,
          harborHome,
          harborBinDir,
          existing.createdByBotId,
          delegatedBy
        )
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
      retryCoordinator?.clear()
      history.dispose()
      quotaTracker.clear()
      unsubscribeRemoval()
      await registry.disposeAll(disposeOpts)
      eventBridge.clear()
    }
  }
}
