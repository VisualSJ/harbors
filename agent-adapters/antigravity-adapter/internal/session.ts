import {
  createHarborError,
  err,
  ok,
  type AgentConfigOption,
  type AgentEvent,
  type AgentStatus,
  type IStructuredAgentSession,
  type RequestId,
  type Result,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import {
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
  resetActiveMessageStreams
} from './parser.js'
import { writeFrame, type ManagedAntigravityProcess } from './process.js'

export async function createAntigravitySession(
  proc: ManagedAntigravityProcess,
  transport: AcpRpcTransport,
  handshake: AcpHandshakeResult,
  options: StructuredAgentSpawnOptions
): Promise<Result<IStructuredAgentSession>> {
  const { child } = proc
  const { acpSessionId, sessionNewResult } = handshake

  const emitter = createBufferedEventEmitter<AgentEvent>()
  const state = createAntigravityAcpState('turn-1', acpSessionId)
  let rpcIdCounter = 2
  let turnCounter = 0
  let currentStatus: AgentStatus = 'idle'
  let exitEmitted = false
  const initialConfigOptions = normalizeAcpConfigOptions(sessionNewResult)
  let latestConfigOptions: readonly AgentConfigOption[] = initialConfigOptions

  const emitEvent = (event: AgentEvent): void => {
    if (event.type === 'config.updated') {
      latestConfigOptions = event.options
    }
    if (event.type === 'session.status') {
      const normalized = normalizeStatusTransition(currentStatus, event.status, event.reason)
      if (normalized === null) {
        return
      }
      currentStatus = event.status
      emitter.emit(normalized)
      return
    }
    emitter.emit(event)
  }

  const handleExit = (code: number | null): void => {
    if (exitEmitted) return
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

  child.once('error', (runtimeErr) => {
    emitEvent({
      type: 'session.status',
      status: 'error',
      reason: runtimeErr.message
    })
    handleExit(null)
  })

  emitEvent({
    type: 'agent.detected',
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
    onExit: handleExit
  })

  if (options.resumeMode === 'load') {
    for (const ev of finalizeLoadedTurns(state)) {
      emitEvent(ev)
    }
  }

  if (proc.isExited()) {
    handleExit(proc.getExitCode())
  }

  const session: IStructuredAgentSession = {
    sessionId: options.sessionId,
    agentKind: 'antigravity',

    async sendTurn(
      content: string,
      turnOptions?: { readonly interrupt?: boolean }
    ): Promise<Result<void>> {
      if (proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Antigravity session has already exited'))
      }

      if (turnOptions?.interrupt && content.trim() === '') {
        return writeFrame(
          child,
          encodeAntigravityJsonRpcNotification('session/cancel', {
            sessionId: acpSessionId
          })
        )
      }

      if (turnOptions?.interrupt) {
        const cancelRes = await writeFrame(
          child,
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

      emitEvent({ type: 'turn.started', turnId, userPrompt: content })
      emitEvent({ type: 'session.status', status: 'running' })

      const frame = encodeAntigravityJsonRpcRequest(reqId, 'session/prompt', {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: content }]
      })
      const writeRes = await writeFrame(child, frame)
      if (!writeRes.ok) {
        state.pendingPromptTurns.delete(reqId)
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
      state.pendingPermissions.delete(requestId)

      const resultPayload =
        decision === 'allow'
          ? { outcome: { outcome: 'selected', optionId: pending.allowOptionId } }
          : { outcome: { outcome: 'cancelled' }, ...(reason !== undefined ? { reason } : {}) }

      const writeRes = await writeFrame(
        child,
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

    onEvent(listener: (event: AgentEvent) => void): () => void {
      return emitter.subscribe(listener)
    }
  }

  if (
    options.model !== undefined &&
    options.model.trim().length > 0 &&
    session.setConfigOption !== undefined
  ) {
    const modelOpt = initialConfigOptions.find((opt) => opt.id === 'model')
    if (modelOpt && modelOpt.currentValue !== options.model.trim()) {
      await session.setConfigOption('model', options.model.trim()).catch(() => {})
    }
  }

  if (options.initialPrompt !== undefined && options.initialPrompt.length > 0) {
    const turnRes = await session.sendTurn(options.initialPrompt)
    if (!turnRes.ok) {
      await session.stop()
      return turnRes
    }
  }

  return ok(session)
}
