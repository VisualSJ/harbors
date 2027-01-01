import {
  ADAPTER_API_VERSION,
  createHarborError,
  err,
  normalizePermissionTier,
  ok,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type AgentConfigOption,
  type AgentEvent,
  type AgentKind,
  type AgentStatus,
  type HostedProcessInfo,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type RequestId,
  type Result,
  type SessionId,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import {
  publicTurn,
  writeTurn,
  acpPromptCapabilities,
  buildAcpPrompt,
  asRecord,
  asString,
  createBoundedOutputCollector,
  createBufferedEventEmitter,
  createLineParser,
  formatExitSuffix,
  normalizeAcpAvailableCommands,
  normalizeAcpConfigOptions,
  normalizeStatusTransition,
  matchesPendingQuestion, resolveAcpElicitationResult,
  spawnPipeProcess,
  wrapHostedPipeProcess,
  type ManagedPipeProcess
} from '../../event-normalizer/index.js'
import rawAcpManifest from '../adapter.json' with { type: 'json' }
import {
  createAcpProtocolState,
  encodeJsonRpcNotification,
  encodeJsonRpcRequest,
  encodeJsonRpcResponse,
  parseAcpJsonRpcMessage,
  type JsonRpcId,
  type PendingAcpQuestionRequest
} from './protocol.js'

const MAX_STARTUP_STDERR_BYTES = 4096
const INITIALIZE_TIMEOUT_MS = 8000
const SESSION_START_TIMEOUT_MS = 60_000

const ACP_MANIFEST: AgentAdapterManifest = {
  kind: 'acp',
  displayName: rawAcpManifest.displayName,
  version: rawAcpManifest.version,
  adapterApiVersion: rawAcpManifest.adapterApiVersion ?? ADAPTER_API_VERSION,
  ...(rawAcpManifest.minHarborVersion ? { minHarborVersion: rawAcpManifest.minHarborVersion } : {}),
  driver: 'custom',
  descriptionZh: rawAcpManifest.descriptionZh,
  description: rawAcpManifest.description,
  defaultCommand: rawAcpManifest.defaultCommand,
  supportsStructured: rawAcpManifest.supportsStructured,
  supportsPty: rawAcpManifest.supportsPty,
  supportsConfig: rawAcpManifest.supportsConfig,
  supportsInterrupt: rawAcpManifest.supportsInterrupt,
  supportsResume: rawAcpManifest.supportsResume,
  attachmentCapabilities: rawAcpManifest.attachmentCapabilities,
  icon: rawAcpManifest.icon,
  installHint: rawAcpManifest.installHint,
  source: 'builtin'
}

function buildAcpSession(
  proc: ManagedPipeProcess,
  sessionId: SessionId,
  options?: {
    readonly agentKind?: import('@harbor/contracts').AgentKind
    readonly supportsResume?: boolean
    readonly reattachFrom?: HostedProcessInfo
    readonly skipStartupHandshake?: boolean
    readonly replyOnly?: boolean
  }
): {
  readonly session: IStructuredAgentSession
  readonly runStartupAndBind: (spawnOptions: StructuredAgentSpawnOptions) => Promise<Result<IStructuredAgentSession>>
} {
  const agentKind = options?.agentKind ?? 'acp'
  const reattach = options?.reattachFrom
  const replyOnly = options?.replyOnly === true
  const custom = asRecord(reattach?.meta.custom)
  let startupPhase = options?.skipStartupHandshake !== true
  const startupStderr = createBoundedOutputCollector(MAX_STARTUP_STDERR_BYTES)
  const getStartupStderr = (): string => startupStderr.toTrimmedString()

  let exited = proc.isExited()

  let runtimeMessageHandler: ((parsed: unknown) => void) | null = null
  let runtimeNonJsonHandler: ((line: string) => void) | null = null
  let runtimeStderrHandler: ((text: string) => void) | null = null
  let runtimeExitHandler: ((code: number | null) => void) | null = null
  const earlyRuntimeMessages: unknown[] = []

  const pendingStartupRpc = new Map<JsonRpcId, (msg: Record<string, unknown>) => void>()

  const emitter = createBufferedEventEmitter<AgentEvent>()
  const state = createAcpProtocolState(reattach?.meta.turnId ?? 'acp-turn-1')
  let acpSessionId: string = reattach?.meta.externalSessionId ?? sessionId
  let rpcIdCounter = reattach?.meta.rpcIdCounter ?? 2
  let promptCapabilities = acpPromptCapabilities(custom)
  let turnCounter = typeof custom?.turnCounter === 'number' ? custom.turnCounter : 0
  let currentStatus: AgentStatus =
    typeof custom?.status === 'string' ? (custom.status as AgentStatus) : 'idle'
  let exitEmitted = false
  let sendingTurn = false
  let latestConfigOptions: readonly AgentConfigOption[] =
    Array.isArray(reattach?.meta.configOptions)
      ? (reattach!.meta.configOptions as readonly AgentConfigOption[])
      : []
  const isBypassMode = (): boolean => {
    if (replyOnly) return false
    const modeVal = latestConfigOptions.find((o) => o.id === 'mode')?.currentValue
    return normalizePermissionTier(modeVal, agentKind) === 'bypass'
  }

  if (reattach?.meta.pendingApprovals) {
    for (const [reqId, val] of Object.entries(reattach.meta.pendingApprovals)) {
      if (typeof val === 'string' || typeof val === 'number') {
        state.pendingPermissions.set(reqId, val)
      }
    }
  }
  if (Array.isArray(custom?.pendingPromptTurns)) {
    for (const pair of custom.pendingPromptTurns) {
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
      questions: savedQuestion.questions as PendingAcpQuestionRequest['questions']
    }
  }
  if (typeof custom?.pendingChatQuestionTurnId === 'string') {
    state.pendingChatQuestionTurnId = custom.pendingChatQuestionTurnId
  }

  const syncMeta = (ackSeq?: number): void => {
    proc.updateMeta(
      {
        kind: 'pipe',
        agentKind,
        externalSessionId: acpSessionId,
        turnId: state.turnId,
        rpcIdCounter,
        pendingApprovals: Object.fromEntries(state.pendingPermissions.entries()),
        configOptions: latestConfigOptions,
        custom: {
          promptCapabilities,
          turnCounter,
          status: currentStatus,
          pendingPromptTurns: Array.from(state.pendingPromptTurns.entries()),
          ...(state.pendingQuestion ? { pendingQuestion: state.pendingQuestion } : {}),
          ...(state.pendingChatQuestionTurnId
            ? { pendingChatQuestionTurnId: state.pendingChatQuestionTurnId }
            : {})
        }
      },
      ackSeq
    )
  }

  const lineParser = createLineParser(
    (parsed) => {
      const rec = asRecord(parsed)
      if (startupPhase && rec !== null) {
        const method = asString(rec.method)
        const rpcId =
          typeof rec.id === 'string' || typeof rec.id === 'number' ? rec.id : undefined
        if (method === undefined && rpcId !== undefined) {
          const waiter = pendingStartupRpc.get(rpcId)
          if (waiter !== undefined) {
            pendingStartupRpc.delete(rpcId)
            waiter(rec)
            return
          }
        }
        earlyRuntimeMessages.push(parsed)
        return
      }
      runtimeMessageHandler?.(parsed)
    },
    (nonJsonLine) => {
      if (!startupPhase) {
        runtimeNonJsonHandler?.(nonJsonLine)
      }
    }
  )

  proc.onStdout((chunk) => {
    lineParser.push(Buffer.from(chunk.data))
    const endsWithNewline = chunk.data.length > 0 && chunk.data[chunk.data.length - 1] === 0x0a
    if (chunk.seq !== undefined && endsWithNewline && !startupPhase) {
      syncMeta(chunk.seq)
    }
  })

  proc.onStderr((chunk) => {
    if (startupPhase) {
      startupStderr.push(chunk.data)
      return
    }
    const text = Buffer.from(chunk.data).toString('utf8').trim()
    if (text.length > 0) {
      runtimeStderrHandler?.(text)
    }
  })

  proc.onClose((code) => {
    if (exited || proc.isDetached()) return
    exited = true
    lineParser.flush()
    runtimeExitHandler?.(code)
  })

  const pendingRuntimeRpc = new Map<
    JsonRpcId,
    {
      readonly resolve: (msg: Record<string, unknown>) => void
      readonly fail: (reason: string) => void
    }
  >()

  let statusEpoch = 0
  const emitEvent = (event: AgentEvent): void => {
    if (event.type === 'config.updated') {
      latestConfigOptions = event.options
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

  runtimeMessageHandler = (parsed) => {
    const rec = asRecord(parsed)
    if (rec !== null) {
      const method = asString(rec.method)
      const rpcId =
        typeof rec.id === 'string' || typeof rec.id === 'number' ? rec.id : undefined
      if (method === undefined && rpcId !== undefined) {
        const waiter = pendingRuntimeRpc.get(rpcId)
        if (waiter !== undefined) {
          pendingRuntimeRpc.delete(rpcId)
          waiter.resolve(rec)
          return
        }
      }
      if (
        replyOnly &&
        (method === 'session/request_permission' ||
          method === 'elicitation/create' ||
          method === 'session/questions' ||
          method === 'session/request_input' ||
          method === 'session/ask_question') &&
        rpcId !== undefined
      ) {
        void proc.write(
          encodeJsonRpcResponse(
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
      if (method === 'session/request_permission' && rpcId !== undefined && isBypassMode()) {
        void proc.write(
          encodeJsonRpcResponse(rpcId, {
            outcome: { outcome: 'selected', optionId: 'allow_once' }
          })
        )
        return
      }
    }
    const events = parseAcpJsonRpcMessage(parsed, state)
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
  }
  runtimeNonJsonHandler = (nonJsonLine) => {
    emitEvent({
      type: 'message.delta',
      turnId: state.turnId,
      messageId: `acp-raw-${Date.now()}`,
      role: 'system',
      delta: nonJsonLine
    })
  }
  runtimeStderrHandler = (text) => {
    emitEvent({
      type: 'message.delta',
      turnId: state.turnId,
      messageId: `acp-stderr-${Date.now()}`,
      role: 'system',
      delta: text
    })
  }
  runtimeExitHandler = (code) => {
    if (exitEmitted || proc.isDetached()) return
    exitEmitted = true
    for (const [id, waiter] of pendingRuntimeRpc.entries()) {
      pendingRuntimeRpc.delete(id)
      waiter.fail('ACP session exited while waiting for config update')
    }
    emitEvent({
      type: 'agent.exited',
      agentKind,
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
    runtimeExitHandler?.(null)
  })

  const session: IStructuredAgentSession = {
    sessionId,
    agentKind,

    async sendTurn(content, turnOptions) {
      if (exited || proc.isExited()) {
        return err(createHarborError('CONFLICT', 'ACP session has already exited'))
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
          await proc.write(encodeJsonRpcResponse(cancelled.rpcId, { action: 'cancel' }))
        }
        return proc.write(
          encodeJsonRpcNotification('session/cancel', { sessionId: acpSessionId })
        )
      }
      if (sendingTurn) {
        return err(createHarborError('CONFLICT', 'ACP session is already sending a turn'))
      }
      sendingTurn = true
      try {
        if (state.pendingQuestion && !turnOptions?.interrupt) {
          const pendingQ = state.pendingQuestion
          state.pendingQuestion = null
          const answerResult = resolveAcpElicitationResult(pendingQ.questions, content, reply?.answers)
          turnCounter += 1
          const nextTurnId = `acp-turn-${turnCounter}`
          state.turnId = nextTurnId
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
            () => proc.write(encodeJsonRpcResponse(pendingQ.rpcId, answerResult)),
            emitEvent,
            nextTurnId
          )
        }

        const prompt = await buildAcpPrompt(content, attachments, promptCapabilities)
        if (!prompt.ok) return prompt

        if (turnOptions?.interrupt) {
          const cancelRes = await proc.write(
            encodeJsonRpcNotification('session/cancel', { sessionId: acpSessionId })
          )
          if (!cancelRes.ok) {
            return cancelRes
          }
        }

        const priorChatQuestionTurnId = state.pendingChatQuestionTurnId
        state.pendingChatQuestionTurnId = null

        turnCounter += 1
        const turnId = `acp-turn-${turnCounter}`
        state.turnId = turnId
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

        const frame = encodeJsonRpcRequest(reqId, 'session/prompt', {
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
      if (exited || proc.isExited()) {
        return err(createHarborError('CONFLICT', 'ACP session has already exited'))
      }
      const rpcId = state.pendingPermissions.get(requestId)
      if (rpcId === undefined) {
        return err(
          createHarborError('NOT_FOUND', `No pending ACP permission request for ${requestId}`)
        )
      }
      state.pendingPermissions.delete(requestId)
      syncMeta()

      const resultPayload =
        decision === 'allow'
          ? { outcome: { outcome: 'selected', optionId: 'allow_once' } }
          : { outcome: { outcome: 'cancelled' }, ...(reason !== undefined ? { reason } : {}) }

      const epochBeforeWrite = statusEpoch
      const writeRes = await proc.write(encodeJsonRpcResponse(rpcId, resultPayload))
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
      if (exited || proc.isExited()) {
        return err(createHarborError('CONFLICT', 'ACP session has already exited'))
      }
      let wireValue = value
      if (configId === 'mode') {
        const modeOpt = latestConfigOptions.find((o) => o.id === 'mode')
        const targetTier = normalizePermissionTier(value, agentKind)
        if (modeOpt && modeOpt.options.length > 0 && !modeOpt.options.some((c) => c.value === value)) {
          if (targetTier) {
            const matched = modeOpt.options.find(
              (c) => normalizePermissionTier(c.value, agentKind) === targetTier
            )
            if (matched) wireValue = matched.value
          }
        }
      }
      rpcIdCounter += 1
      const reqId = rpcIdCounter
      syncMeta()
      const rpcRes = await new Promise<Result<Record<string, unknown>>>((resolve) => {
        let settled = false
        const finish = (result: Result<Record<string, unknown>>): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          pendingRuntimeRpc.delete(reqId)
          resolve(result)
        }
        const timer = setTimeout(() => {
          finish(
            err(
              createHarborError('TIMEOUT', `Timed out updating ACP config option "${configId}"`)
            )
          )
        }, 8000)
        timer.unref()

        pendingRuntimeRpc.set(reqId, {
          resolve: (msg) => finish(ok(msg)),
          fail: (reason) => finish(err(createHarborError('CONFLICT', reason)))
        })

        const frame = encodeJsonRpcRequest(reqId, 'session/set_config_option', {
          sessionId: acpSessionId,
          configId,
          value: wireValue
        })
        void proc.write(frame).then((writeRes) => {
          if (!writeRes.ok) {
            finish(writeRes)
          }
        })
      })

      if (!rpcRes.ok) {
        return rpcRes
      }

      const rpcErr = asRecord(rpcRes.value.error)
      if (rpcErr !== null) {
        const msg = asString(rpcErr.message) ?? `Failed to update "${configId}"`
        return err(createHarborError('INVALID_ARGUMENT', msg))
      }

      if (configId === 'mode' && normalizePermissionTier(wireValue, agentKind) === 'bypass' && state.pendingPermissions.size > 0) {
        for (const [pendingReqId, pendingRpcId] of [...state.pendingPermissions.entries()]) {
          state.pendingPermissions.delete(pendingReqId)
          void proc.write(
            encodeJsonRpcResponse(pendingRpcId, {
              outcome: { outcome: 'selected', optionId: 'allow_once' }
            })
          )
          emitEvent({
            type: 'approval.resolved',
            requestId: pendingReqId,
            decision: 'allow',
            resolvedBy: 'user'
          })
        }
        emitEvent({ type: 'session.status', status: 'running' })
      }

      const updated = normalizeAcpConfigOptions(rpcRes.value.result)
      if (updated.length > 0) {
        emitEvent({ type: 'config.updated', options: updated })
        return ok(updated)
      }

      const hasOption = latestConfigOptions.some((opt) => opt.id === configId)
      const patched: readonly AgentConfigOption[] = hasOption
        ? latestConfigOptions.map((opt) =>
            opt.id === configId ? { ...opt, currentValue: wireValue } : opt
          )
        : [
            ...latestConfigOptions,
            {
              id: configId,
              name: configId,
              category: configId,
              type: 'select',
              currentValue: wireValue,
              options: [{ value: wireValue, name: wireValue }]
            }
          ]
      emitEvent({ type: 'config.updated', options: patched })
      return ok(patched)
    },

    async stop(): Promise<Result<void>> {
      await proc.terminate()
      return ok(undefined)
    },

    async detach(): Promise<void> {
      syncMeta()
      for (const [id, waiter] of pendingRuntimeRpc.entries()) {
        pendingRuntimeRpc.delete(id)
        waiter.fail('Detached for daemon handover')
      }
      await proc.detach()
    },

    onEvent(listener: (event: AgentEvent) => void): () => void {
      return emitter.subscribe(listener)
    }
  }

  // Reattached processes receive buffered stdout and trailing exit asynchronously via onClose.

  const runStartupAndBind = async (
    spawnOptions: StructuredAgentSpawnOptions
  ): Promise<Result<IStructuredAgentSession>> => {
    const spawnReady = await proc.waitForSpawn()
    if (!spawnReady.ok) {
      return spawnReady
    }

    const buildEarlyExitError = (): Result<Record<string, unknown>> => {
      const stderrText = getStartupStderr()
      const detail = stderrText.length > 0 ? `: ${stderrText}` : ''
      return err(
        createHarborError(
          'UNAVAILABLE',
          `ACP CLI exited during startup (${formatExitSuffix(proc.getExitCode(), proc.getExitSignal())})${detail}`
        )
      )
    }

    const sendStartupRpc = (
      id: number,
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number
    ): Promise<Result<Record<string, unknown>>> =>
      exited
        ? Promise.resolve(buildEarlyExitError())
        : new Promise<Result<Record<string, unknown>>>((resolve) => {
            let settled = false
            const finish = (result: Result<Record<string, unknown>>): void => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              pendingStartupRpc.delete(id)
              resolve(result)
            }

            pendingStartupRpc.set(id, (msg) => {
              finish(ok(msg))
            })

            const timer = setTimeout(() => {
              const stderrText = getStartupStderr()
              const detail = stderrText.length > 0 ? ` (stderr: ${stderrText})` : ''
              finish(
                err(
                  createHarborError(
                    'UNAVAILABLE',
                    `ACP ${method} timed out after ${timeoutMs}ms${detail}`
                  )
                )
              )
            }, timeoutMs)
            timer.unref()

            void proc.exitPromise.then(() => {
              finish(buildEarlyExitError())
            })

            const frame = encodeJsonRpcRequest(id, method, params)
            void proc.write(frame).then((writeRes) => {
              if (!writeRes.ok && !settled) {
                const grace = setTimeout(() => {
                  if (exited) {
                    finish(buildEarlyExitError())
                  } else {
                    finish(
                      err(
                        createHarborError(
                          'UNAVAILABLE',
                          `Failed sending ACP ${method}: ${writeRes.error.message}`
                        )
                      )
                    )
                  }
                }, 150)
                grace.unref()
              }
            })
          })

    const initRes = await sendStartupRpc(
      1,
      'initialize',
      { protocolVersion: 1, clientCapabilities: {} },
      INITIALIZE_TIMEOUT_MS
    )

    if (!initRes.ok) {
      await proc.terminate()
      return initRes
    }
    const initError = asRecord(initRes.value.error)
    if (initError !== null) {
      await proc.terminate()
      const errorMessage = asString(initError.message) ?? 'Unknown ACP initialize error'
      return err(
        createHarborError('UNAVAILABLE', `ACP initialize failed: ${errorMessage}`)
      )
    }

    const resumeId = spawnOptions.resumeExternalSessionId?.trim()
    const sessionMethod =
      resumeId && resumeId.length > 0
        ? spawnOptions.resumeMode === 'load'
          ? 'session/load'
          : 'session/resume'
        : 'session/new'
    const sessionParams: Record<string, unknown> =
      resumeId && resumeId.length > 0
        ? { sessionId: resumeId, cwd: spawnOptions.cwd, mcpServers: [] }
        : { cwd: spawnOptions.cwd, mcpServers: [] }

    const sessionStartRes = await sendStartupRpc(
      2,
      sessionMethod,
      sessionParams,
      SESSION_START_TIMEOUT_MS
    )
    if (!sessionStartRes.ok) {
      await proc.terminate()
      return sessionStartRes
    }
    const sessionStartErr = asRecord(sessionStartRes.value.error)
    let sessionNewResult: Record<string, unknown> | null = null
    let boundExternalId: string | undefined
    if (sessionStartErr !== null) {
      // Stateless minimal ACP shims may return JSON-RPC -32601 Method not found for session/new.
      if (sessionStartErr.code !== -32601 || (resumeId && resumeId.length > 0)) {
        await proc.terminate()
        const errorMessage =
          asString(sessionStartErr.message) ?? `ACP ${sessionMethod} failed`
        return err(
          createHarborError(
            resumeId && resumeId.length > 0 ? 'NOT_FOUND' : 'UNAVAILABLE',
            `ACP ${sessionMethod} failed: ${errorMessage}`
          )
        )
      }
    } else {
      sessionNewResult = asRecord(sessionStartRes.value.result)
      boundExternalId =
        asString(sessionNewResult?.sessionId) ??
        asString(sessionNewResult?.session_id) ??
        (resumeId && resumeId.length > 0 ? resumeId : undefined)
      if (boundExternalId && boundExternalId.length > 0) {
        acpSessionId = boundExternalId
      }
    }

    promptCapabilities = acpPromptCapabilities(asRecord(initRes.value.result)?.agentCapabilities)
    startupPhase = false
    emitEvent({
      type: 'agent.detected',
      attachmentCapabilities: { images: promptCapabilities.image, files: true },
      agentKind,
      mode: 'structured',
      confidence: 1,
      detectedBy: 'adapter'
    })
    if (boundExternalId && boundExternalId.length > 0) {
      emitEvent({
        type: 'agent.session_bound',
        externalSessionId: boundExternalId,
        resumable: options?.supportsResume === true
      })
    }
    const initialConfigOptions = normalizeAcpConfigOptions(sessionNewResult)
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

    for (const buffered of earlyRuntimeMessages.splice(0, earlyRuntimeMessages.length)) {
      runtimeMessageHandler(buffered)
    }

    if (exited) {
      runtimeExitHandler(proc.getExitCode())
    }

    if (spawnOptions.initialPrompt !== undefined && spawnOptions.initialPrompt.length > 0) {
      const turnRes = await session.sendTurn(spawnOptions.initialPrompt)
      if (!turnRes.ok) {
        await session.stop()
        return turnRes
      }
    }

    return ok(session)
  }

  return { session, runStartupAndBind }
}

export function createAcpAdapter(customManifest?: AgentAdapterManifest): IAgentAdapter {
  const manifest = customManifest ?? ACP_MANIFEST
  const kind = manifest.kind
  return {
    kind,
    supportsStructured: true,
    manifest,

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const delegated = options as StructuredAgentSpawnOptions & {
        readonly targetAgentKind?: AgentKind
        readonly targetSupportsResume?: boolean
        readonly targetDisplayName?: string
        readonly targetInstallHint?: string
      }
      const effectiveKind = delegated.targetAgentKind ?? kind
      const effectiveDisplayName = delegated.targetDisplayName ?? manifest.displayName
      const effectiveInstallHint = delegated.targetInstallHint ?? manifest.installHint
      const effectiveSupportsResume =
        delegated.targetSupportsResume !== undefined
          ? delegated.targetSupportsResume
          : manifest.supportsResume === true
      const command = options.commandOverride ?? manifest.defaultCommand
      const args = options.argsOverride ?? [...(manifest.defaultArgs ?? [])]
      const env = options.env ? { ...process.env, ...options.env } : process.env
      const spawned = await spawnPipeProcess({
        sessionId: options.sessionId,
        command,
        args,
        cwd: options.cwd,
        env,
        processHost: options.processHost,
        meta: {
          kind: 'pipe',
          agentKind: effectiveKind,
          workspaceId: options.workspaceId,
          cwd: options.cwd,
          command,
          args
        },
        missingCommandHint: effectiveInstallHint
          ? `Executable "${command}" was not found on PATH. ${effectiveInstallHint}`
          : `Executable "${command}" was not found on PATH. Install it or specify a command override.`,
        launchErrorPrefix: `Failed to launch ${effectiveDisplayName} CLI: `
      })
      if (!spawned.ok) {
        return spawned
      }

      const { runStartupAndBind } = buildAcpSession(spawned.value, options.sessionId, {
        agentKind: effectiveKind,
        supportsResume: effectiveSupportsResume,
        replyOnly: options.replyOnly
      })
      return runStartupAndBind(options)
    },

    async attachStructured(
      options: StructuredAgentAttachOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const delegated = options as StructuredAgentAttachOptions & {
        readonly targetAgentKind?: AgentKind
        readonly targetSupportsResume?: boolean
      }
      const effectiveKind =
        delegated.targetAgentKind ?? options.hostedProcess.meta.agentKind ?? kind
      const effectiveSupportsResume =
        delegated.targetSupportsResume !== undefined
          ? delegated.targetSupportsResume
          : manifest.supportsResume === true
      const attached = await options.processHost.attach(
        options.hostedProcess.sessionId,
        options.hostedProcess.meta.ackSeq ?? 0
      )
      if (!attached.ok) {
        return attached
      }
      const proc = wrapHostedPipeProcess(attached.value, options.processHost)
      const { session } = buildAcpSession(proc, options.hostedProcess.sessionId, {
        agentKind: effectiveKind,
        supportsResume: effectiveSupportsResume,
        reattachFrom: attached.value.info,
        skipStartupHandshake: true
      })
      return ok(session)
    }
  }
}

export function createAdapter(_ctx?: AdapterHostContext): IAgentAdapter {
  return createAcpAdapter()
}
