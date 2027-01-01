import { debuglog } from 'node:util'
import {
  createHarborError,
  err,
  ok,
  type AgentConfigOption,
  type AgentEvent,
  type AgentStatus,
  type HostedProcessInfo,
  type IStructuredAgentSession,
  type PermissionTier,
  type RequestId,
  type Result,
  type SessionId,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions,
  type WorkspaceId
} from '@harbor/contracts'
import {
  asRecord,
  asString,
  attachmentPrompt,
  attachmentText,
  createBoundedOutputCollector,
  createBufferedEventEmitter,
  createLineParser,
  formatExitSuffix,
  normalizeStatusTransition,
  publicTurn,
  readAttachments,
  matchesPendingQuestion, resolveCodexUserInputAnswers,
  spawnPipeProcess,
  wrapHostedPipeProcess,
  writeTurn,
  type ManagedPipeProcess
} from '../../../../event-normalizer/index.js'
import { resolveCodexBinary } from '../../binary.js'
import {
  codexModeOption,
  createCodexConfigFromEntries,
  parseAppServerModelListResult,
  parseCodexPermissionChoice,
  readLocalCodexModelsCache,
  type CodexConfigController
} from '../../config.js'
import { isCodexThreadId } from '../../thread-id.js'
import {
  buildCodexApprovalResponsePayload,
  createCodexAppServerProtocolState,
  encodeAppServerError,
  encodeAppServerNotification,
  encodeAppServerRequest,
  encodeAppServerResponse,
  isApprovalMethod,
  mapCodexThreadSafetyPolicy,
  mapCodexTurnSafetyPolicy,
  parseCodexAppServerMessage,
  resetCodexTurnStreamState,
  type CodexApprovalMethod,
  type JsonRpcId,
  type PendingCodexApproval,
  type PendingCodexQuestion
} from './protocol.js'

const debugStderr = debuglog('harbors-codex')
const MAX_STARTUP_STDERR_BYTES = 4096
const INITIALIZE_TIMEOUT_MS = 6000
const MODEL_LIST_TIMEOUT_MS = 2500
const THREAD_INIT_TIMEOUT_MS = 15_000
const TURN_START_TIMEOUT_MS = 15_000

export type CreateAppServerSessionOutcome =
  | {
      readonly ok: true
      readonly value: IStructuredAgentSession
    }
  | {
      readonly ok: false
      readonly error: import('@harbor/contracts').HarborError
      readonly fallbackToLegacy?: boolean
    }

