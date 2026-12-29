import { StringDecoder } from 'node:string_decoder'
import {
  createHarborError,
  isSubagentUpdates,
  isValidWorkerNotice,
  ok,
  sanitizeTurnStartedAttachments,
  type AdapterHostContext,
  type AdapterSafetyCapabilities,
  type AgentAdapterManifest,
  type AgentEvent,
  type AgentKind,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type PermissionTier,
  type RequestId,
  type Result,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'

const VALID_PERMISSION_TIERS = new Set<PermissionTier>([
  'plan',
  'default',
  'accept-edits',
  'auto',
  'bypass'
])

const KNOWN_AGENT_STATUSES = new Set([
  'idle',
  'dormant',
  'running',
  'waiting_approval',
  'waiting_input',
  'error',
  'exited'
])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function createJsonlLineReader(
  onLine: (parsed: unknown) => void,
  onParseError?: (rawLine: string, error: unknown) => void
): ((chunk: Buffer | string) => void) & { flush(): void } {
  const decoder = new StringDecoder('utf8')
  let buffer = ''

  const processLine = (raw: string): void => {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return
    try {
      const parsed: unknown = JSON.parse(trimmed)
      onLine(parsed)
    } catch (cause) {
      onParseError?.(trimmed, cause)
    }
  }

  const reader = ((chunk: Buffer | string): void => {
    if (!chunk || chunk.length === 0) return
    buffer += typeof chunk === 'string' ? decoder.end() + chunk : decoder.write(chunk)
    let idx = buffer.indexOf('\n')
    while (idx !== -1) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      processLine(line)
      idx = buffer.indexOf('\n')
    }
  }) as ((chunk: Buffer | string) => void) & { flush(): void }

  reader.flush = (): void => {
    buffer += decoder.end()
    if (buffer.length > 0) {
      const remaining = buffer
      buffer = ''
      processLine(remaining)
    }
  }

  return reader
}

export function createAdapterHostContext(input: {
  readonly apiVersion: string
  readonly harborVersion: string
  readonly pluginDir: string
  readonly dataDir: string
  readonly pluginId: string
  readonly onLog?: (level: 'info' | 'warn' | 'error', pluginId: string, message: string) => void
}): AdapterHostContext {
  const emitLog =
    input.onLog ??
    ((level, pluginId, message) => {
      if (level === 'error' || level === 'warn') {
        process.stderr.write(`[harbor-plugin:${pluginId}] ${level}: ${message}\n`)
      }
    })

  return {
    apiVersion: input.apiVersion,
    harborVersion: input.harborVersion,
    pluginDir: input.pluginDir,
    dataDir: input.dataDir,
    createJsonlLineReader,
    logger: {
      info: (msg: string) => emitLog('info', input.pluginId, String(msg)),
      warn: (msg: string) => emitLog('warn', input.pluginId, String(msg)),
      error: (msg: string) => emitLog('error', input.pluginId, String(msg))
    }
  }
}

/**
 * Normalizes and sanitizes AgentEvent payloads emitted by external plugins so
 * unknown future fields or malformed objects degrade gracefully to a session
 * error event instead of crashing event-bridge or the daemon.
 */
