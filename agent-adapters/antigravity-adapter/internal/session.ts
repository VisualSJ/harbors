import {
  createHarborError,
  err,
  ok,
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
  normalizeAcpConfigOptions,
  normalizeStatusTransition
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
  type PendingPermissionRequest
} from './parser.js'
import type { ManagedAntigravityProcess } from './process.js'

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
  readonly initialPrompt?: string
  readonly resumeMode?: 'resume' | 'load'
  readonly reattachFrom?: HostedProcessInfo
}

export async function createAntigravitySession(
  proc: ManagedAntigravityProcess,
  transport: AcpRpcTransport,
  handshake: AcpHandshakeResult,
  options: StructuredAgentSpawnOptions | AntigravitySessionInit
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
  const initialConfigOptions = normalizeAcpConfigOptions(sessionNewResult)
  let latestConfigOptions: readonly AgentConfigOption[] =
    Array.isArray(reattach?.meta.configOptions)
      ? (reattach!.meta.configOptions as readonly AgentConfigOption[])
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
  }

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
          promptCapabilities,
          turnCounter,
          status: currentStatus,
          pendingPromptTurns: serializePendingTurns(state.pendingPromptTurns)
        }
      },
      ackSeq
    )
  }

  const emitEvent = (event: AgentEvent): void => {
    if (event.type === 'config.updated') {
      latestConfigOptions = event.options
      syncMeta()
    }
    if (event.type === 'approval.requested' || event.type === 'turn.finished') {
      syncMeta()
    }
    if (event.type === 'session.status') {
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
    syncMeta()
  }

  transport.activateRuntime({
    onMessage: (parsed) => {
      const events = parseAntigravityAcpMessage(parsed, state)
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

      const attachments = turnOptions?.attachments ?? []
      if (turnOptions?.interrupt && !attachments.length && content.trim() === '') {
        return proc.write(
          encodeAntigravityJsonRpcNotification('session/cancel', {
            sessionId: acpSessionId
          })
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

      turnCounter += 1
      const turnId = `turn-${turnCounter}`
      state.turnId = turnId
      resetActiveMessageStreams(state)
      rpcIdCounter += 1
      const reqId = rpcIdCounter
      state.pendingPromptTurns.set(reqId, turnId)
      syncMeta()

      emitEvent({ type: 'turn.started', turnId, ...publicTurn(content, attachments) })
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
      emitEvent({
        type: 'session.status',
        status: decision === 'allow' ? 'running' : 'idle',
        ...(reason !== undefined ? { reason } : {})
      })
      return ok(undefined)
    },

    async setConfigOption(
      configId: string,
      value: string
    ): Promise<Result<readonly AgentConfigOption[]>> {
      if (proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Antigravity session has already exited'))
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
      if (updated.length > 0) {
        emitEvent({ type: 'config.updated', options: updated })
        return ok(updated)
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

  if (
    !reattach &&
    options.model !== undefined &&
    options.model.trim().length > 0 &&
    session.setConfigOption !== undefined
  ) {
    const modelOpt = initialConfigOptions.find((opt) => opt.id === 'model')
    if (modelOpt && modelOpt.currentValue !== options.model.trim()) {
      await session.setConfigOption('model', options.model.trim()).catch(() => {})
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
