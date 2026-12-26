import {
  createHarborError,
  enginePermissionChoices,
  err,
  normalizePermissionTier,
  ok,
  type AgentConfigChoice,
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
  type StructuredAgentSpawnOptions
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
  spawnPipeProcess,
  wrapHostedPipeProcess,
  writeTurn,
  type ManagedPipeProcess,
  type PipeDataChunk
} from '../../../../event-normalizer/index.js'
import { createClaudeParserState, parseClaudeStreamMessage } from '../modern-stream/parser.js'

const EXIT_STDIO_DRAIN_MS = 250
const MAX_STARTUP_STDERR_BYTES = 4096
const CLI_DEFAULT = 'cli-default'
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const CLAUDE_MODE_CHOICES = enginePermissionChoices('claude')

function toLegacyClaudeNativeMode(tier: PermissionTier): string {
  switch (tier) {
    case 'plan':
      return 'plan'
    case 'default':
      return 'default'
    case 'accept-edits':
      return 'acceptEdits'
    case 'auto':
      return 'auto'
    case 'bypass':
      return 'bypassPermissions'
  }
}

export function buildLegacyClaudeArgs(options: StructuredAgentSpawnOptions): readonly string[] {
  if (options.argsOverride !== undefined) {
    return options.argsOverride
  }
  // Legacy `<1.0.0` Claude CLI does NOT support `--effort`; omit `--effort` to prevent startup crash.
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose'
  ]
  const cleanModel =
    options.model && options.model !== CLI_DEFAULT ? options.model.trim() : undefined

  if (options.replyOnly) {
    args.push('--tools', '', '--strict-mcp-config', '--no-session-persistence')
    if (cleanModel) args.push('--model', cleanModel)
    args.push('--permission-mode', 'plan')
    return args
  }
  if (options.systemContext) {
    args.push('--append-system-prompt', options.systemContext)
  }
  if (options.resumeExternalSessionId && options.resumeExternalSessionId.trim().length > 0) {
    args.push('--resume', options.resumeExternalSessionId.trim())
  }
  if (cleanModel) {
    args.push('--model', cleanModel)
  }
  switch (options.safetyMode) {
    case 'plan':
      args.push('--permission-mode', 'plan')
      break
    case 'accept-edits':
      args.push('--permission-mode', 'acceptEdits')
      break
    case 'auto':
      args.push('--permission-mode', 'auto')
      break
    case 'bypass':
      args.push('--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions')
      break
    case 'default':
    case undefined:
      break
  }
  if (options.attachmentDir) args.push('--add-dir', options.attachmentDir)
  return args
}

function buildLegacyClaudeConfigOptions(
  mode: PermissionTier,
  model?: string
): readonly AgentConfigOption[] {
  const activeModel =
    model && model.trim() && model !== CLI_DEFAULT ? model.trim() : CLI_DEFAULT
  const baseModels: AgentConfigChoice[] = [
    { value: CLI_DEFAULT, name: 'CLI default' },
    { value: 'sonnet', name: 'sonnet' },
    { value: 'opus', name: 'opus' },
    { value: 'haiku', name: 'haiku' }
  ]
  if (!baseModels.some((c) => c.value === activeModel)) {
    baseModels.push({ value: activeModel, name: activeModel })
  }
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: CLAUDE_MODE_CHOICES
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: activeModel,
      options: baseModels
    }
  ]
}

function writeJsonLine(proc: ManagedPipeProcess, payload: unknown): Promise<Result<void>> {
  return proc.write(`${JSON.stringify(payload)}\n`)
}