function isLegacyUnsupportedAppServerError(text: string): boolean {
  return /(unrecognized subcommand|unknown subcommand|invalid subcommand|unexpected argument ['"]?app-server|unknown command ['"]?app-server|error:.*app-server)/i.test(
    text
  )
}

function isThreadNotFoundError(text: string): boolean {
  return /(not found|no rollout|no such thread|unknown thread|does not exist)/i.test(text)
}

interface AppServerSessionControllerOptions {
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly command: string
  readonly config?: CodexConfigController
  readonly codexNetwork?: StructuredAgentSpawnOptions['codexNetwork']
  readonly initialSafetyMode?: PermissionTier
  readonly replyOnly?: boolean
  readonly reattachFrom?: HostedProcessInfo
}

function buildAppServerController(
  proc: ManagedPipeProcess,
  opts: AppServerSessionControllerOptions
) {
  const reattach = opts.reattachFrom
  const custom = asRecord(reattach?.meta.custom)
  const network = opts.codexNetwork ?? custom?.codexNetwork
  const replyOnly = opts.replyOnly === true
  let startupPhase = reattach === undefined
  const startupStderr = createBoundedOutputCollector(MAX_STARTUP_STDERR_BYTES)
  const getStartupStderr = (): string => startupStderr.toTrimmedString()
  let sawNonJsonRpcFrameDuringStartup = false

  const emitter = createBufferedEventEmitter<AgentEvent>()
  const state = createCodexAppServerProtocolState(
    reattach?.meta.turnId ?? 'codex-turn-1',
    reattach?.meta.externalSessionId ?? null
  )
  // Keep only counts in process-host diagnostics, never prompt text or native IDs.
  let ignoredCompletions = typeof custom?.ignoredCompletions === 'number' ? custom.ignoredCompletions : 0
  let foreignCompletions = typeof custom?.foreignCompletions === 'number' ? custom.foreignCompletions : 0
  let rpcIdCounter = reattach?.meta.rpcIdCounter ?? 10
  let turnCounter = typeof custom?.turnCounter === 'number' ? custom.turnCounter : 0
  let currentStatus: AgentStatus =
    typeof custom?.status === 'string' ? (custom.status as AgentStatus) : 'idle'
  let safetyMode: PermissionTier | undefined =
    opts.initialSafetyMode ??
    (Array.isArray(reattach?.meta.configOptions)
      ? parseCodexPermissionChoice(
          (reattach!.meta.configOptions as readonly AgentConfigOption[]).find(
            (o) => o.id === 'mode'
          )?.currentValue ?? ''
        )
      : undefined)
  let configController: CodexConfigController | undefined = opts.config
  let explicitModel: string | undefined =
    typeof custom?.model === 'string' ? custom.model : configController?.currentModel()
  let explicitEffort: string | undefined =
    typeof custom?.effort === 'string' ? custom.effort : configController?.currentEffort()

  state.turnClosed = reattach ? custom?.turnClosed === true : true
  if (typeof custom?.activeCodexTurnId === 'string') {
    state.activeCodexTurnId = custom.activeCodexTurnId
    state.turnIdByCodexTurnId.set(custom.activeCodexTurnId, state.turnId)
  }

  if (reattach?.meta.pendingApprovals) {
    for (const [reqId, rawVal] of Object.entries(reattach.meta.pendingApprovals)) {
      const rec = asRecord(rawVal)
      if (!rec) continue
      const rpcId =
        typeof rec.rpcId === 'string' || typeof rec.rpcId === 'number' ? rec.rpcId : undefined
      const method = asString(rec.method)
      const turnId = asString(rec.turnId) ?? state.turnId
      if (rpcId !== undefined && isApprovalMethod(method)) {
        state.pendingApprovals.set(reqId, {
          rpcId,
          method: method as CodexApprovalMethod,
          turnId,
          ...(asRecord(rec.requestedPermissions)
            ? { requestedPermissions: asRecord(rec.requestedPermissions)! }
            : {})
        })
      }
    }
  }

  if (state.activeCodexTurnId && !state.turnClosed) {
    for (const [id, count] of Object.entries(asRecord(custom?.asyncQuestions) ?? {})) {
      if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0)
        state.asyncQuestions.set(id, count)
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
      questions: savedQuestion.questions as PendingCodexQuestion['questions']
    }
  }

  const buildConfigOptions = (): readonly AgentConfigOption[] => [
    ...(configController?.options() ?? []),
    codexModeOption(safetyMode)
  ]

  let exited = proc.isExited()
  let exitEmitted = false
  let sendingTurn = false
  let statusEpoch = 0
  const earlyRuntimeMessages: unknown[] = []
  const pendingStartupRpc = new Map<JsonRpcId, (msg: Record<string, unknown>) => void>()
  const pendingRuntimeRpc = new Map<
    JsonRpcId,
    {
      readonly resolve: (msg: Record<string, unknown>) => void
      readonly fail: (reason: string) => void
    }
  >()

  const syncMeta = (ackSeq?: number): void => {
    proc.updateMeta(
      {
        kind: 'pipe',
        agentKind: 'codex',
        workspaceId: opts.workspaceId,
        cwd: opts.cwd,
        command: opts.command,
        externalSessionId: state.threadId,
        turnId: state.turnId,
        rpcIdCounter,
        pendingApprovals: Object.fromEntries(state.pendingApprovals.entries()),
        configOptions: buildConfigOptions(),
        custom: {
          driver: 'app-server',
          ...(network ? { codexNetwork: network } : {}),
          turnCounter,
          status: currentStatus,
          turnClosed: state.turnClosed,
          ...(ignoredCompletions ? { ignoredCompletions, foreignCompletions } : {}),
          ...(state.activeCodexTurnId ? { activeCodexTurnId: state.activeCodexTurnId } : {}),
          ...(explicitModel ? { model: explicitModel } : {}),
          ...(configController?.currentSpeed() ? { speed: configController.currentSpeed() } : {}),
          ...(explicitEffort ? { effort: explicitEffort } : {}),
          ...(!state.turnClosed && state.asyncQuestions.size
            ? { asyncQuestions: Object.fromEntries(state.asyncQuestions) } : {}),
          ...(state.pendingQuestion ? { pendingQuestion: state.pendingQuestion } : {})
        }
      },
      ackSeq
    )
  }

  const emitEvent = (event: AgentEvent): void => {
    if (event.type === 'agent.session_bound') {
      state.threadId = event.externalSessionId
      syncMeta()
    }
    if (event.type === 'turn.finished' && event.turnId === state.turnId) {
      state.turnClosed = true
      state.activeCodexTurnId = null
    }
    if (event.type === 'config.updated' || event.type === 'approval.requested' || event.type === 'turn.finished') {
      if (event.type !== 'config.updated') statusEpoch += 1
      syncMeta()
    }
    if (event.type === 'agent.exited') {
      statusEpoch += 1
    }
    if (event.type === 'session.status') {
      statusEpoch += 1
      const normalized = normalizeStatusTransition(currentStatus, event.status, event.reason)
      if (normalized === null) return
      currentStatus = event.status
      syncMeta()
      emitter.emit(normalized)
      return
    }
    emitter.emit(event)
  }

  const handleRuntimeMessage = (parsed: unknown): void => {
    const rec = asRecord(parsed)
    if (!rec) return
    const method = asString(rec.method)
    const rpcId = typeof rec.id === 'string' || typeof rec.id === 'number' ? rec.id : undefined

    if (method === undefined && rpcId !== undefined) {
      const waiter = pendingRuntimeRpc.get(rpcId)
      if (waiter) {
        pendingRuntimeRpc.delete(rpcId)
        waiter.resolve(rec)
      }
      return
    }

    if (method !== undefined && rpcId !== undefined) {
      if (replyOnly) {
        if (isApprovalMethod(method)) {
          const dummy: PendingCodexApproval = {
            rpcId,
            method,
            turnId: state.turnId
          }
          void proc.write(
            encodeAppServerResponse(rpcId, buildCodexApprovalResponsePayload(dummy, 'deny'))
          )
        } else if (method === 'item/tool/requestUserInput') {
          void proc.write(encodeAppServerResponse(rpcId, { answers: {} }))
        } else {
          void proc.write(encodeAppServerError(rpcId, -32601, `Forbidden in replyOnly: ${method}`))
        }
        emitEvent({
          type: 'turn.finished',
          turnId: state.turnId,
          outcome: 'failed',
          errorMessage: 'Tool or permission request is forbidden in replyOnly mode'
        })
        void proc.terminate(true)
        return
      }

      if (isApprovalMethod(method) && safetyMode === 'bypass') {
        const params = asRecord(rec.params) ?? {}
        const autoEntry: PendingCodexApproval = {
          rpcId,
          method,
          turnId: state.turnId,
          ...(method === 'item/permissions/requestApproval'
            ? { requestedPermissions: asRecord(params.permissions) ?? {} }
            : {})
        }
        void proc.write(
          encodeAppServerResponse(rpcId, buildCodexApprovalResponsePayload(autoEntry, 'allow'))
        )
        return
      }

      if (!isApprovalMethod(method) && method !== 'item/tool/requestUserInput') {
        void proc.write(
          encodeAppServerError(rpcId, -32601, `Unsupported client method: ${method}`)
        )
        return
      }
    }

    const events = parseCodexAppServerMessage(rec, state)
    if (method === 'turn/completed' && !events.length) {
      ignoredCompletions++
      const thread = asString(asRecord(rec.params)?.threadId)
      if (thread && state.threadId && thread !== state.threadId) foreignCompletions++
    }
    if (replyOnly) {
      const forbidden = events.find(
        (ev) => ev.type === 'approval.requested' || ev.type === 'tool.started'
      )
      if (forbidden) {
        emitEvent({
          type: 'turn.finished',
          turnId: state.turnId,
          outcome: 'failed',
          errorMessage: 'Tool invocation is forbidden in replyOnly mode'
        })
        void proc.terminate(true)
        return
      }
    }
    for (const ev of events) {
      emitEvent(ev)
    }
  }

  const lineParser = createLineParser(
    (parsed) => {
      const rec = asRecord(parsed)
      if (startupPhase) {
        if (rec !== null) {
          const method = asString(rec.method)
          const rpcId =
            typeof rec.id === 'string' || typeof rec.id === 'number' ? rec.id : undefined
          if (method === undefined && rpcId !== undefined) {
            const waiter = pendingStartupRpc.get(rpcId)
            if (waiter) {
              pendingStartupRpc.delete(rpcId)
              waiter(rec)
              return
            }
          }
          if (method === undefined && rpcId === undefined && typeof rec.type === 'string') {
            sawNonJsonRpcFrameDuringStartup = true
          }
        }
        earlyRuntimeMessages.push(parsed)
        return
      }
      handleRuntimeMessage(parsed)
    },
    (nonJsonLine) => {
      if (startupPhase) {
        startupStderr.push(Buffer.from(`${nonJsonLine}\n`, 'utf8'))
        return
      }
      emitEvent({
        type: 'message.delta',
        turnId: state.turnId,
        messageId: `codex-raw-${Date.now()}`,
        role: 'system',
        delta: nonJsonLine
      })
    }
  )

  const handleExit = (code: number | null): void => {
    if (exitEmitted || proc.isDetached()) return
    exitEmitted = true
    for (const [id, waiter] of pendingRuntimeRpc.entries()) {
      pendingRuntimeRpc.delete(id)
      waiter.fail('Codex app-server exited before responding')
    }
    if (currentStatus === 'running' || currentStatus === 'waiting_approval' || currentStatus === 'waiting_input') {
      emitEvent({
        type: 'turn.finished',
        turnId: state.turnId,
        outcome: 'failed',
        errorMessage: `Codex app-server exited unexpectedly (${formatExitSuffix(code, proc.getExitSignal())})`
      })
    }
    emitEvent({
      type: 'agent.exited',
      agentKind: 'codex',
      exitCode: code,
      confirmed: true
    })
    emitEvent({ type: 'session.status', status: 'exited' })
  }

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
    // Runtime failures arrive via JSON-RPC or handleExit. stderr may contain local paths.
    if (debugStderr.enabled) debugStderr('%s', Buffer.from(chunk.data).toString('utf8').trimEnd())
  })

  proc.onClose((code) => {
    if (exited || proc.isDetached()) return
    exited = true
    lineParser.flush()
    if (!startupPhase) {
      handleExit(code)
    }
  })

  proc.onError((runtimeErr) => {
    if (proc.isDetached() || startupPhase) return
    emitEvent({
      type: 'session.status',
      status: 'error',
      reason: runtimeErr.message
    })
    handleExit(null)
  })

  const sendRuntimeRpc = (
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Result<Record<string, unknown>>> => {
    rpcIdCounter += 1
    const reqId = rpcIdCounter
    syncMeta()
    return new Promise<Result<Record<string, unknown>>>((resolve) => {
      let settled = false
      const finish = (result: Result<Record<string, unknown>>): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        pendingRuntimeRpc.delete(reqId)
        resolve(result)
      }
      const timer = setTimeout(() => {
        finish(err(createHarborError('TIMEOUT', `Codex app-server ${method} timed out`)))
      }, timeoutMs)
      timer.unref()

      pendingRuntimeRpc.set(reqId, {
        resolve: (msg) => {
          const rpcError = asRecord(msg.error)
          if (rpcError) {
            finish(err(createHarborError('INVALID_ARGUMENT', asString(rpcError.message) ?? `Codex ${method} failed`)))
          } else if (!('result' in msg)) {
            finish(err(createHarborError('OUTCOME_UNKNOWN', `Missing Codex ${method} result`)))
          } else {
            // A single stdout chunk can contain both the reply and completion.
            // Bind synchronously before parsing the next line.
            if (method === 'turn/start' && !state.turnClosed) {
              const id = asString(asRecord(asRecord(msg.result)?.turn)?.id)
              if (id) {
                state.activeCodexTurnId = id
                state.turnIdByCodexTurnId.set(id, state.turnId)
                syncMeta()
              }
            }
            finish(ok(msg))
          }
        },
        fail: (reason) => finish(err(createHarborError('CONFLICT', reason)))
      })

      void proc.write(encodeAppServerRequest(reqId, method, params)).then((writeRes) => {
        if (!writeRes.ok) {
          finish(writeRes)
        }
      })
    })
  }

  const session: IStructuredAgentSession = {
    sessionId: opts.sessionId,
    agentKind: 'codex',

    async setConfigOption(
      configId: string,
      value: string
    ): Promise<Result<readonly AgentConfigOption[]>> {
      if (exited || proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Codex session has already exited'))
      }
      if (configId === 'mode') {
        const parsed = parseCodexPermissionChoice(value)
        if (!parsed) {
          return err(createHarborError('INVALID_ARGUMENT', `Unsupported Codex mode "${value}"`))
        }
        safetyMode = parsed
        if (parsed === 'bypass' && state.pendingApprovals.size > 0) {
          for (const [reqId, pending] of [...state.pendingApprovals.entries()]) {
            state.pendingApprovals.delete(reqId)
            void proc.write(
              encodeAppServerResponse(
                pending.rpcId,
                buildCodexApprovalResponsePayload(pending, 'allow')
              )
            )
            emitEvent({
              type: 'approval.resolved',
              requestId: reqId,
              decision: 'allow',
              resolvedBy: 'user'
            })
          }
          emitEvent({ type: 'session.status', status: 'running' })
        }
        const updated = buildConfigOptions()
        emitEvent({ type: 'config.updated', options: updated })
        return ok(updated)
      }

      if (!configController || !configController.update(configId, value)) {
        return err(createHarborError('INVALID_ARGUMENT', `Unsupported Codex option "${configId}"`))
      }
      explicitModel = configController.currentModel()
      explicitEffort = configController.currentEffort()
      const updated = buildConfigOptions()
      emitEvent({ type: 'config.updated', options: updated })
      return ok(updated)
    },

    async sendTurn(content, turnOptions): Promise<Result<void>> {
      if (exited || proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Codex session has already exited'))
      }
      const reply = turnOptions?.questionReply
      if (reply?.delivery === 'async') {
        const count = state.asyncQuestions.get(reply.requestId)
        const turnId = state.turnId
        if (!count || count !== reply.answers.length || sendingTurn ||
            state.pendingQuestion || !state.activeCodexTurnId || !state.threadId || state.turnClosed ||
            currentStatus !== 'running') {
          return err(createHarborError('CONFLICT', 'Question is no longer active'))
        }
        sendingTurn = true
        try {
          const result = await sendRuntimeRpc('turn/steer', {
            threadId: state.threadId, expectedTurnId: state.activeCodexTurnId,
            input: [{ type: 'text', text: content, text_elements: [] }]
          }, TURN_START_TIMEOUT_MS)
          if (!result.ok) return result
          state.asyncQuestions.delete(reply.requestId)
          syncMeta()
          emitEvent({ type: 'message.delta', turnId, messageId: reply.requestId,
            role: 'assistant', delta: '', answered: content })
          return ok(undefined)
        } finally {
          sendingTurn = false
        }
      }
      const pending = state.pendingQuestion
      if (reply && !matchesPendingQuestion(reply, pending?.rpcId, pending?.questions)) {
        return err(createHarborError('CONFLICT', 'Question is no longer active'))
      }
      const attachments = turnOptions?.attachments ?? []

      if (turnOptions?.interrupt && !attachments.length && content.trim() === '') {
        if (state.pendingQuestion) {
          const cancelledQ = state.pendingQuestion
          state.pendingQuestion = null
          syncMeta()
          await proc.write(encodeAppServerResponse(cancelledQ.rpcId, { answers: {} }))
        }
        if (!state.threadId || !state.activeCodexTurnId) {
          return err(createHarborError('CONFLICT', 'No running Codex turn'))
        }
        const intRes = await sendRuntimeRpc(
          'turn/interrupt',
          {
            threadId: state.threadId,
            turnId: state.activeCodexTurnId
          },
          5000
        )
        return intRes.ok ? ok(undefined) : intRes
      }

      if (!content.trim() && !attachments.length) {
        return err(createHarborError('INVALID_ARGUMENT', 'A prompt is required'))
      }
      if (sendingTurn) {
        return err(createHarborError('CONFLICT', 'Codex is already sending a turn'))
      }
      if (!state.pendingQuestion && !turnOptions?.interrupt && currentStatus === 'running') {
        return err(createHarborError('CONFLICT', 'Codex is already running a turn'))
      }

      sendingTurn = true
      try {
        if (state.pendingQuestion && !turnOptions?.interrupt) {
          state.asyncQuestions.clear()
          const pendingQ = state.pendingQuestion
          state.pendingQuestion = null
          const responsePayload = resolveCodexUserInputAnswers(pendingQ.questions, content, reply?.answers)
          turnCounter += 1
          const nextTurnId = `codex-turn-${turnCounter}`
          state.turnId = nextTurnId
          if (state.activeCodexTurnId) {
            state.turnIdByCodexTurnId.set(state.activeCodexTurnId, nextTurnId)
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
            () => proc.write(encodeAppServerResponse(pendingQ.rpcId, responsePayload)),
            emitEvent,
            nextTurnId
          )
        }

        if (turnOptions?.interrupt && state.threadId && state.activeCodexTurnId) {
          const stopped = await sendRuntimeRpc(
            'turn/interrupt',
            {
              threadId: state.threadId,
              turnId: state.activeCodexTurnId
            },
            5000
          )
          if (!stopped.ok) return stopped
        }

        if (!state.threadId) {
          return err(createHarborError('CONFLICT', 'Codex thread is not initialized'))
        }

        const textParts: string[] = [content.trim() ? content : attachmentPrompt]
        const inputItems: Array<Record<string, unknown>> = []
        if (attachments.length > 0) {
          const nonImages = attachments.filter((a) => a.kind === 'file')
          if (nonImages.length > 0) {
            const filesRes = await readAttachments(nonImages)
            if (!filesRes.ok) return filesRes
            for (const file of filesRes.value) {
              if (file.type !== 'image') textParts.push(attachmentText(file))
            }
          }
          for (const att of attachments) {
            if (att.kind === 'image') {
              inputItems.push({ type: 'localImage', path: att.path })
            }
          }
        }
        inputItems.unshift({ type: 'text', text: textParts.join('\n\n') })

        turnCounter += 1
        const turnId = `codex-turn-${turnCounter}`
        resetCodexTurnStreamState(state, turnId)
        syncMeta()

        emitEvent({
          type: 'turn.started',
          turnId,
          ...publicTurn(content, attachments, turnOptions?.clientMessageId)
        })
        emitEvent({ type: 'session.status', status: 'running' })

        const turnPolicy = mapCodexTurnSafetyPolicy(safetyMode, {
          networkAccess: network === 'localhost' || network === 'enabled'
            ? true : network === 'restricted' ? false : undefined,
          readOnly: turnOptions?.readOnly,
          replyOnly
        })
        const speed = configController?.currentSpeed()
        const activeModel = configController?.currentModel() ?? explicitModel
        const activeEffort = configController?.currentEffort() ?? explicitEffort

        const turnParams: Record<string, unknown> = {
          threadId: state.threadId,
          cwd: opts.cwd,
          input: inputItems,
          ...(speed ? { serviceTierForTurn: speed === 'standard' ? 'default' : speed } : {}),
          ...(activeModel && activeModel !== 'cli-default' ? { model: activeModel } : {}),
          ...(activeEffort && activeEffort !== 'cli-default' ? { effort: activeEffort } : {}),
          ...(turnPolicy.approvalPolicy ? { approvalPolicy: turnPolicy.approvalPolicy } : {}),
          ...(turnPolicy.sandboxPolicy ? { sandboxPolicy: turnPolicy.sandboxPolicy } : {}),
          ...(turnOptions?.clientMessageId
            ? { clientUserMessageId: turnOptions.clientMessageId }
            : {})
        }

        const startRes = await sendRuntimeRpc('turn/start', turnParams, TURN_START_TIMEOUT_MS)
        if (!startRes.ok) {
          emitEvent({
            type: 'turn.finished',
            turnId,
            outcome: 'failed',
            errorMessage: startRes.error.message
          })
          emitEvent({
            type: 'session.status',
            status: 'error',
            reason: startRes.error.message
          })
          return startRes
        }

        return ok(undefined)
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
        return err(createHarborError('CONFLICT', 'Codex session has already exited'))
      }
      const pending = state.pendingApprovals.get(requestId)
      if (!pending) {
        return err(
          createHarborError('NOT_FOUND', `No pending Codex approval request for ${requestId}`)
        )
      }
      state.pendingApprovals.delete(requestId)
      syncMeta()

      const payload = buildCodexApprovalResponsePayload(pending, decision)
      const epochBeforeWrite = statusEpoch
      const writeRes = await proc.write(encodeAppServerResponse(pending.rpcId, payload))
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
          status: state.pendingApprovals.size > 0 ? 'waiting_approval' : 'running',
          ...(reason !== undefined ? { reason } : {})
        })
      }
      return ok(undefined)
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

  const runStartupHandshake = async (
    spawnOptions: StructuredAgentSpawnOptions
  ): Promise<CreateAppServerSessionOutcome> => {
    const spawnReady = await proc.waitForSpawn()
    if (!spawnReady.ok) {
      return { ok: false, error: spawnReady.error }
    }

    const buildEarlyExitError = (): {
      readonly error: import('@harbor/contracts').HarborError
      readonly fallbackToLegacy: boolean
    } => {
      const stderrText = getStartupStderr()
      const detail = stderrText.length > 0 ? `: ${stderrText}` : ''
      const fallbackToLegacy =
        isLegacyUnsupportedAppServerError(stderrText) || sawNonJsonRpcFrameDuringStartup
      return {
        error: createHarborError(
          'UNAVAILABLE',
          `Codex app-server exited during startup (${formatExitSuffix(proc.getExitCode(), proc.getExitSignal())})${detail}`
        ),
        fallbackToLegacy
      }
    }

    const sendStartupRpc = (
      id: number,
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number
    ): Promise<
      | { readonly ok: true; readonly value: Record<string, unknown> }
      | {
          readonly ok: false
          readonly error: import('@harbor/contracts').HarborError
          readonly fallbackToLegacy?: boolean
        }
    > =>
      exited
        ? Promise.resolve({ ok: false, ...buildEarlyExitError() })
        : new Promise((resolve) => {
            let settled = false
            const finish = (
              res:
                | { readonly ok: true; readonly value: Record<string, unknown> }
                | {
                    readonly ok: false
                    readonly error: import('@harbor/contracts').HarborError
                    readonly fallbackToLegacy?: boolean
                  }
            ): void => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              pendingStartupRpc.delete(id)
              resolve(res)
            }

            pendingStartupRpc.set(id, (msg) => finish({ ok: true, value: msg }))

            const timer = setTimeout(() => {
              const stderrText = getStartupStderr()
              const detail = stderrText.length > 0 ? ` (stderr: ${stderrText})` : ''
              finish({
                ok: false,
                error: createHarborError(
                  'UNAVAILABLE',
                  `Codex app-server ${method} timed out after ${timeoutMs}ms${detail}`
                ),
                fallbackToLegacy:
                  method === 'initialize' &&
                  (isLegacyUnsupportedAppServerError(stderrText) ||
                    sawNonJsonRpcFrameDuringStartup)
              })
            }, timeoutMs)
            timer.unref()

            void proc.exitPromise.then(() => {
              finish({ ok: false, ...buildEarlyExitError() })
            })

            void proc.write(encodeAppServerRequest(id, method, params)).then((wRes) => {
              if (!wRes.ok && !settled) {
                const grace = setTimeout(() => {
                  if (exited) {
                    finish({ ok: false, ...buildEarlyExitError() })
                  } else {
                    finish({ ok: false, error: wRes.error })
                  }
                }, 120)
                grace.unref()
              }
            })
          })

    const initRes = await sendStartupRpc(
      1,
      'initialize',
      {
        clientInfo: { name: 'harbors', version: '0.1.0' },
        capabilities: { experimentalApi: true }
      },
      INITIALIZE_TIMEOUT_MS
    )
    if (!initRes.ok) {
      return initRes
    }
    const initErr = asRecord(initRes.value.error)
    if (initErr) {
      const msg = asString(initErr.message) ?? 'Codex app-server initialize failed'
      return {
        ok: false,
        error: createHarborError('UNAVAILABLE', `Codex app-server initialize failed: ${msg}`),
        fallbackToLegacy: initErr.code === -32601
      }
    }

    await proc.write(encodeAppServerNotification('initialized', {}))

    // Older CLIs can silently ignore unknown -c overrides. Never start a
    // network-enabled local-only thread without verifying the effective proxy.
    if (network === 'localhost') {
      const features = await sendStartupRpc(4, 'experimentalFeature/list', { limit: 300 }, MODEL_LIST_TIMEOUT_MS)
      const config = await sendStartupRpc(5, 'config/read', {}, MODEL_LIST_TIMEOUT_MS)
      const flags = features.ok && asRecord(features.value.result)?.data
      const effective = config.ok ? asRecord(asRecord(config.value.result)?.config) : null
      const proxy = asRecord(asRecord(effective?.features)?.network_proxy)
      const domains = asRecord(proxy?.domains)
      const enabled = Array.isArray(flags) && flags.some(f => f?.name === 'network_proxy' && f.enabled === true)
      if (!enabled || proxy?.enabled !== true || proxy.allow_local_binding !== false ||
          !domains || domains.localhost !== 'allow' || domains['127.0.0.1'] !== 'allow' ||
          Object.keys(domains).length !== 2) {
        return { ok: false, error: createHarborError('UNAVAILABLE', '无法确认 Codex 仅本机网络代理，已阻止启动。请检查 CLI 版本及代理配置。') }
      }
    }

    // Query dynamic model catalog over local stdio RPC, merging with local cache fallback.
    const modelListRes = await sendStartupRpc(
      2,
      'model/list',
      { includeHidden: false },
      MODEL_LIST_TIMEOUT_MS
    )
    if (modelListRes.ok && !asRecord(modelListRes.value.error)) {
      const liveModels = parseAppServerModelListResult(modelListRes.value.result)
      if (liveModels.length > 0) {
        if (configController) {
          configController.mergeModels(liveModels)
        } else {
          configController = createCodexConfigFromEntries(
            liveModels,
            spawnOptions.model,
            spawnOptions.effort
          )
        }
      }
    }

    if (spawnOptions.speed && !configController?.update('speed', spawnOptions.speed)) {
      return err(createHarborError('INVALID_ARGUMENT', 'Unsupported Codex speed'))
    }
    const resumeId = replyOnly ? undefined : spawnOptions.resumeExternalSessionId?.trim()
    const threadPolicy = mapCodexThreadSafetyPolicy(safetyMode, replyOnly)
    const initialModel = configController?.currentModel() ?? spawnOptions.model
    const threadMethod = resumeId ? 'thread/resume' : 'thread/start'
    const threadParams: Record<string, unknown> = resumeId
      ? {
          threadId: resumeId,
          cwd: spawnOptions.cwd,
          ...(initialModel && initialModel !== 'cli-default' ? { model: initialModel } : {}),
          ...(threadPolicy.sandbox ? { sandbox: threadPolicy.sandbox } : {}),
          ...(threadPolicy.approvalPolicy ? { approvalPolicy: threadPolicy.approvalPolicy } : {})
        }
      : {
          cwd: spawnOptions.cwd,
          ...(replyOnly ? { ephemeral: true } : {}),
          ...(initialModel && initialModel !== 'cli-default' ? { model: initialModel } : {}),
          ...(threadPolicy.sandbox ? { sandbox: threadPolicy.sandbox } : {}),
          ...(threadPolicy.approvalPolicy ? { approvalPolicy: threadPolicy.approvalPolicy } : {})
        }

    const threadRes = await sendStartupRpc(3, threadMethod, threadParams, THREAD_INIT_TIMEOUT_MS)
    if (!threadRes.ok) {
      return threadRes
    }
    const threadErr = asRecord(threadRes.value.error)
    if (threadErr) {
      const msg = asString(threadErr.message) ?? `Codex ${threadMethod} failed`
      const code = resumeId && isThreadNotFoundError(msg) ? 'NOT_FOUND' : 'UNAVAILABLE'
      return {
        ok: false,
        error: createHarborError(code, `Codex ${threadMethod} failed: ${msg}`)
      }
    }

    const threadResultRec = asRecord(threadRes.value.result)
    const threadRec = asRecord(threadResultRec?.thread)
    const boundThreadId =
      asString(threadRec?.id) ?? asString(threadResultRec?.threadId) ?? resumeId
    if (!boundThreadId) {
      return {
        ok: false,
        error: createHarborError('UNAVAILABLE', `Codex ${threadMethod} did not return a thread id`)
      }
    }
    state.threadId = boundThreadId
    startupPhase = false

    emitEvent({
      type: 'agent.detected',
      attachmentCapabilities: { images: true, files: true },
      agentKind: 'codex',
      mode: 'structured',
      confidence: 1,
      detectedBy: 'adapter'
    })
    emitEvent({
      type: 'config.updated',
      options: buildConfigOptions()
    })
    if (!replyOnly) {
      emitEvent({
        type: 'agent.session_bound',
        externalSessionId: boundThreadId,
        resumable: true
      })
    }
    syncMeta()

    for (const buffered of earlyRuntimeMessages.splice(0, earlyRuntimeMessages.length)) {
      handleRuntimeMessage(buffered)
    }

    if (exited) {
      handleExit(proc.getExitCode())
    }

    if (spawnOptions.initialPrompt?.trim()) {
      const turnRes = await session.sendTurn(spawnOptions.initialPrompt)
      if (!turnRes.ok) {
        await session.stop()
        return { ok: false, error: turnRes.error }
      }
    }

    return { ok: true, value: session }
  }

  return { session, runStartupHandshake }
}