export function sanitizePluginAgentEvent(
  raw: unknown,
  fallbackTurnId: string,
  agentKind: AgentKind
): AgentEvent {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return {
      type: 'session.status',
      status: 'error',
      reason: `Plugin "${agentKind}" emitted a non-object or untyped event`
    }
  }

  switch (raw.type) {
    case 'assistant.delta': {
      const delta = typeof raw.text === 'string' ? raw.text : typeof raw.delta === 'string' ? raw.delta : ''
      const turnId = typeof raw.turnId === 'string' && raw.turnId.length > 0 ? raw.turnId : fallbackTurnId
      const messageId =
        typeof raw.messageId === 'string' && raw.messageId.length > 0 ? raw.messageId : `${turnId}-msg`
      return { type: 'message.delta', turnId, messageId, role: 'assistant', delta }
    }
    case 'reasoning.delta': {
      const turnId = typeof raw.turnId === 'string' && raw.turnId.length > 0 ? raw.turnId : fallbackTurnId
      const messageId =
        typeof raw.messageId === 'string' && raw.messageId.length > 0
          ? raw.messageId
          : `${turnId}-thinking`
      const delta = typeof raw.delta === 'string' ? raw.delta : typeof raw.text === 'string' ? raw.text : ''
      return { type: 'message.delta', turnId, messageId, role: 'thinking', delta }
    }
    case 'message.delta': {
      const turnId = typeof raw.turnId === 'string' && raw.turnId.length > 0 ? raw.turnId : fallbackTurnId
      const role: 'assistant' | 'thinking' | 'system' =
        raw.role === 'thinking' || raw.role === 'system' ? raw.role : 'assistant'
      const messageId =
        typeof raw.messageId === 'string' && raw.messageId.length > 0
          ? raw.messageId
          : `${turnId}-${role}`
      const delta = typeof raw.delta === 'string' ? raw.delta : typeof raw.text === 'string' ? raw.text : ''
      return { type: 'message.delta', turnId, messageId, role, delta }
    }
    case 'turn.started': {
      const turnId =
        typeof raw.turnId === 'string' && raw.turnId.trim().length > 0
          ? raw.turnId.trim()
          : fallbackTurnId
      const sanitizedAttachments =
        raw.attachments !== undefined ? sanitizeTurnStartedAttachments(raw.attachments) : undefined
      return {
        type: 'turn.started',
        turnId,
        ...(typeof raw.clientMessageId === 'string' && raw.clientMessageId.trim().length > 0
          ? { clientMessageId: raw.clientMessageId.trim() }
          : {}),
        ...(typeof raw.userPrompt === 'string' ? { userPrompt: raw.userPrompt } : {}),
        ...(sanitizedAttachments ? { attachments: sanitizedAttachments } : {}),
        ...(isValidWorkerNotice(raw.workerNotice) ? { workerNotice: raw.workerNotice } : {}),
        ...(typeof raw.decisionMessage === 'string' ? { decisionMessage: raw.decisionMessage } : {}),
        ...(Array.isArray(raw.decisionScope)
          ? { decisionScope: raw.decisionScope.filter((x): x is string => typeof x === 'string') }
          : {})
      }
    }
    case 'turn.finished': {
      const turnId = typeof raw.turnId === 'string' && raw.turnId.length > 0 ? raw.turnId : fallbackTurnId
      const outcome =
        raw.outcome === 'failed' || raw.outcome === 'interrupted' ? raw.outcome : 'completed'
      return {
        type: 'turn.finished',
        turnId,
        outcome,
        ...(typeof raw.errorMessage === 'string' ? { errorMessage: raw.errorMessage } : {}),
        ...(typeof raw.suggestedPrompt === 'string' ? { suggestedPrompt: raw.suggestedPrompt } : {}),
        ...(isRecord(raw.usage) &&
        typeof raw.usage.inputTokens === 'number' &&
        typeof raw.usage.outputTokens === 'number'
          ? {
              usage: {
                inputTokens: raw.usage.inputTokens,
                outputTokens: raw.usage.outputTokens,
                ...(typeof raw.usage.cacheReadTokens === 'number'
                  ? { cacheReadTokens: raw.usage.cacheReadTokens }
                  : {})
              }
            }
          : {})
      }
    }
    case 'session.status': {
      const status =
        typeof raw.status === 'string' && KNOWN_AGENT_STATUSES.has(raw.status)
          ? (raw.status as Extract<AgentEvent, { type: 'session.status' }>['status'])
          : 'error'
      return {
        type: 'session.status',
        status,
        ...(typeof raw.reason === 'string'
          ? { reason: raw.reason }
          : !KNOWN_AGENT_STATUSES.has(String(raw.status))
            ? { reason: `Unknown status "${String(raw.status)}" from plugin "${agentKind}"` }
            : {})
      }
    }
    case 'tool.started': {
      if (typeof raw.toolCallId !== 'string' || typeof raw.toolName !== 'string') {
        return {
          type: 'session.status',
          status: 'error',
          reason: `Malformed tool.started event from plugin "${agentKind}"`
        }
      }
      const turnId = typeof raw.turnId === 'string' && raw.turnId.length > 0 ? raw.turnId : fallbackTurnId
      return {
        type: 'tool.started',
        turnId,
        toolCallId: raw.toolCallId,
        toolName: raw.toolName,
        ...(typeof raw.toolKind === 'string' ? { toolKind: raw.toolKind } : {}),
        input: raw.input ?? raw.inputSummary ?? {}
      }
    }
    case 'tool.finished': {
      if (typeof raw.toolCallId !== 'string') {
        return {
          type: 'session.status',
          status: 'error',
          reason: `Malformed tool.finished event from plugin "${agentKind}"`
        }
      }
      const turnId = typeof raw.turnId === 'string' && raw.turnId.length > 0 ? raw.turnId : fallbackTurnId
      return {
        type: 'tool.finished',
        turnId,
        toolCallId: raw.toolCallId,
        ok: raw.ok !== false,
        ...(isSubagentUpdates(raw.subagents) ? { subagents: raw.subagents } : {}),
        outputSummary: typeof raw.outputSummary === 'string' ? raw.outputSummary : '',
        ...(typeof raw.durationMs === 'number' ? { durationMs: raw.durationMs } : {})
      }
    }
    case 'approval.requested': {
      if (typeof raw.requestId !== 'string' || !raw.requestId) {
        return {
          type: 'session.status',
          status: 'error',
          reason: `Malformed approval.requested event from plugin "${agentKind}"`
        }
      }
      const turnId = typeof raw.turnId === 'string' && raw.turnId.length > 0 ? raw.turnId : fallbackTurnId
      return {
        type: 'approval.requested',
        turnId,
        requestId: raw.requestId,
        action: typeof raw.action === 'string' ? raw.action : 'tool',
        title: typeof raw.title === 'string' ? raw.title : raw.requestId,
        detail: raw.detail ?? raw.details ?? {}
      }
    }
    case 'approval.resolved': {
      if (typeof raw.requestId !== 'string' || (raw.decision !== 'allow' && raw.decision !== 'deny')) {
        return {
          type: 'session.status',
          status: 'error',
          reason: `Malformed approval.resolved event from plugin "${agentKind}"`
        }
      }
      const resolvedBy =
        raw.resolvedBy === 'policy' || raw.resolvedBy === 'timeout' ? raw.resolvedBy : 'user'
      return {
        type: 'approval.resolved',
        requestId: raw.requestId,
        decision: raw.decision,
        resolvedBy
      }
    }
    case 'agent.detected': {
      return {
        type: 'agent.detected',
        agentKind: typeof raw.agentKind === 'string' && raw.agentKind ? raw.agentKind : agentKind,
        mode: raw.mode === 'pty' ? 'pty' : 'structured',
        confidence: typeof raw.confidence === 'number' ? raw.confidence : 1,
        detectedBy:
          raw.detectedBy === 'process' || raw.detectedBy === 'hook' ? raw.detectedBy : 'adapter',
        ...(isRecord(raw.attachmentCapabilities)
          ? {
              attachmentCapabilities: {
                images: Boolean(raw.attachmentCapabilities.images),
                files: Boolean(raw.attachmentCapabilities.files)
              }
            }
          : {})
      }
    }
    case 'agent.session_bound': {
      if (typeof raw.externalSessionId !== 'string' || !raw.externalSessionId) {
        return {
          type: 'session.status',
          status: 'error',
          reason: `Malformed agent.session_bound event from plugin "${agentKind}"`
        }
      }
      return {
        type: 'agent.session_bound',
        externalSessionId: raw.externalSessionId,
        resumable: raw.resumable !== false,
        ...(typeof raw.title === 'string' ? { title: raw.title } : {})
      }
    }
    case 'agent.exited': {
      return {
        type: 'agent.exited',
        agentKind: typeof raw.agentKind === 'string' && raw.agentKind ? raw.agentKind : agentKind,
        exitCode: typeof raw.exitCode === 'number' ? raw.exitCode : null,
        confirmed: raw.confirmed !== false
      }
    }
    case 'config.updated': {
      return {
        type: 'config.updated',
        options: Array.isArray(raw.options) ? raw.options : []
      }
    }
    case 'commands.updated': {
      return {
        type: 'commands.updated',
        commands: Array.isArray(raw.commands) ? raw.commands : []
      }
    }
    case 'quota.updated': {
      if (!isRecord(raw.snapshot)) {
        return {
          type: 'session.status',
          status: 'error',
          reason: `Malformed quota.updated event from plugin "${agentKind}"`
        }
      }
      return {
        type: 'quota.updated',
        snapshot: raw.snapshot as unknown as Extract<AgentEvent, { type: 'quota.updated' }>['snapshot'],
        ...(typeof raw.mergeWindows === 'boolean' ? { mergeWindows: raw.mergeWindows } : {})
      }
    }
    default: {
      return {
        type: 'session.status',
        status: 'error',
        reason: `Unsupported event type "${raw.type}" emitted by plugin "${agentKind}"`
      }
    }
  }
}