async function waitForLegacyStartup(proc: ManagedPipeProcess, fallbackTimeoutMs: number) {
  const startupStderr = createBoundedOutputCollector(MAX_STARTUP_STDERR_BYTES)
  const bufferedStdout: PipeDataChunk[] = []
  let sawStdout = false
  let closed = proc.isExited()
  let exitCode: number | null = proc.getExitCode()
  let exitSignal: string | null = proc.getExitSignal()
  let notify: (() => void) | null = null
  let finishDrain: (() => void) | undefined
  let drainTimer: ReturnType<typeof setTimeout> | null = null

  const unsubOut = proc.onStdout((c) => {
    bufferedStdout.push(c)
    if (!sawStdout && c.data.byteLength > 0) {
      sawStdout = true
      notify?.()
    }
  })
  const unsubErr = proc.onStderr((c) => startupStderr.push(c.data))
  const unsubClose = proc.onClose((code, sig) => {
    if (drainTimer) clearTimeout(drainTimer)
    finishDrain?.()
    closed = true
    exitCode = code
    exitSignal = sig
    notify?.()
  })
  const cleanup = () => {
    if (drainTimer) clearTimeout(drainTimer)
    unsubOut()
    unsubErr()
    unsubClose()
  }

  const ready = await proc.waitForSpawn()
  if (!ready.ok) {
    cleanup()
    return ready
  }
  if (!closed && !sawStdout) {
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(t)
        notify = null
        resolve()
      }
      notify = done
      const t = setTimeout(done, fallbackTimeoutMs)
      t.unref()
      if (closed || sawStdout) done()
    })
  }
  if (proc.isExited() && !closed) {
    await new Promise<void>((resolve) => {
      finishDrain = resolve
      drainTimer = setTimeout(() => {
        closed = true
        resolve()
      }, EXIT_STDIO_DRAIN_MS)
      drainTimer.unref()
    })
  }
  cleanup()
  return ok({
    exited: closed,
    exitCode,
    exitSignal,
    bufferedStdout,
    bufferedStderr: startupStderr.toTrimmedString()
  })
}

