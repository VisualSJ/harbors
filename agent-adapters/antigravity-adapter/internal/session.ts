import {
  createHarborError,
  err,
  normalizePermissionTier,
  ok,
  type AgentConfigChoice,
  type AgentConfigOption,
  type AgentEvent,
  type AgentStatus,
  type HostedProcessInfo,
  type IStructuredAgentSession,
  type RequestId,
  type Result,
  type SessionId,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import {
  publicTurn,
  writeTurn,
  acpPromptCapabilities,
  buildAcpPrompt,
  asRecord,
  asString,
  createBufferedEventEmitter,
  normalizeAcpAvailableCommands,
  normalizeAcpConfigOptions,
  normalizeStatusTransition,
  matchesPendingQuestion, resolveAcpElicitationResult
} from '../../event-normalizer/index.js'
import type { AcpHandshakeResult, AcpRpcTransport } from './acp-client.js'
import {
  createAntigravityAcpState,
  encodeAntigravityJsonRpcNotification,
  encodeAntigravityJsonRpcRequest,
  encodeAntigravityJsonRpcResponse,
  finalizeLoadedTurns,
  parseAntigravityAcpMessage,
  resetActiveMessageStreams,
  type JsonRpcId,
  type PendingAntigravityQuestionRequest,
  type PendingPermissionRequest
} from './parser.js'
import type { ManagedAntigravityProcess } from './process.js'

function buildAntigravityModeOption(
  currentMode: string,
  remoteChoices: readonly AgentConfigChoice[]
): AgentConfigOption {
  const choices = remoteChoices
  const normalizedCurrent = normalizePermissionTier(currentMode, 'antigravity')
  const selected = choices.find(c => c.value === currentMode) ?? choices.find(c => normalizedCurrent && normalizePermissionTier(c.value, 'antigravity') === normalizedCurrent)

  return {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: selected?.value ?? currentMode,
    options: choices
  }
}

function augmentAntigravityConfigOptions(
  raw: readonly AgentConfigOption[],
  currentMode: string,
  remoteChoices: readonly AgentConfigChoice[]
): readonly AgentConfigOption[] {
  if (remoteChoices.length === 0) return raw.filter((opt) => opt.id !== 'mode')
  const modeOption = buildAntigravityModeOption(currentMode, remoteChoices)
  if (raw.some((opt) => opt.id === 'mode')) {
    return raw.map((opt) => (opt.id === 'mode' ? modeOption : opt))
  }
  return [...raw, modeOption]
}

function serializePendingTurns(
  pendingPromptTurns: Map<JsonRpcId, string>
): ReadonlyArray<readonly [JsonRpcId, string]> {
  return Array.from(pendingPromptTurns.entries())
}

function restorePendingPermissions(
  state: ReturnType<typeof createAntigravityAcpState>,
  raw: Readonly<Record<string, unknown>> | undefined
): void {
  if (!raw) return
  for (const [reqId, val] of Object.entries(raw)) {
    const rec = asRecord(val)
    if (!rec) continue
    const rpcId =
      typeof rec.rpcId === 'string' || typeof rec.rpcId === 'number' ? rec.rpcId : undefined
    const allowOptionId = asString(rec.allowOptionId)
    if (rpcId !== undefined && allowOptionId !== undefined) {
      state.pendingPermissions.set(reqId, { rpcId, allowOptionId } as PendingPermissionRequest)
    }
  }
}

export interface AntigravitySessionInit {
  readonly sessionId: SessionId
  readonly acpSessionId: string
  readonly sessionNewResult: Record<string, unknown> | null
  readonly model?: string
  readonly effort?: string
  readonly initialPrompt?: string
  readonly resumeMode?: 'resume' | 'load'
  readonly reattachFrom?: HostedProcessInfo
}

export interface AntigravitySessionDriverConfig {
  readonly driverId?: 'acp-modern' | 'acp-legacy'
  readonly legacyEffortFallback?: boolean
}

export async function createAntigravitySession(
  proc: ManagedAntigravityProcess,
  transport: AcpRpcTransport,
  handshake: AcpHandshakeResult,
  options: StructuredAgentSpawnOptions | AntigravitySessionInit,
  launchArgs?: readonly string[],
  driverConfig?: AntigravitySessionDriverConfig
): Promise<Result<IStructuredAgentSession>> {
  const { acpSessionId, sessionNewResult } = handshake
  const reattach = 'reattachFrom' in options ? options.reattachFrom : undefined

  const emitter = createBufferedEventEmitter<AgentEvent>()
  const state = createAntigravityAcpState(reattach?.meta.turnId ?? 'turn-1', acpSessionId)
  let rpcIdCounter = reattach?.meta.rpcIdCounter ?? 2
  const custom = asRecord(reattach?.meta.custom)
  const promptCapabilities = handshake.promptCapabilities ?? acpPromptCapabilities(custom)
  let turnCounter = typeof custom?.turnCounter === 'number' ? custom.turnCounter : 0
  let currentStatus: AgentStatus =
    typeof custom?.status === 'string' ? (custom.status as AgentStatus) : 'idle'
  let exitEmitted = false
  let sendingTurn = false
  let statusEpoch = 0
  const rawInitialConfigOptions = normalizeAcpConfigOptions(sessionNewResult)
  const remoteModeOpt = rawInitialConfigOptions.find((o) => o.id === 'mode')
  let remoteModeChoices: readonly AgentConfigChoice[] = remoteModeOpt?.options ?? []
  let remoteAdvertisedMode = remoteModeChoices.length > 0
  const replyOnly = 'replyOnly' in options && options.replyOnly === true
  // agy applies this flag to the whole process. Its ACP mode can still say "default".
  const args = launchArgs ?? reattach?.meta.args
  const launchBypass = !replyOnly && args?.[0] === 'acp' && args.includes('--dangerously-skip-permissions')
  if (launchBypass) {
    remoteModeChoices = [{ value: 'bypass', name: 'Turbo' }]
  }
  const requestedInitialMode = replyOnly
    ? (remoteModeChoices.some((choice) => normalizePermissionTier(choice.value, 'antigravity') === 'plan') ? 'plan' : undefined)
    : 'safetyMode' in options && options.safetyMode
      ? options.safetyMode
      : undefined
  let currentMode: string =
    (launchBypass ? 'bypass' : requestedInitialMode) ??
    (Array.isArray(reattach?.meta.configOptions)
      ? ((reattach!.meta.configOptions as readonly AgentConfigOption[]).find((o) => o.id === 'mode')
          ?.currentValue ?? 'default')
      : (normalizePermissionTier(remoteModeOpt?.currentValue, 'antigravity') ??
        remoteModeOpt?.currentValue ??
        'default'))
  const initialConfigOptions = augmentAntigravityConfigOptions(
    rawInitialConfigOptions,
    currentMode,
    remoteModeChoices
  )
  let latestConfigOptions: readonly AgentConfigOption[] =
    Array.isArray(reattach?.meta.configOptions)
      ? augmentAntigravityConfigOptions(
          reattach!.meta.configOptions as readonly AgentConfigOption[],
          currentMode,
          remoteModeChoices
        )
      : initialConfigOptions

  if (reattach) {
    restorePendingPermissions(state, reattach.meta.pendingApprovals)
    const rawPendingTurns = custom?.pendingPromptTurns
    if (Array.isArray(rawPendingTurns)) {
      for (const pair of rawPendingTurns) {
        if (
          Array.isArray(pair) &&
          pair.length === 2 &&
          (typeof pair[0] === 'string' || typeof pair[0] === 'number') &&
          typeof pair[1] === 'string'
        ) {
          state.pendingPromptTurns.set(pair[0], pair[1])
        }
      }
    }
    const savedQuestion = asRecord(custom?.pendingQuestion)
    if (
      savedQuestion &&
      (typeof savedQuestion.rpcId === 'string' || typeof savedQuestion.rpcId === 'number') &&
      typeof savedQuestion.turnId === 'string' &&
      Array.isArray(savedQuestion.questions)
    ) {
      state.pendingQuestion = {
        rpcId: savedQuestion.rpcId,
        turnId: savedQuestion.turnId,
        questions: savedQuestion.questions as PendingAntigravityQuestionRequest['questions']
      }
    }
    if (typeof custom?.pendingChatQuestionTurnId === 'string') {
      state.pendingChatQuestionTurnId = custom.pendingChatQuestionTurnId
    }
  }

  const driverId =
    driverConfig?.driverId ??
    (custom?.driver === 'acp-legacy' ? 'acp-legacy' : 'acp-modern')

  const syncMeta = (ackSeq?: number): void => {
    proc.updateMeta(
      {
        kind: 'pipe',
        agentKind: 'antigravity',
        externalSessionId: acpSessionId,
        turnId: state.turnId,
        rpcIdCounter,
        pendingApprovals: Object.fromEntries(state.pendingPermissions.entries()),
        configOptions: latestConfigOptions,
        custom: {
          driver: driverId,
          promptCapabilities,
          turnCounter,
          status: currentStatus,
          pendingPromptTurns: serializePendingTurns(state.pendingPromptTurns),
          ...(state.pendingQuestion ? { pendingQuestion: state.pendingQuestion } : {}),
          ...(state.pendingChatQuestionTurnId
            ? { pendingChatQuestionTurnId: state.pendingChatQuestionTurnId }
            : {})
        }
      },
      ackSeq
    )
  }

  const emitEvent = (event: AgentEvent): void => {
    if (event.type === 'config.updated') {
      const modeUpdate = event.options.find((o) => o.id === 'mode')
      if (!launchBypass && modeUpdate?.options.length) {
        remoteModeChoices = modeUpdate.options
        remoteAdvertisedMode = true
      }
      const modeVal = modeUpdate?.currentValue
      if (modeVal && !launchBypass) {
        currentMode = normalizePermissionTier(modeVal, 'antigravity') ?? modeVal
      }
      latestConfigOptions = augmentAntigravityConfigOptions(
        event.options,
        currentMode,
        remoteModeChoices
      )
      event = { type: 'config.updated', options: latestConfigOptions }
      syncMeta()
    }
    if (event.type === 'approval.requested' || event.type === 'turn.finished') {
      statusEpoch += 1
      syncMeta()
    }
    if (event.type === 'agent.exited') {
      statusEpoch += 1
    }
    if (event.type === 'session.status') {
      statusEpoch += 1
      const normalized = normalizeStatusTransition(currentStatus, event.status, event.reason)
      if (normalized === null) {
        return
      }
      currentStatus = event.status
      syncMeta()
      emitter.emit(normalized)
      return
    }
    emitter.emit(event)
  }

  const handleExit = (code: number | null): void => {
    if (exitEmitted || proc.isDetached()) return
    exitEmitted = true
    transport.failPendingRuntimeRpc('Antigravity session exited while waiting for config update')
    emitEvent({
      type: 'agent.exited',
      agentKind: 'antigravity',
      exitCode: code,
      confirmed: true
    })
    emitEvent({
      type: 'session.status',
      status: 'exited'
    })
  }

  proc.onError((runtimeErr) => {
    if (proc.isDetached()) return
    emitEvent({
      type: 'session.status',
      status: 'error',
      reason: runtimeErr.message
    })
    handleExit(null)
  })

  if (!reattach) {
    emitEvent({
      type: 'agent.detected',
      attachmentCapabilities: { images: promptCapabilities.image, files: true },
      agentKind: 'antigravity',
      mode: 'structured',
      confidence: 1,
      detectedBy: 'adapter'
    })

    emitEvent({
      type: 'agent.session_bound',
      externalSessionId: acpSessionId,
      resumable: true
    })

    if (initialConfigOptions.length > 0) {
      emitEvent({
        type: 'config.updated',
        options: initialConfigOptions
      })
    }
    const initialCommands = normalizeAcpAvailableCommands(sessionNewResult)
    if (initialCommands.length > 0) {
      emitEvent({
        type: 'commands.updated',
        commands: initialCommands
      })
    }
    syncMeta()
  }

  transport.activateRuntime({
    onMessage: (parsed) => {
      const rec = asRecord(parsed)
      const method = rec ? asString(rec.method) : undefined
      const rpcId =
        rec && (typeof rec.id === 'string' || typeof rec.id === 'number') ? rec.id : undefined
      if (
        replyOnly &&
        rec &&
        (method === 'session/request_permission' ||
          method === 'elicitation/create' ||
          method === 'session/questions' ||
          method === 'session/request_input' ||
          method === 'session/ask_question') &&
        rpcId !== undefined
      ) {
        void proc.write(
          encodeAntigravityJsonRpcResponse(
            rpcId,
            method === 'session/request_permission'
              ? { outcome: { outcome: 'cancelled' } }
              : { action: 'cancel' }
          )
        )
        emitEvent({
          type: 'turn.finished',
          turnId: state.turnId,
          outcome: 'failed',
          errorMessage: 'Permission or user-input request is forbidden in replyOnly mode'
        })
        void proc.terminate(true)
        return
      }
      const events = parseAntigravityAcpMessage(parsed, state)
      if (replyOnly) {
        const forbidden = events.find(
          (ev) => ev.type === 'approval.requested' || ev.type === 'tool.started'
        )
        if (forbidden) {
          emitEvent({
            type: 'turn.finished',
            turnId: state.turnId,
            outcome: 'failed',
            errorMessage: 'Tool or permission request is forbidden in replyOnly mode'
          })
          void proc.terminate(true)
          return
        }
      }
      for (const ev of events) {
        emitEvent(ev)
      }
    },
    onNonJson: (nonJsonLine) => {
      emitEvent({
        type: 'message.delta',
        turnId: state.turnId,
        messageId: `agy-raw-${Date.now()}`,
        role: 'system',
        delta: nonJsonLine
      })
    },
    onStderr: (text) => {
      emitEvent({
        type: 'message.delta',
        turnId: state.turnId,
        messageId: `agy-stderr-${Date.now()}`,
        role: 'system',
        delta: text
      })
    },
    onExit: handleExit,
    onChunkProcessed: (seq) => {
      syncMeta(seq)
    }
  })

  if (!reattach && options.resumeMode === 'load') {
    for (const ev of finalizeLoadedTurns(state)) {
      emitEvent(ev)
    }
  }

  if (!reattach && proc.isExited()) {
    handleExit(proc.getExitCode())
  }

  const session: IStructuredAgentSession = {
    sessionId: options.sessionId,
    agentKind: 'antigravity',

    async sendTurn(content, turnOptions) {
      if (proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Antigravity session has already exited'))
      }

      const reply = turnOptions?.questionReply
      const pending = state.pendingQuestion
      if (reply && !matchesPendingQuestion(reply, pending?.rpcId, pending?.questions)) {
        return err(createHarborError('CONFLICT', 'Question is no longer active'))
      }
      const attachments = turnOptions?.attachments ?? []
      if (turnOptions?.interrupt && !attachments.length && content.trim() === '') {
        if (state.pendingQuestion) {
          const cancelled = state.pendingQuestion
          state.pendingQuestion = null
          syncMeta()
          await proc.write(
            encodeAntigravityJsonRpcResponse(cancelled.rpcId, { action: 'cancel' })
          )
        }
        return proc.write(
          encodeAntigravityJsonRpcNotification('session/cancel', {
            sessionId: acpSessionId
          })
        )
      }

      if (sendingTurn) {
        return err(createHarborError('CONFLICT', 'Antigravity session is already sending a turn'))
      }
      sendingTurn = true
      try {
        if (state.pendingQuestion && !turnOptions?.interrupt) {
          const pendingQ = state.pendingQuestion
          state.pendingQuestion = null
          const answerResult = resolveAcpElicitationResult(pendingQ.questions, content, reply?.answers)
          turnCounter += 1
          const nextTurnId = `turn-${turnCounter}`
          state.turnId = nextTurnId
          resetActiveMessageStreams(state)
          for (const [promptReqId, mappedTurnId] of state.pendingPromptTurns.entries()) {
            if (mappedTurnId === pendingQ.turnId) {
              state.pendingPromptTurns.set(promptReqId, nextTurnId)
            }
          }
          syncMeta()

          emitEvent({
            type: 'turn.started',
            turnId: nextTurnId,
            ...publicTurn(content, attachments, turnOptions?.clientMessageId)
          })
          emitEvent({
            type: 'turn.finished',
            turnId: pendingQ.turnId,
            outcome: 'completed'
          })
          emitEvent({ type: 'session.status', status: 'running' })

          return await writeTurn(
            () => proc.write(encodeAntigravityJsonRpcResponse(pendingQ.rpcId, answerResult)),
            emitEvent,
            nextTurnId
          )
        }

        const prompt = await buildAcpPrompt(content, attachments, promptCapabilities)
        if (!prompt.ok) return prompt

        if (turnOptions?.interrupt) {
          const cancelRes = await proc.write(
            encodeAntigravityJsonRpcNotification('session/cancel', {
              sessionId: acpSessionId
            })
          )
          if (!cancelRes.ok) {
            return cancelRes
          }
        }

        const priorChatQuestionTurnId = state.pendingChatQuestionTurnId
        state.pendingChatQuestionTurnId = null

        turnCounter += 1
        const turnId = `turn-${turnCounter}`
        state.turnId = turnId
        resetActiveMessageStreams(state)
        rpcIdCounter += 1
        const reqId = rpcIdCounter
        state.pendingPromptTurns.set(reqId, turnId)
        syncMeta()

        emitEvent({
          type: 'turn.started',
          turnId,
          ...publicTurn(content, attachments, turnOptions?.clientMessageId)
        })
        if (priorChatQuestionTurnId) {
          emitEvent({
            type: 'turn.finished',
            turnId: priorChatQuestionTurnId,
            outcome: 'completed'
          })
        }
        emitEvent({ type: 'session.status', status: 'running' })

        const frame = encodeAntigravityJsonRpcRequest(reqId, 'session/prompt', {
          sessionId: acpSessionId,
          prompt: prompt.value
        })
        const writeRes = await writeTurn(() => proc.write(frame), emitEvent, turnId)
        if (!writeRes.ok) {
          state.pendingPromptTurns.delete(reqId)
          syncMeta()
        }
        return writeRes
      } finally {
        sendingTurn = false
      }
    },

    async resolveApproval(
      requestId: RequestId,
      decision: 'allow' | 'deny',
      reason?: string
    ): Promise<Result<void>> {
      if (proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Antigravity session has already exited'))
      }
      const pending = state.pendingPermissions.get(requestId)
      if (pending === undefined) {
        return err(
          createHarborError(
            'NOT_FOUND',
            `No pending Antigravity permission request for ${requestId}`
          )
        )
      }
      if (decision === 'allow' && !pending.allowOptionId)
        return err(createHarborError('CONFLICT', '该工具未提供单次授权，请拒绝后调整方案'))
      state.pendingPermissions.delete(requestId)
      syncMeta()

      const resultPayload =
        decision === 'allow'
          ? { outcome: { outcome: 'selected', optionId: pending.allowOptionId } }
          : { outcome: { outcome: 'cancelled' }, ...(reason !== undefined ? { reason } : {}) }

      const epochBeforeWrite = statusEpoch
      const writeRes = await proc.write(
        encodeAntigravityJsonRpcResponse(pending.rpcId, resultPayload)
      )
      if (!writeRes.ok) {
        return writeRes
      }
      emitEvent({
        type: 'approval.resolved',
        requestId,
        decision,
        resolvedBy: 'user'
      })
      if (statusEpoch === epochBeforeWrite) {
        emitEvent({
          type: 'session.status',
          status: decision === 'allow' ? 'running' : 'idle',
          ...(reason !== undefined ? { reason } : {})
        })
      }
      return ok(undefined)
    },

    async setConfigOption(
      configId: string,
      value: string
    ): Promise<Result<readonly AgentConfigOption[]>> {
      if (proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Antigravity session has already exited'))
      }

      if (configId === 'mode') {
        if (launchBypass) {
          return normalizePermissionTier(value, 'antigravity') === 'bypass'
            ? ok(latestConfigOptions)
            : err(createHarborError('INVALID_ARGUMENT', 'Antigravity Turbo is a launch option. Start a new session to change modes.'))
        }
        if (!remoteAdvertisedMode) {
          return err(createHarborError('INVALID_ARGUMENT', 'Antigravity did not advertise configurable modes'))
        }
        const targetTier = normalizePermissionTier(value, 'antigravity')
        const allowedCustom = remoteModeChoices.some((c) => c.value === value)
        if (!targetTier && !allowedCustom) {
          return err(createHarborError('INVALID_ARGUMENT', `Unsupported Antigravity mode "${value}"`))
        }
        const canonicalValue = targetTier ?? value

        if (remoteAdvertisedMode) {
          const exactRemote = remoteModeChoices.find((c) => c.value === value)
          const mappedRemote =
            exactRemote ??
            (targetTier
              ? remoteModeChoices.find(
                  (c) => normalizePermissionTier(c.value, 'antigravity') === targetTier
                )
              : undefined)
          if (!mappedRemote || mappedRemote.disabled) return err(createHarborError('INVALID_ARGUMENT', `Unsupported Antigravity mode "${value}"`))
          const wireValue = mappedRemote.value
          rpcIdCounter += 1
          const reqId = rpcIdCounter
          syncMeta()
          const rpcRes = await transport.sendRuntimeRpc(
            reqId,
            'session/set_config_option',
            { sessionId: acpSessionId, configId: 'mode', value: wireValue },
            8000,
            'Timed out updating Antigravity config option "mode"'
          )
          if (!rpcRes.ok) {
            return rpcRes
          }
          const rpcErr = asRecord(rpcRes.value.error)
          if (rpcErr !== null && mappedRemote !== undefined) {
            const msg = asString(rpcErr.message) ?? 'Failed to update "mode"'
            return err(createHarborError('INVALID_ARGUMENT', msg))
          }
          const rawUpdated = normalizeAcpConfigOptions(rpcRes.value.result)
          const updatedMode = rawUpdated.find(o => o.id === 'mode')
          const reported = updatedMode?.currentValue
          if (reported && (normalizePermissionTier(reported, 'antigravity') ?? reported) !== canonicalValue) {
            return err(createHarborError('CONFLICT', 'Antigravity did not confirm the requested mode'))
          }
          currentMode = canonicalValue
          if (updatedMode?.options.length) {
            remoteModeChoices = updatedMode.options
            remoteAdvertisedMode = true
          }
          const base = rawUpdated.length > 0 ? rawUpdated : latestConfigOptions
          const augmented = augmentAntigravityConfigOptions(base, currentMode, remoteModeChoices)
          emitEvent({ type: 'config.updated', options: augmented })
          return ok(augmented)
        }

      }

      rpcIdCounter += 1
      const reqId = rpcIdCounter
      syncMeta()
      const rpcRes = await transport.sendRuntimeRpc(
        reqId,
        'session/set_config_option',
        { sessionId: acpSessionId, configId, value },
        8000,
        `Timed out updating Antigravity config option "${configId}"`
      )

      if (!rpcRes.ok) {
        return rpcRes
      }

      const rpcErr = asRecord(rpcRes.value.error)
      if (rpcErr !== null) {
        const msg = asString(rpcErr.message) ?? `Failed to update "${configId}"`
        return err(createHarborError('INVALID_ARGUMENT', msg))
      }

      const updated = normalizeAcpConfigOptions(rpcRes.value.result)
      if ((configId === 'model' || configId === 'thought_level') &&
          !updated.some(o => o.id === configId && o.currentValue === value)) {
        return err(createHarborError('CONFLICT', `Antigravity did not confirm ${configId}`))
      }
      if (updated.length > 0) {
        const augmented = augmentAntigravityConfigOptions(updated, currentMode, remoteModeChoices)
        emitEvent({ type: 'config.updated', options: augmented })
        return ok(augmented)
      }

      const patched = latestConfigOptions.map((opt) =>
        opt.id === configId ? { ...opt, currentValue: value } : opt
      )
      if (patched.length > 0) {
        emitEvent({ type: 'config.updated', options: patched })
      }
      return ok(patched)
    },

    async stop(): Promise<Result<void>> {
      await proc.terminate()
      return ok(undefined)
    },

    async detach(): Promise<void> {
      syncMeta()
      transport.failPendingRuntimeRpc('Detached for daemon handover')
      await proc.detach()
    },

    onEvent(listener: (event: AgentEvent) => void): () => void {
      return emitter.subscribe(listener)
    }
  }

  if (!reattach && requestedInitialMode !== undefined && !launchBypass) {
    const supported = remoteModeChoices.some((choice) =>
      choice.value === requestedInitialMode ||
      normalizePermissionTier(choice.value, 'antigravity') === requestedInitialMode
    )
    if (!supported) {
      await session.stop()
      return err(createHarborError('INVALID_ARGUMENT', `Unsupported Antigravity mode "${requestedInitialMode}"`))
    }
    if (normalizePermissionTier(remoteModeOpt?.currentValue, 'antigravity') !== requestedInitialMode) {
      const result = await session.setConfigOption!('mode', requestedInitialMode)
      if (!result.ok) {
        await session.stop()
        return result
      }
    }
  }

  if (!reattach) {
    // Model selection can replace the available thinking levels.
    for (const [id, value] of [['model', options.model], ['thought_level', options.effort]] as const) {
      let desired = value?.trim()
      if (!desired || desired === 'cli-default') continue
      const option = latestConfigOptions.find((o) => o.id === id)
      if (
        id === 'thought_level' &&
        driverConfig?.legacyEffortFallback &&
        option &&
        !option.options.some((c) => c.value === desired && !c.disabled)
      ) {
        const legacyFallback =
          desired === 'xhigh' || desired === 'max'
            ? ['high', 'medium']
            : desired === 'none'
              ? ['minimal', 'low']
              : []
        const downgraded = legacyFallback.find((cand) =>
          option.options.some((c) => c.value === cand && !c.disabled)
        )
        if (downgraded) {
          desired = downgraded
        } else {
          // Legacy `agy <1.6.0` did not advertise this newer effort tier; skip instead of failing session startup.
          continue
        }
      }
      if (option?.currentValue === desired) continue
      if (!session.setConfigOption || !option?.options.some((c) => c.value === desired && !c.disabled)) {
        await session.stop()
        return err(createHarborError('INVALID_ARGUMENT', `Unsupported Antigravity ${id} "${desired}"`))
      }
      const changed = await session.setConfigOption(id, desired)
      if (!changed.ok || !changed.value.some((o) => o.id === id && o.currentValue === desired)) {
        await session.stop()
        return changed.ok
          ? err(createHarborError('CONFLICT', `Antigravity did not confirm ${id}`))
          : changed
      }
    }
  }

  if (!reattach && options.initialPrompt !== undefined && options.initialPrompt.length > 0) {
    const turnRes = await session.sendTurn(options.initialPrompt)
    if (!turnRes.ok) {
      await session.stop()
      return turnRes
    }
  }

  return ok(session)
}