interface RawPluginSessionLike {
  readonly sessionId?: string
  readonly agentKind?: AgentKind
  readonly safetyCapabilities?: AdapterSafetyCapabilities
  sendTurn(
    content: string,
    options?: Parameters<IStructuredAgentSession['sendTurn']>[1]
  ): Promise<Result<void>>
  resolveApproval?(
    requestId: RequestId,
    decision: 'allow' | 'deny',
    reason?: string
  ): Promise<Result<void>>
  approve?(
    requestId: RequestId,
    decision: 'allow' | 'deny',
    reason?: string
  ): Promise<Result<void>>
  setConfigOption?: IStructuredAgentSession['setConfigOption']
  stop?(): Promise<Result<void>> | void
  dispose?(): Promise<Result<void>> | void
  detach?(): Promise<void>
  onEvent?(listener: (event: unknown) => void): () => void
}

export function wrapSanitizedPluginSession(
  rawSession: RawPluginSessionLike,
  sessionId: string,
  manifest: AgentAdapterManifest,
  earlyCallbackEvents?: {
    subscribe(listener: (event: AgentEvent) => void): () => void
    setCurrentTurn(turnId: string): void
  }
): IStructuredAgentSession {
  let turnCounter = 0
  let currentTurnId = `${manifest.kind}-turn-1`
  let sendingTurn = false
  let pendingTurnStart: Extract<AgentEvent, { type: 'turn.started' }> | null = null
  let synthesizedTurnId: string | null = null
  let pluginTurnAlias: { readonly from: string; readonly to: string } | null = null
  const activeListeners = new Set<(event: AgentEvent) => void>()
  const preSubscribeBuffer: AgentEvent[] = []

  const broadcast = (event: AgentEvent): void => {
    if (activeListeners.size === 0) {
      preSubscribeBuffer.push(event)
      return
    }
    for (const listener of activeListeners) {
      listener(event)
    }
  }

  const nextTurnId = (): string => {
    turnCounter += 1
    currentTurnId = `${manifest.kind}-turn-${turnCounter}`
    earlyCallbackEvents?.setCurrentTurn(currentTurnId)
    return currentTurnId
  }

  const forwardSanitized = (rawOrSanitized: unknown, alreadySanitized: boolean): void => {
    let ev: AgentEvent = alreadySanitized
      ? (rawOrSanitized as AgentEvent)
      : sanitizePluginAgentEvent(rawOrSanitized, currentTurnId, manifest.kind)

    if (pluginTurnAlias && 'turnId' in ev && ev.turnId === pluginTurnAlias.from) {
      ev = { ...ev, turnId: pluginTurnAlias.to }
    }

    if (ev.type === 'turn.started') {
      if (synthesizedTurnId) {
        if (ev.turnId !== synthesizedTurnId) {
          pluginTurnAlias = { from: ev.turnId, to: synthesizedTurnId }
        }
        currentTurnId = synthesizedTurnId
        earlyCallbackEvents?.setCurrentTurn(currentTurnId)
        synthesizedTurnId = null
        return
      }
      if (pendingTurnStart) {
        const mergedClientMessageId = pendingTurnStart.clientMessageId ?? ev.clientMessageId
        const mergedUserPrompt =
          ev.userPrompt !== undefined && ev.userPrompt.length > 0
            ? ev.userPrompt
            : pendingTurnStart.userPrompt
        const mergedAttachments = pendingTurnStart.attachments ?? ev.attachments
        const {
          clientMessageId: _prevCid,
          userPrompt: _prevPrompt,
          attachments: _prevAttachments,
          ...restEv
        } = ev
        ev = {
          ...restEv,
          ...(mergedClientMessageId ? { clientMessageId: mergedClientMessageId } : {}),
          ...(mergedUserPrompt !== undefined ? { userPrompt: mergedUserPrompt } : {}),
          ...(mergedAttachments ? { attachments: mergedAttachments } : {})
        }
        pendingTurnStart = null
      }
      currentTurnId = ev.turnId
      earlyCallbackEvents?.setCurrentTurn(currentTurnId)
      broadcast(ev)
      return
    }

    if (
      pendingTurnStart &&
      (ev.type === 'message.delta' ||
        ev.type === 'tool.started' ||
        ev.type === 'tool.finished' ||
        ev.type === 'approval.requested' ||
        ev.type === 'turn.finished')
    ) {
      const fallback = pendingTurnStart
      pendingTurnStart = null
      synthesizedTurnId = fallback.turnId
      if ('turnId' in ev && ev.turnId && ev.turnId !== fallback.turnId) {
        pluginTurnAlias = { from: ev.turnId, to: fallback.turnId }
        ev = { ...ev, turnId: fallback.turnId }
      }
      broadcast(fallback)
    }

    if (ev.type === 'turn.finished') {
      synthesizedTurnId = null
      pluginTurnAlias = null
    }
    broadcast(ev)
  }

  let rawBound = false
  let unsubRaw: (() => void) | undefined
  let unsubEarly: (() => void) | undefined
  const ensureBound = (): void => {
    if (rawBound) return
    rawBound = true
    if (typeof rawSession.onEvent === 'function') {
      unsubRaw = rawSession.onEvent((rawEvt) => forwardSanitized(rawEvt, false))
    }
    if (earlyCallbackEvents) {
      unsubEarly = earlyCallbackEvents.subscribe((sanitizedEvt) =>
        forwardSanitized(sanitizedEvt, true)
      )
    }
  }

  const sessionSafety = normalizeSafetyCapabilities(rawSession.safetyCapabilities)

  return {
    sessionId: rawSession.sessionId ?? sessionId,
    agentKind: rawSession.agentKind ?? manifest.kind,
    ...(sessionSafety ? { safetyCapabilities: sessionSafety } : {}),
    async sendTurn(content, options) {
      const isStopOnly = Boolean(
        options?.interrupt && !content.trim() && !(options.attachments && options.attachments.length > 0)
      )
      if (!options?.interrupt && sendingTurn) {
        return {
          ok: false,
          error: createHarborError('CONFLICT', `Plugin "${manifest.kind}" is already sending a turn`)
        }
      }
      if (isStopOnly) {
        return rawSession.sendTurn(content, options)
      }
      ensureBound()
      sendingTurn = true
      const turnId = nextTurnId()
      synthesizedTurnId = null
      pluginTurnAlias = null
      const cleanOptionAttachments = options?.attachments?.length
        ? sanitizeTurnStartedAttachments(options.attachments)
        : undefined
      pendingTurnStart = {
        type: 'turn.started',
        turnId,
        userPrompt: content,
        ...(cleanOptionAttachments ? { attachments: cleanOptionAttachments } : {}),
        ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {})
      }
      try {
        const res = await rawSession.sendTurn(content, options)
        if (!res.ok) {
          if (pendingTurnStart?.turnId === turnId) {
            pendingTurnStart = null
          }
          return res
        }
        if (pendingTurnStart?.turnId === turnId) {
          const fallback = pendingTurnStart
          pendingTurnStart = null
          synthesizedTurnId = fallback.turnId
          broadcast(fallback)
        }
        return res
      } finally {
        sendingTurn = false
      }
    },
    async resolveApproval(requestId, decision, reason) {
      if (typeof rawSession.resolveApproval === 'function') {
        return rawSession.resolveApproval(requestId, decision, reason)
      }
      if (typeof rawSession.approve === 'function') {
        return rawSession.approve(requestId, decision, reason)
      }
      return ok(undefined)
    },
    setConfigOption:
      typeof rawSession.setConfigOption === 'function'
        ? (configId, value) => rawSession.setConfigOption!(configId, value)
        : undefined,
    async stop() {
      if (typeof rawSession.stop === 'function') {
        const res = await rawSession.stop()
        return res ?? ok(undefined)
      }
      if (typeof rawSession.dispose === 'function') {
        const res = await rawSession.dispose()
        return res ?? ok(undefined)
      }
      return ok(undefined)
    },
    detach:
      typeof rawSession.detach === 'function' ? () => rawSession.detach!() : undefined,
    onEvent(listener) {
      activeListeners.add(listener)
      ensureBound()
      if (preSubscribeBuffer.length > 0) {
        for (const buffered of preSubscribeBuffer.splice(0, preSubscribeBuffer.length)) {
          listener(buffered)
        }
      }
      return () => {
        activeListeners.delete(listener)
        if (activeListeners.size === 0 && rawBound) {
          unsubRaw?.()
          unsubEarly?.()
          unsubRaw = undefined
          unsubEarly = undefined
          rawBound = false
        }
      }
    }
  }
}