function createLegacyClaudeSession(
  proc: ManagedPipeProcess,
  sessionId: SessionId,
  options: {
    readonly initialSafetyMode?: PermissionTier
    readonly initialModel?: string
    readonly replyOnly?: boolean
    readonly resumeExternalSessionId?: string
    readonly bufferedStdout?: readonly PipeDataChunk[]
    readonly bufferedStderr?: string
    readonly reattachFrom?: HostedProcessInfo
  }
): IStructuredAgentSession {
  const reattach = options.reattachFrom
  const replyOnly = options.replyOnly === true
  const custom = asRecord(reattach?.meta.custom)
  const emitter = createBufferedEventEmitter<AgentEvent>()
  const parserState = createClaudeParserState(reattach?.meta.turnId ?? 'turn-1')
  let turnCounter = typeof custom?.turnCounter === 'number' ? custom.turnCounter : 0
  let externalSessionId: string | null =
    reattach?.meta.externalSessionId ?? options.resumeExternalSessionId?.trim() ?? null
  let currentStatus: AgentStatus =
    typeof custom?.status === 'string' ? (custom.status as AgentStatus) : 'idle'
  let currentMode: PermissionTier = options.initialSafetyMode ?? 'default'
  let currentModel: string | undefined =
    options.initialModel ?? (typeof custom?.model === 'string' ? custom.model : undefined)
  const pendingApprovalIds = new Set<RequestId>(
    Object.keys(reattach?.meta.pendingApprovals ?? {})
  )
  let exited = false
  let sendingTurn = false
  let statusEpoch = 0

  const syncMeta = (ackSeq?: number): void => {
    const approvalsObj: Record<string, true> = {}
    for (const id of pendingApprovalIds) approvalsObj[id] = true
    proc.updateMeta(
      {
        kind: 'pipe',
        agentKind: 'claude',
        externalSessionId,
        turnId: parserState.turnId,
        pendingApprovals: approvalsObj,
        configOptions: buildLegacyClaudeConfigOptions(currentMode, currentModel),
        custom: {
          driver: 'legacy-stream',
          turnCounter,
          status: currentStatus,
          ...(currentModel ? { model: currentModel } : {})
        }
      },
      ackSeq
    )
  }

  const emitEvent = (event: AgentEvent): void => {
    if (event.type === 'agent.session_bound') {
      externalSessionId = event.externalSessionId
      syncMeta()
    }
    if (event.type === 'approval.requested') {
      statusEpoch += 1
      pendingApprovalIds.add(event.requestId)
      syncMeta()
    }
    if (event.type === 'approval.resolved') {
      pendingApprovalIds.delete(event.requestId)
      syncMeta()
    }
    if (event.type === 'turn.finished') {
      statusEpoch += 1
      pendingApprovalIds.clear()
      syncMeta()
    }
    if (event.type === 'agent.exited') statusEpoch += 1
    if (event.type === 'session.status') {
      statusEpoch += 1
      const normalized = normalizeStatusTransition(currentStatus, event.status, event.reason)
      if (!normalized) return
      currentStatus = event.status
      syncMeta()
      emitter.emit(normalized)
      return
    }
    emitter.emit(event)
  }

  const lineParser = createLineParser(
    (parsed) => {
      if (replyOnly) {
        const rec = asRecord(parsed)
        if (rec?.type === 'control_request') {
          const reqId = asString(rec.request_id)
          if (reqId) {
            void writeJsonLine(proc, {
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: reqId,
                response: { behavior: 'deny', message: 'Tools are disabled in replyOnly mode' }
              }
            })
          }
          emitEvent({
            type: 'turn.finished',
            turnId: parserState.turnId,
            outcome: 'failed',
            errorMessage: 'Tool or permission request is forbidden in replyOnly mode'
          })
          void proc.terminate(true)
          return
        }
      }
      const events = parseClaudeStreamMessage(parsed, parserState)
      if (!replyOnly && currentMode === 'bypass') {
        const approvalEv = events.find(
          (ev): ev is Extract<AgentEvent, { type: 'approval.requested' }> =>
            ev.type === 'approval.requested'
        )
        if (approvalEv) {
          void writeJsonLine(proc, {
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: approvalEv.requestId,
              response: { behavior: 'allow' }
            }
          })
          return
        }
      }
      for (const ev of events) emitEvent(ev)
    },
    (nonJsonLine) => {
      emitEvent({
        type: 'message.delta',
        turnId: parserState.turnId,
        messageId: `claude-legacy-raw-${Date.now()}`,
        role: 'system',
        delta: nonJsonLine
      })
    }
  )

  if (!reattach) {
    emitEvent({
      type: 'agent.detected',
      attachmentCapabilities: { images: true, files: true },
      agentKind: 'claude',
      mode: 'structured',
      confidence: 1,
      detectedBy: 'adapter'
    })
    if (externalSessionId) {
      emitEvent({
        type: 'agent.session_bound',
        externalSessionId,
        resumable: true
      })
    }
    emitEvent({
      type: 'config.updated',
      options: buildLegacyClaudeConfigOptions(currentMode, currentModel)
    })
    if (options.bufferedStderr) {
      emitEvent({
        type: 'message.delta',
        turnId: parserState.turnId,
        messageId: `claude-legacy-stderr-${Date.now()}`,
        role: 'system',
        delta: options.bufferedStderr
      })
    }
    syncMeta()
  }

  const pushChunk = (chunk: PipeDataChunk): void => {
    lineParser.push(Buffer.from(chunk.data))
    if (chunk.seq !== undefined && chunk.data.length > 0 && chunk.data[chunk.data.length - 1] === 0x0a) {
      syncMeta(chunk.seq)
    }
  }
  proc.onStdout(pushChunk)
  for (const c of options.bufferedStdout ?? []) pushChunk(c)
  proc.onStderr((chunk) => {
    const text = Buffer.from(chunk.data).toString('utf8').trim()
    if (text) {
      emitEvent({
        type: 'message.delta',
        turnId: parserState.turnId,
        messageId: `claude-legacy-stderr-${Date.now()}`,
        role: 'system',
        delta: text
      })
    }
  })

  const handleExit = (code: number | null): void => {
    if (exited || proc.isDetached()) return
    exited = true
    lineParser.flush()
    emitEvent({ type: 'agent.exited', agentKind: 'claude', exitCode: code, confirmed: true })
    emitEvent({ type: 'session.status', status: 'exited' })
  }
  proc.onClose(handleExit)
  proc.onError((spawnErr) => {
    if (proc.isDetached()) return
    emitEvent({ type: 'session.status', status: 'error', reason: spawnErr.message })
    handleExit(null)
  })
  if (!reattach && proc.isExited()) handleExit(proc.getExitCode())

  return {
    sessionId,
    agentKind: 'claude',
    async sendTurn(content, turnOptions) {
      if (exited || proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Claude session has already exited'))
      }
      const attachments = turnOptions?.attachments ?? []
      if (turnOptions?.interrupt && !attachments.length && content.trim() === '') {
        return writeJsonLine(proc, {
          type: 'control_request',
          request: { subtype: 'interrupt' }
        })
      }
      if (sendingTurn) {
        return err(createHarborError('CONFLICT', 'Claude session is already sending a turn'))
      }
      sendingTurn = true
      try {
        let message: string | object[] = content
        if (attachments.length) {
          const items = await readAttachments(attachments)
          if (!items.ok) return items
          message = items.value.map((item) =>
            item.type === 'image'
              ? {
                  type: 'image',
                  source: { type: 'base64', media_type: item.attachment.mimeType, data: item.data }
                }
              : { type: 'text', text: attachmentText(item, 'Read') }
          )
          message.push({ type: 'text', text: content.trim() ? content : attachmentPrompt })
        }
        if (turnOptions?.interrupt) {
          const intRes = await writeJsonLine(proc, {
            type: 'control_request',
            request: { subtype: 'interrupt' }
          })
          if (!intRes.ok) return intRes
        }
        turnCounter += 1
        const turnId = `turn-${turnCounter}`
        parserState.turnId = turnId
        syncMeta()
        emitEvent({
          type: 'turn.started',
          turnId,
          ...publicTurn(content, attachments, turnOptions?.clientMessageId)
        })
        emitEvent({ type: 'session.status', status: 'running' })
        return await writeTurn(
          () => writeJsonLine(proc, { type: 'user', message: { role: 'user', content: message } }),
          emitEvent,
          turnId
        )
      } finally {
        sendingTurn = false
      }
    },
    async resolveApproval(requestId, decision, reason) {
      if (exited || proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Claude session has already exited'))
      }
      const epochBefore = statusEpoch
      const writeRes = await writeJsonLine(proc, {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: { behavior: decision, ...(reason !== undefined ? { message: reason } : {}) }
        }
      })
      if (!writeRes.ok) return writeRes
      emitEvent({ type: 'approval.resolved', requestId, decision, resolvedBy: 'user' })
      if (statusEpoch === epochBefore) {
        emitEvent({
          type: 'session.status',
          status: decision === 'allow' ? 'running' : 'idle',
          ...(reason !== undefined ? { reason } : {})
        })
      }
      return ok(undefined)
    },
    async setConfigOption(configId, value) {
      if (exited || proc.isExited()) {
        return err(createHarborError('CONFLICT', 'Claude session has already exited'))
      }
      if (configId === 'thought_level') {
        return err(
          createHarborError(
            'INVALID_ARGUMENT',
            'Legacy Claude CLI (<1.0.0) does not support --effort / reasoning level switching; upgrade Claude Code to >=1.0.0'
          )
        )
      }
      if (configId === 'model') {
        const trimmed = value.trim()
        const nextModel = trimmed === '' || trimmed === CLI_DEFAULT ? undefined : trimmed
        if (nextModel && !SAFE_MODEL_ID_RE.test(nextModel)) {
          return err(createHarborError('INVALID_ARGUMENT', `Invalid Claude model "${value}"`))
        }
        currentModel = nextModel
        const updated = buildLegacyClaudeConfigOptions(currentMode, currentModel)
        emitEvent({ type: 'config.updated', options: updated })
        syncMeta()
        return ok(updated)
      }
      if (configId !== 'mode') {
        return err(createHarborError('INVALID_ARGUMENT', `Unsupported Claude option "${configId}"`))
      }
      const targetTier = normalizePermissionTier(value, 'claude')
      if (!targetTier) {
        return err(createHarborError('INVALID_ARGUMENT', `Unsupported Claude mode "${value}"`))
      }
      if (targetTier !== currentMode) {
        currentMode = targetTier
        const w = await writeJsonLine(proc, {
          type: 'control_request',
          request: { subtype: 'set_permission_mode', mode: toLegacyClaudeNativeMode(targetTier) }
        })
        if (!w.ok) return w
      }
      const updated = buildLegacyClaudeConfigOptions(currentMode, currentModel)
      emitEvent({ type: 'config.updated', options: updated })
      syncMeta()
      return ok(updated)
    },
    async stop() {
      await proc.terminate()
      return ok(undefined)
    },
    async detach() {
      syncMeta()
      await proc.detach()
    },
    onEvent: emitter.subscribe
  }
}

