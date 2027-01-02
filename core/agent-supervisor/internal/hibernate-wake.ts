import {
  temporaryScope,
  createHarborError,
  err,
  normalizePermissionTier,
  ok,
  type AgentConfigOption,
  type IAgentRegistry,
  type IProcessHostClient,
  type Result,
  type SessionId,
  type SessionRecord
} from '@harbor/contracts'
import { accessibleDirectory } from '../../workspace/index.js'
import type { ISessionService } from '../../session/index.js'
import type { AgentEventBridge } from './event-bridge.js'
import type { RuntimeRegistry } from './runtime-registry.js'
import { applySafety, type safetyMode } from './safety.js'
import { buildSessionEnv, type ActiveStructuredHandle } from './types.js'

export interface HibernateWakeDeps {
  readonly handoff: (session: SessionRecord) => string
  readonly managedMode: (session: SessionRecord) => ReturnType<typeof safetyMode>
  readonly attachmentDir?: (sessionId: SessionId) => string
  readonly sessionService: ISessionService
  readonly agentRegistry: IAgentRegistry
  readonly processHost?: IProcessHostClient
  readonly registry: RuntimeRegistry
  readonly eventBridge: AgentEventBridge
  readonly getSavedConfig: (sessionId: SessionId) => readonly AgentConfigOption[]
  readonly harborHome: string | undefined
  readonly harborBinDir: string | undefined
  readonly beforeSessionSpawn?: (session: SessionRecord) => Promise<void>
  readonly resolveTaskId?: (session: {
    readonly sessionId: SessionId
    readonly createdBySessionId?: SessionId | null
  }) => string | undefined
  readonly acquireAdapterRef?: (adapter: import('@harbor/contracts').IAgentAdapter) => () => void
  readonly isDisposed: () => boolean
}

export interface EnsureLiveHandleOptions {
  readonly forRetry?: boolean
}

export interface HibernateWakeController {
  hasInFlightResume(sessionId: SessionId): boolean
  hibernate(sessionId: SessionId): Promise<Result<SessionRecord>>
  ensureLiveHandle(
    sessionId: SessionId,
    options?: EnsureLiveHandleOptions
  ): Promise<Result<ActiveStructuredHandle>>
}