export async function createAppServerSession(
  options: StructuredAgentSpawnOptions,
  resolvedCommand?: string
): Promise<CreateAppServerSessionOutcome> {
  const env = { ...process.env, ...options.env }
  const resumeThread = options.resumeExternalSessionId?.trim()
  if (resumeThread && !options.commandOverride && !isCodexThreadId(resumeThread)) {
    return {
      ok: false,
      error: createHarborError('INVALID_ARGUMENT', 'Expected a Codex thread UUID to resume')
    }
  }

  const command =
    resolvedCommand ??
    options.commandOverride ??
    (await resolveCodexBinary({ env })) ??
    'codex'
  const args = ['app-server', '--listen', 'stdio://']
  const codexNetwork = !options.replyOnly && (options.safetyMode === 'auto' || options.safetyMode === 'accept-edits')
    ? options.codexNetwork : undefined
  if (codexNetwork) {
    args.push('-c', 'sandbox_workspace_write.network_access=' + (codexNetwork !== 'restricted'))
    if (codexNetwork === 'localhost') {
      args.push('-c', 'features.network_proxy.enabled=true',
        '-c', 'features.network_proxy.allow_local_binding=false',
        '-c', 'features.network_proxy.enable_socks5_udp=false',
        '-c', 'features.network_proxy.domains={"localhost"="allow","127.0.0.1"="allow"}')
    }
  }
  const localModels = await readLocalCodexModelsCache(env.CODEX_HOME)
  const config = createCodexConfigFromEntries(localModels, options.model, options.effort)

  const spawned = await spawnPipeProcess({
    sessionId: options.sessionId,
    command,
    args,
    cwd: options.cwd,
    env,
    processHost: options.processHost,
    meta: {
      kind: 'pipe',
      agentKind: 'codex',
      workspaceId: options.workspaceId,
      cwd: options.cwd,
      command,
      args,
      externalSessionId: options.replyOnly ? null : (resumeThread ?? null),
      custom: { driver: 'app-server' }
    },
    missingCommandHint: `Executable "${command}" was not found on PATH. Install it or specify a command override.`,
    launchErrorPrefix: 'Failed to launch Codex app-server: '
  })

  if (!spawned.ok) {
    return { ok: false, error: spawned.error }
  }

  const controller = buildAppServerController(spawned.value, {
    sessionId: options.sessionId,
    workspaceId: options.workspaceId,
    cwd: options.cwd,
    command,
    config,
    codexNetwork,
    initialSafetyMode: options.replyOnly ? 'plan' : options.safetyMode,
    replyOnly: options.replyOnly
  })

  const result = await controller.runStartupHandshake(options)
  if (result.ok) return result
  try {
    await spawned.value.terminate()
    return result
  } catch (cause) {
    // Never launch a second writer while the first one's exit is uncertain.
    const cleanupError = cause instanceof Error ? cause.message : String(cause)
    return {
      ok: false,
      error: { ...result.error, details: { ...result.error.details, cleanupError } },
      fallbackToLegacy: false
    }
  }
}

export async function attachAppServerSession(
  options: StructuredAgentAttachOptions
): Promise<Result<IStructuredAgentSession>> {
  const attached = await options.processHost.attach(
    options.hostedProcess.sessionId,
    options.hostedProcess.meta.ackSeq ?? 0
  )
  if (!attached.ok) {
    return attached
  }
  const proc = wrapHostedPipeProcess(attached.value, options.processHost)
  const meta = attached.value.info.meta
  const custom = asRecord(meta.custom)
  const env = options.env ? { ...process.env, ...options.env } : process.env
  const localModels = await readLocalCodexModelsCache(env.CODEX_HOME)
  const config = createCodexConfigFromEntries(
    localModels,
    typeof custom?.model === 'string' ? custom.model : undefined,
    typeof custom?.effort === 'string' ? custom.effort : undefined
  )

  if (typeof custom?.speed === 'string') config?.update('speed', custom.speed)
  const controller = buildAppServerController(proc, {
    sessionId: options.hostedProcess.sessionId,
    workspaceId: options.workspaceId,
    cwd: options.cwd,
    command: meta.command ?? 'codex',
    config,
    reattachFrom: attached.value.info
  })

  return ok(controller.session)
}