export async function spawnLegacyClaudeSession(
  options: StructuredAgentSpawnOptions,
  driverOpts: {
    readonly resolvedCommand: string
    readonly startupFallbackTimeoutMs: number
  }
): Promise<Result<IStructuredAgentSession>> {
  const command = driverOpts.resolvedCommand
  if (options.speed || options.nativeLaunchMode) {
    return err(createHarborError('UNAVAILABLE', 'Speed and custom permissions require the modern Claude driver'))
  }
  const args = buildLegacyClaudeArgs(options)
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
      agentKind: 'claude',
      workspaceId: options.workspaceId,
      cwd: options.cwd,
      command,
      args,
      custom: { driver: 'legacy-stream' }
    },
    missingCommandHint: `Executable "${command}" was not found on PATH. Install it or specify a command override.`,
    launchErrorPrefix: 'Failed to launch Claude CLI: '
  })
  if (!spawned.ok) return spawned

  const probe = await waitForLegacyStartup(spawned.value, driverOpts.startupFallbackTimeoutMs)
  if (!probe.ok) return probe
  if (probe.value.exited) {
    const detail = probe.value.bufferedStderr.length > 0 ? `: ${probe.value.bufferedStderr}` : ''
    return err(
      createHarborError(
        'UNAVAILABLE',
        `Claude CLI exited during startup (${formatExitSuffix(probe.value.exitCode, probe.value.exitSignal)})${detail}`
      )
    )
  }

  const session = createLegacyClaudeSession(spawned.value, options.sessionId, {
    initialSafetyMode: options.replyOnly ? 'plan' : options.safetyMode,
    initialModel: options.model,
    replyOnly: options.replyOnly,
    resumeExternalSessionId: options.replyOnly ? undefined : options.resumeExternalSessionId,
    bufferedStdout: probe.value.bufferedStdout,
    bufferedStderr: probe.value.bufferedStderr
  })

  if (options.initialPrompt && options.initialPrompt.length > 0) {
    const turnRes = await session.sendTurn(options.initialPrompt)
    if (!turnRes.ok) {
      await session.stop()
      return turnRes
    }
  }
  return ok(session)
}

export async function attachLegacyClaudeSession(
  options: StructuredAgentAttachOptions
): Promise<Result<IStructuredAgentSession>> {
  const attached = await options.processHost.attach(
    options.hostedProcess.sessionId,
    options.hostedProcess.meta.ackSeq ?? 0
  )
  if (!attached.ok) return attached
  const proc = wrapHostedPipeProcess(attached.value, options.processHost)
  return ok(
    createLegacyClaudeSession(proc, options.hostedProcess.sessionId, {
      reattachFrom: attached.value.info
    })
  )
}