function normalizeSafetyCapabilities(raw: unknown): AdapterSafetyCapabilities | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.supportedModes)) return undefined
  const seen = new Set<PermissionTier>()
  const supportedModes: PermissionTier[] = []
  for (const mode of raw.supportedModes) {
    if (typeof mode === 'string' && VALID_PERMISSION_TIERS.has(mode as PermissionTier)) {
      const tier = mode as PermissionTier
      if (!seen.has(tier)) {
        seen.add(tier)
        supportedModes.push(tier)
      }
    }
  }
  return {
    enforce: Boolean(raw.enforce),
    supportedModes
  }
}

export function wrapCustomPluginAdapter(
  manifest: AgentAdapterManifest,
  rawAdapter: Record<string, unknown>
): IAgentAdapter {
  const supportsStructured =
    typeof rawAdapter.supportsStructured === 'boolean'
      ? rawAdapter.supportsStructured
      : manifest.supportsStructured

  const rawSpeedLevels = rawAdapter.speedLevels ?? manifest.speedLevels
  const rawEffortLevels = Array.isArray(rawAdapter.effortLevels)
    ? rawAdapter.effortLevels
    : manifest.effortLevels
  const effortLevels = Array.isArray(rawEffortLevels)
    ? rawEffortLevels
        .slice(0, 16)
        .filter((item): item is string => typeof item === 'string' && /^[a-z_]{1,32}$/.test(item))
    : undefined

  const finalManifest: AgentAdapterManifest = {
    ...manifest,
    ...(effortLevels?.length ? { effortLevels } : {}),
    supportsStructured,
    source: 'plugin'
  }
  const safetyCapabilities = normalizeSafetyCapabilities(rawAdapter.safetyCapabilities)
  const modelsOnDemand =
    typeof rawAdapter.modelsOnDemand === 'boolean' ? rawAdapter.modelsOnDemand : undefined
  const supportsSystemContext =
    typeof rawAdapter.supportsSystemContext === 'boolean'
      ? rawAdapter.supportsSystemContext
      : undefined
  const resumeWithLaunchConfig =
    typeof rawAdapter.resumeWithLaunchConfig === 'boolean'
      ? rawAdapter.resumeWithLaunchConfig
      : undefined
  const nativeLaunchModes = supportsStructured && Array.isArray(rawAdapter.nativeLaunchModes)
    ? rawAdapter.nativeLaunchModes.slice(0, 64).flatMap((item: unknown) => {
        if (!isRecord(item) || typeof item.value !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(item.value) ||
          typeof item.name !== 'string' || !item.name.trim() || item.name.length > 256 ||
          item.disabled === true) return []
        return [{ value: item.value, name: item.name,
          ...(typeof item.description === 'string' && item.description.length <= 1024
            ? { description: item.description } : {}) }]
      })
    : []

  return {
    kind: finalManifest.kind,
    supportsStructured,
    manifest: finalManifest,
    ...(Array.isArray(rawSpeedLevels) ? {
      speedLevels: rawSpeedLevels.slice(0, 16).filter(
        (v): v is string => typeof v === 'string' && /^[a-z_]{1,32}$/.test(v)
      )
    } : {}),
    ...(effortLevels?.length ? { effortLevels } : {}),
    ...(safetyCapabilities ? { safetyCapabilities } : {}),
    ...(modelsOnDemand !== undefined ? { modelsOnDemand } : {}),
    ...(supportsSystemContext !== undefined ? { supportsSystemContext } : {}),
    ...(resumeWithLaunchConfig !== undefined ? { resumeWithLaunchConfig } : {}),
    ...(nativeLaunchModes.length ? { nativeLaunchModes } : {}),
    listModels:
      typeof rawAdapter.listModels === 'function'
        ? (discover) => (rawAdapter.listModels as NonNullable<IAgentAdapter['listModels']>)(discover)
        : undefined,
    resolveBinary:
      typeof rawAdapter.resolveBinary === 'function'
        ? (env) => (rawAdapter.resolveBinary as NonNullable<IAgentAdapter['resolveBinary']>)(env)
        : undefined,
    getQuota:
      typeof rawAdapter.getQuota === 'function'
        ? (options) => (rawAdapter.getQuota as NonNullable<IAgentAdapter['getQuota']>)(options)
        : undefined,
    listExternalSessions:
      typeof rawAdapter.listExternalSessions === 'function'
        ? (options) =>
            (rawAdapter.listExternalSessions as NonNullable<IAgentAdapter['listExternalSessions']>)(
              options
            )
        : undefined,
    dispose:
      typeof rawAdapter.dispose === 'function'
        ? () => (rawAdapter.dispose as NonNullable<IAgentAdapter['dispose']>)()
        : undefined,
    attachStructured:
      typeof rawAdapter.attachStructured === 'function'
        ? async (options) => {
            const res = await (
              rawAdapter.attachStructured as NonNullable<IAgentAdapter['attachStructured']>
            )(options)
            if (!res.ok) return res
            return ok(
              wrapSanitizedPluginSession(
                res.value as unknown as RawPluginSessionLike,
                options.hostedProcess.sessionId,
                finalManifest
              )
            )
          }
        : undefined,
    async spawnStructured(options: StructuredAgentSpawnOptions): Promise<Result<IStructuredAgentSession>> {
      if (!supportsStructured || typeof rawAdapter.spawnStructured !== 'function') {
        return {
          ok: false,
          error: createHarborError(
            'UNAVAILABLE',
            `Agent adapter "${finalManifest.kind}" does not support structured mode; use PTY mode.`
          )
        }
      }

      const buffered: AgentEvent[] = []
      const listeners = new Set<(event: AgentEvent) => void>()
      let currentTurnId = `${finalManifest.kind}-turn-1`

      const callbackChannel = {
        setCurrentTurn(turnId: string) {
          currentTurnId = turnId
        },
        subscribe(listener: (event: AgentEvent) => void) {
          listeners.add(listener)
          if (buffered.length > 0) {
            for (const ev of buffered.splice(0, buffered.length)) {
              listener(ev)
            }
          }
          return () => {
            listeners.delete(listener)
          }
        }
      }

      const onEvent = (rawEvt: unknown): void => {
        const sanitized = sanitizePluginAgentEvent(rawEvt, currentTurnId, finalManifest.kind)
        if (sanitized.type === 'turn.started') {
          currentTurnId = sanitized.turnId
        }
        if (listeners.size === 0) {
          buffered.push(sanitized)
        } else {
          for (const listener of listeners) listener(sanitized)
        }
      }

      const spawnArg = {
        ...options,
        defaultCommand: finalManifest.defaultCommand,
        defaultArgs: finalManifest.defaultArgs ?? [],
        onEvent
      }

      const res = await (
        rawAdapter.spawnStructured as (
          opts: typeof spawnArg
        ) => Promise<Result<RawPluginSessionLike>>
      )(spawnArg)
      if (!res.ok) return res
      return ok(wrapSanitizedPluginSession(res.value, options.sessionId, finalManifest, callbackChannel))
    }
  }
}