export function createHibernateWakeController(deps: HibernateWakeDeps): HibernateWakeController {
  const {
    sessionService,
    agentRegistry,
    processHost,
    registry,
    eventBridge,
    getSavedConfig,
    harborHome,
    harborBinDir,
    beforeSessionSpawn,
    isDisposed
  } = deps
  const inFlightResumes = new Map<SessionId, Promise<Result<ActiveStructuredHandle>>>()

  async function hibernate(sessionId: SessionId): Promise<Result<SessionRecord>> {
    const session = sessionService.getSession(sessionId)
    if (!session) {
      return err(createHarborError('NOT_FOUND', `Session not found: ${sessionId}`))
    }
    if (
      session.management === 'archived' ||
      !registry.canResume(session) ||
      inFlightResumes.has(sessionId)
    ) {
      return err(createHarborError('CONFLICT', `Session ${sessionId} cannot be hibernated`))
    }
    const handle = registry.activeStructured.get(sessionId)
    if (!handle && session.status === 'dormant') return ok(session)
    if (!handle || handle.approvals.size > 0 || (session.status !== 'idle' && session.status !== 'error')) {
      return err(createHarborError('CONFLICT', 'Only idle live agents can hibernate'))
    }

    const stopped = await registry.stopHandle(sessionId, handle)
    if (!stopped.ok) return stopped
    const recorded = eventBridge.recordAndPublishEvent(sessionId, session.workspaceId, {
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
    sessionId: SessionId,
    wakeOptions?: EnsureLiveHandleOptions
  ): Promise<Result<ActiveStructuredHandle>> {
    if (isDisposed() || !sessionService.canStartRuntime('agent', 'structured')) {
      return err(createHarborError('UNAVAILABLE', 'Structured runtime unavailable'))
    }
    const inflight = inFlightResumes.get(sessionId)
    if (inflight) return inflight

    const existingHandle = registry.activeStructured.get(sessionId)
    let drainingHandoverHandle: ActiveStructuredHandle | undefined
    if (existingHandle) {
      if (existingHandle.stopping) {
        return err(createHarborError('CONFLICT', 'Agent is stopping'))
      }
      const cur = sessionService.getSession(sessionId)
      if (
        existingHandle.draining &&
        !existingHandle.sending &&
        !existingHandle.turn &&
        existingHandle.approvals.size === 0 &&
        cur &&
        cur.management === 'active' &&
        (cur.status === 'idle' || cur.status === 'error') &&
        registry.canResume(cur)
      ) {
        drainingHandoverHandle = existingHandle
      } else {
        return ok(existingHandle)
      }
    }

    const forRetry = wakeOptions?.forRetry === true
    if (!drainingHandoverHandle) {
      const preSession = sessionService.getSession(sessionId)
      const preFresh =
        !preSession?.externalSessionId &&
        !preSession?.resumable &&
        (forRetry || Boolean(preSession?.capabilities?.includes('send')))
      const preWakeable =
        preSession?.status === 'dormant' ||
        preSession?.status === 'error' ||
        (forRetry && preSession?.status === 'running')
      if (
        !preSession ||
        preSession.agentMode !== 'structured' ||
        !preSession.agentKind ||
        (!preFresh && (!preSession.resumable || !preSession.externalSessionId)) ||
        preSession.management === 'archived' ||
        !preWakeable
      ) {
        return err(
          createHarborError('NOT_FOUND', `Active structured agent not found: ${sessionId}`)
        )
      }
      const preAdapter = agentRegistry.getAdapter(preSession.agentKind)
      if (
        !preAdapter?.supportsStructured ||
        (!preFresh && !registry.supportsResume(preSession.agentKind))
      ) {
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Agent adapter "${preSession.agentKind}" is unavailable. Install or enable the adapter and retry.`
          )
        )
      }
    }

    const resumePromise = (async (): Promise<Result<ActiveStructuredHandle>> => {
      if (drainingHandoverHandle) {
        const beforeStatus = sessionService.getSession(sessionId)?.status
        const stopped = await registry.stopHandle(sessionId, drainingHandoverHandle)
        if (!stopped.ok) return stopped
        const afterStop = sessionService.getSession(sessionId)
        if (afterStop && beforeStatus === 'idle' && afterStop.status === 'idle') {
          const recorded = eventBridge.recordAndPublishEvent(sessionId, afterStop.workspaceId, {
            type: 'session.status',
            status: 'dormant',
            reason: 'Adapter updated; switching to new adapter generation'
          })
          if (!recorded.ok) return recorded
        }
      }

      const session = sessionService.getSession(sessionId)
      const fresh =
        !session?.externalSessionId &&
        !session?.resumable &&
        (forRetry || Boolean(session?.capabilities?.includes('send')))
      const wakeableStatus =
        session?.status === 'dormant' ||
        session?.status === 'error' ||
        (forRetry && session?.status === 'running')
      if (
        !session ||
        session.agentMode !== 'structured' ||
        !session.agentKind ||
        (!fresh && (!session.resumable || !session.externalSessionId)) ||
        session.management === 'archived' ||
        !wakeableStatus
      ) {
        return err(
          createHarborError('NOT_FOUND', `Active structured agent not found: ${sessionId}`)
        )
      }

      const adapter = agentRegistry.getAdapter(session.agentKind)
      if (
        !adapter?.supportsStructured ||
        (!fresh && !registry.supportsResume(session.agentKind))
      ) {
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Agent adapter "${session.agentKind}" is unavailable. Install or enable the adapter and retry.`
          )
        )
      }

      const externalId = session.externalSessionId
      const spawnGeneration = agentRegistry.getGeneration?.(session.agentKind) ?? 1
      // Snapshot previously selected config values before spawning the fresh process
      const launchConfig = fresh || Boolean(session.launch?.switchedAtSeq && adapter.resumeWithLaunchConfig)
      const priorConfigOptions = fresh ? [] : getSavedConfig(sessionId)
      const savedConfigSelections = new Map<string, string>()
      for (const opt of priorConfigOptions) {
        savedConfigSelections.set(opt.id, opt.currentValue)
      }
      if (!launchConfig && session.launch?.model) {
        savedConfigSelections.set('model', session.launch.model)
      }
      if (!launchConfig && session.launch?.speed) savedConfigSelections.set('speed', session.launch.speed)
      if (!launchConfig && session.launch?.effort) {
        savedConfigSelections.set('thought_level', session.launch.effort)
      }

      if (beforeSessionSpawn) {
        await beforeSessionSpawn(session).catch(() => {})
      }

      const nativeLaunchMode = session.launch?.nativeLaunchMode
      const runtimeNativeMode = session.launch?.runtimeNativeMode
      if (nativeLaunchMode && !adapter.nativeLaunchModes?.some(choice => choice.value === nativeLaunchMode && !choice.disabled)) {
        return err(createHarborError('CONFLICT', `${session.agentKind} 未声明支持启动模式 ${nativeLaunchMode}，请检查 Bot 或 Agent 默认设置`))
      }
      const mode = nativeLaunchMode || runtimeNativeMode ? undefined : deps.managedMode(session)
      const launchSafety =
        nativeLaunchMode || runtimeNativeMode ? undefined : mode ??
        normalizePermissionTier(
          session.launch?.safetyMode ?? savedConfigSelections.get('mode'),
          session.agentKind
        )

      if (session.workspaceId === temporaryScope(sessionId) &&
          await accessibleDirectory(session.cwd) !== session.cwd) {
        return err(createHarborError('UNAUTHORIZED', 'Session directory unavailable or changed'))
      }
      const releaseAdapterRef = deps.acquireAdapterRef?.(adapter)
      let handle: ActiveStructuredHandle
      try {
        const systemContext = adapter.supportsSystemContext && deps.handoff(session)
        const spawned = await adapter.spawnStructured({
          ...(systemContext ? { systemContext } : {}),
          attachmentDir: deps.attachmentDir?.(sessionId),
          sessionId,
          workspaceId: session.workspaceId,
          cwd: session.cwd,
          ...(externalId && {resumeExternalSessionId: externalId, resumeMode: 'resume' as const}),
          ...(launchConfig && session.launch
            ? {
                ...(session.launch.model ? { model: session.launch.model } : {}),
                ...(session.launch.speed ? { speed: session.launch.speed } : {}),
                ...(session.launch.effort ? { effort: session.launch.effort } : {})
              }
            : {}),
          ...(session.agentKind === 'codex' && !session.sideOfSessionId && session.launch?.codexNetwork
            ? { codexNetwork: session.launch.codexNetwork } : {}),
          ...(launchSafety ? { safetyMode: launchSafety } : {}),
          ...(nativeLaunchMode ? { nativeLaunchMode } : {}),
          isBotHome: Boolean(session.botId),
          processHost,
          env: buildSessionEnv(
            sessionId,
            undefined,
            session.botId,
            harborHome,
            harborBinDir,
            session.createdByBotId,
            session.delegatedFrom?.botId ?? null,
            deps.resolveTaskId?.(session)
          )
        })

        if (!spawned.ok) {
          if (!fresh && !session.launch?.switchedAtSeq && spawned.error.code === 'NOT_FOUND') {
            eventBridge.recordAndPublishEvent(
              sessionId,
              session.workspaceId,
              {
                type: 'session.status',
                status: 'exited',
                reason: spawned.error.message
              },
              { permanentExit: true }
            )
          }
          return spawned
        }

        const liveSession = spawned.value
        if (isDisposed() || !sessionService.acceptsRuntimeInput(sessionId)) {
          await liveSession.stop()
          return err(createHarborError('CONFLICT', 'Resume is no longer current'))
        }
        handle = eventBridge.bindLiveSession(
          sessionId,
          liveSession,
          session.workspaceId,
          true,
          [],
          { adapter, generation: spawnGeneration }
        )
        handle.systemContextApplied = Boolean(systemContext)
      } finally {
        releaseAdapterRef?.()
      }
      const { liveSession } = handle

      if (mode || nativeLaunchMode) savedConfigSelections.delete('mode')
      else if (!fresh && session.launch?.safetyMode) savedConfigSelections.set('mode', session.launch.safetyMode)
      if (nativeLaunchMode && !getSavedConfig(sessionId).some(option =>
        option.id === 'mode' && option.currentValue === nativeLaunchMode)) {
        await registry.stopHandle(sessionId, handle)
        return err(createHarborError('CONFLICT', `${session.agentKind} 未确认启动模式 ${nativeLaunchMode}`))
      }
      if (runtimeNativeMode) {
        savedConfigSelections.delete('mode')
        const option = getSavedConfig(sessionId).find(item => item.id === 'mode')
        if (!option?.options.some(choice => choice.value === runtimeNativeMode && !choice.disabled) || !liveSession.setConfigOption) {
          await registry.stopHandle(sessionId, handle)
          return err(createHarborError('CONFLICT', `引擎未提供运行时模式 ${runtimeNativeMode}，请重新选择`))
        }
        if (option.currentValue !== runtimeNativeMode) {
          const updated = await liveSession.setConfigOption('mode', runtimeNativeMode)
          if (!updated.ok || !updated.value.some(item => item.id === 'mode' && item.currentValue === runtimeNativeMode)) {
            await registry.stopHandle(sessionId, handle)
            return err(createHarborError('CONFLICT', `引擎未确认运行时模式 ${runtimeNativeMode}`))
          }
        }
      }

      const fallbackIdleStatus = session.status === 'error' ? 'error' : 'dormant'
      const failReplay = async (message: string): Promise<Result<ActiveStructuredHandle>> => {
        const stopped = await registry.stopHandle(sessionId, handle)
        if (!stopped.ok) return stopped
        eventBridge.recordAndPublishEvent(sessionId, session.workspaceId, {
          type: 'session.status', status: fallbackIdleStatus, reason: message
        })
        return err(createHarborError('CONFLICT', message))
      }

      // Replay saved runtime config selections (model first so dependent options update cleanly)
      if (savedConfigSelections.size > 0) {
        const orderedEntries = [...savedConfigSelections.entries()].sort(([a], [b]) =>
          a === 'model' ? -1 : b === 'model' ? 1 : 0
        )
        for (const [cfgId, desiredVal] of orderedEntries) {
          const currentOpts = getSavedConfig(sessionId)
          const currentOpt = currentOpts.find((o) => o.id === cfgId)
          const valueStillSupported =
            currentOpt === undefined ||
            currentOpt.options.some((choice) => choice.value === desiredVal && !choice.disabled)
          const required = (cfgId === 'model' && session.launch?.model) ||
            (cfgId === 'speed' && session.launch?.speed) ||
            (cfgId === 'thought_level' && session.launch?.effort)
          if (currentOpt?.currentValue === desiredVal) continue
          if (cfgId === 'mode') {
            const targetMode = normalizePermissionTier(desiredVal, session.agentKind)
            if (targetMode) {
              const modeCheck = await applySafety(handle, targetMode, currentOpts)
              if (!modeCheck.ok) {
                const stopped = await registry.stopHandle(sessionId, handle)
                if (!stopped.ok) return stopped
                eventBridge.recordAndPublishEvent(sessionId, session.workspaceId, {
                  type: 'session.status',
                  status: fallbackIdleStatus,
                  reason: modeCheck.error.message
                })
                return modeCheck
              }
              continue
            }
          }
          if (!liveSession.setConfigOption || !valueStillSupported) {
            if (required) return failReplay(`无法恢复 ${cfgId}=${desiredVal}`)
            continue
          }
          const result = await liveSession.setConfigOption(cfgId, desiredVal).catch(() => undefined)
          if (required && (!result?.ok || !result.value.some(o => o.id === cfgId && o.currentValue === desiredVal))) {
            return failReplay(result && !result.ok ? result.error.message : `引擎未确认 ${cfgId}=${desiredVal}`)
          }
        }
      }

      const checked = await applySafety(handle, mode, getSavedConfig(sessionId))
      if (!checked.ok) {
        const stopped = await registry.stopHandle(sessionId, handle)
        if (!stopped.ok) return stopped
        eventBridge.recordAndPublishEvent(sessionId, session.workspaceId, {
          type: 'session.status', status: fallbackIdleStatus, reason: checked.error.message
        })
        return checked
      }
      if (isDisposed() || registry.activeStructured.get(sessionId) !== handle) {
        return err(createHarborError('CONFLICT', 'Agent exited during resume'))
      }
      const current = sessionService.getSession(sessionId)
      if (!forRetry && (current?.status === 'dormant' || current?.status === 'error')) {
        eventBridge.recordAndPublishEvent(sessionId, session.workspaceId, {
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
      if (
        !isDisposed() &&
        !registry.activeStructured.has(sessionId) &&
        sessionService.acceptsRuntimeInput(sessionId)
      ) {
        // Publish the post-resume capabilities after an early exit or failed spawn.
        sessionService.updateAgentState(sessionId, {})
      }
    }
  }

  return {
    hasInFlightResume: (sessionId) => inFlightResumes.has(sessionId),
    hibernate,
    ensureLiveHandle
  }
}
