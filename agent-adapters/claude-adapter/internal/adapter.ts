import {
  ADAPTER_API_VERSION,
  createHarborError,
  enginePermissionChoices,
  err,
  HARBOR_VERSION,
  normalizePermissionTier,
  ok,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type AgentConfigOption,
  type AgentEvent,
  type AgentStatus,
  type HostedProcessInfo,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type PermissionTier,
  type RequestId,
  type Result,
  type SessionId,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import {
  publicTurn,
  writeTurn,
  attachmentPrompt,
  attachmentText,
  readAttachments,
  asRecord,
  createBoundedOutputCollector,
  createBufferedEventEmitter,
  createLineParser,
  formatExitSuffix,
  normalizeStatusTransition,
  spawnPipeProcess,
  wrapHostedPipeProcess,
  type ManagedPipeProcess,
  type PipeDataChunk
} from '../../event-normalizer/index.js'
import { createClaudeParserState, parseClaudeStreamMessage } from './parser.js'

export interface ClaudeAdapterOptions {
  /**
   * Anti-hang fallback timeout (ms) when a spawned Claude CLI stays alive silently
   * waiting for stdin input without emitting an initial stdout frame.
   */
  readonly startupFallbackTimeoutMs?: number
}

const DEFAULT_STARTUP_FALLBACK_TIMEOUT_MS = 60
const EXIT_STDIO_DRAIN_MS = 250
const MAX_STARTUP_STDERR_BYTES = 4096

const CLAUDE_MODE_CHOICES = enginePermissionChoices('claude')
export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

function toClaudeNativeMode(tier: PermissionTier): string {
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

function buildClaudeConfigOptions(mode: PermissionTier): readonly AgentConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: CLAUDE_MODE_CHOICES
    }
  ]
}

function buildClaudeArgs(options: StructuredAgentSpawnOptions): readonly string[] {
  if (options.argsOverride !== undefined) {
    return options.argsOverride
  }
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose'
  ]
  if (options.replyOnly) {
    args.push('--tools', '', '--strict-mcp-config', '--no-session-persistence')
    if (options.model !== undefined && options.model.length > 0) {
      args.push('--model', options.model)
    }
    if (options.effort !== undefined && options.effort.length > 0) {
      args.push('--effort', options.effort)
    }
    args.push('--permission-mode', 'plan')
    return args
  }
  if (options.systemContext) args.push('--append-system-prompt', options.systemContext)
  if (options.resumeExternalSessionId && options.resumeExternalSessionId.trim().length > 0) {
    args.push('--resume', options.resumeExternalSessionId.trim())
  }
  if (options.model !== undefined && options.model.length > 0) {
    args.push('--model', options.model)
  }
  if (options.effort !== undefined && options.effort.length > 0) {
    args.push('--effort', options.effort)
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

function writeJsonLine(proc: ManagedPipeProcess, payload: unknown): Promise<Result<void>> {
  return proc.write(`${JSON.stringify(payload)}\n`)
}

interface StartupProbeResult {
  readonly exited: boolean
  readonly exitCode: number | null
  readonly exitSignal: string | null
  readonly bufferedStdout: readonly PipeDataChunk[]
  readonly bufferedStderr: string
}

async function waitForStartupReadiness(
  proc: ManagedPipeProcess,
  fallbackTimeoutMs: number
): Promise<Result<StartupProbeResult>> {
  const startupStderr = createBoundedOutputCollector(MAX_STARTUP_STDERR_BYTES)
  const bufferedStdout: PipeDataChunk[] = []
  let sawStdout = false
  let closed = proc.isExited()
  let exitCode: number | null = proc.getExitCode()
  let exitSignal: string | null = proc.getExitSignal()

  let resolveSignal: (() => void) | null = null
  const notifySignal = (): void => {
    const fn = resolveSignal
    resolveSignal = null
    fn?.()
  }

  let exitDrainTimer: ReturnType<typeof setTimeout> | null = null

  const unsubStdout = proc.onStdout((chunk) => {
    bufferedStdout.push(chunk)
    if (!sawStdout && chunk.data.byteLength > 0) {
      sawStdout = true
      notifySignal()
    }
  })
  const unsubStderr = proc.onStderr((chunk) => {
    startupStderr.push(chunk.data)
  })
  const unsubClose = proc.onClose((code, signal) => {
    if (exitDrainTimer !== null) {
      clearTimeout(exitDrainTimer)
      exitDrainTimer = null
    }
    closed = true
    exitCode = code
    exitSignal = signal
    notifySignal()
  })

  const detachStartupListeners = (): void => {
    if (exitDrainTimer !== null) {
      clearTimeout(exitDrainTimer)
      exitDrainTimer = null
    }
    unsubStdout()
    unsubStderr()
    unsubClose()
  }

  const spawnReady = await proc.waitForSpawn()
  if (!spawnReady.ok) {
    detachStartupListeners()
    return spawnReady
  }

  if (!closed && !sawStdout) {
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(fallbackTimer)
        resolveSignal = null
        resolve()
      }
      resolveSignal = finish
      const fallbackTimer = setTimeout(finish, fallbackTimeoutMs)
      fallbackTimer.unref()
      if (closed || sawStdout) {
        finish()
      }
    })
  }

  if (proc.isExited() && !closed) {
    await new Promise<void>((resolve) => {
      exitDrainTimer = setTimeout(() => {
        closed = true
        resolve()
      }, EXIT_STDIO_DRAIN_MS)
      exitDrainTimer.unref()
    })
  }

  detachStartupListeners()

  return ok({
    exited: closed,
    exitCode,
    exitSignal,
    bufferedStdout,
    bufferedStderr: startupStderr.toTrimmedString()
  })
}

function createClaudeSession(
  proc: ManagedPipeProcess,
  sessionId: SessionId,
  options?: {
    readonly initialSafetyMode?: PermissionTier
    readonly replyOnly?: boolean
    readonly resumeExternalSessionId?: string
    readonly bufferedStdout?: readonly PipeDataChunk[]
    readonly bufferedStderr?: string
    readonly reattachFrom?: HostedProcessInfo
  }
): IStructuredAgentSession {
  const reattach = options?.reattachFrom
  const replyOnly = options?.replyOnly === true
  const custom = asRecord(reattach?.meta.custom)
  const emitter = createBufferedEventEmitter<AgentEvent>()
  const parserState = createClaudeParserState(reattach?.meta.turnId ?? 'turn-1')
  let turnCounter = typeof custom?.turnCounter === 'number' ? custom.turnCounter : 0
  let externalSessionId: string | null =
    reattach?.meta.externalSessionId ?? options?.resumeExternalSessionId?.trim() ?? null
  let currentStatus: AgentStatus =
    typeof custom?.status === 'string' ? (custom.status as AgentStatus) : 'idle'
  let currentMode: PermissionTier =
    options?.initialSafetyMode ??
    (Array.isArray(reattach?.meta.configOptions)
      ? (normalizePermissionTier(
          (reattach!.meta.configOptions as readonly AgentConfigOption[]).find(
            (o) => o.id === 'mode'
          )?.currentValue,
          'claude'
        ) ?? 'default')
      : 'default')
  const pendingApprovalIds = new Set<RequestId>()
  let exited = false
  let sendingTurn = false

  const syncMeta = (ackSeq?: number): void => {
    proc.updateMeta(
      {
        kind: 'pipe',
        agentKind: 'claude',
        externalSessionId,
        turnId: parserState.turnId,
        configOptions: buildClaudeConfigOptions(currentMode),
        custom: {
          turnCounter,
          status: currentStatus
        }
      },
      ackSeq
    )
  }

  let statusEpoch = 0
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
    }
    if (event.type === 'turn.finished') {
      statusEpoch += 1
      pendingApprovalIds.clear()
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

  const lineParser = createLineParser(
    (parsed) => {
      if (replyOnly) {
        const rec = asRecord(parsed)
        if (rec?.type === 'control_request') {
          const reqId = typeof rec.request_id === 'string' ? rec.request_id : undefined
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
      if (replyOnly) {
        const forbidden = events.find(
          (ev) => ev.type === 'approval.requested' || ev.type === 'tool.started'
        )
        if (forbidden) {
          if (forbidden.type === 'approval.requested') {
            void writeJsonLine(proc, {
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: forbidden.requestId,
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
      for (const ev of events) {
        emitEvent(ev)
      }
    },
    (nonJsonLine) => {
      emitEvent({
        type: 'message.delta',
        turnId: parserState.turnId,
        messageId: `claude-raw-${Date.now()}`,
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

    if (externalSessionId && externalSessionId.length > 0) {
      emitEvent({
        type: 'agent.session_bound',
        externalSessionId,
        resumable: true
      })
    }

    emitEvent({
      type: 'config.updated',
      options: buildClaudeConfigOptions(currentMode)
    })

    if (options?.bufferedStderr && options.bufferedStderr.length > 0) {
      emitEvent({
        type: 'message.delta',
        turnId: parserState.turnId,
        messageId: `claude-stderr-${Date.now()}`,
        role: 'system',
        delta: options.bufferedStderr
      })
    }
    syncMeta()
  }

  const pushStdoutChunk = (chunk: PipeDataChunk): void => {
    lineParser.push(Buffer.from(chunk.data))
    const endsWithNewline = chunk.data.length > 0 && chunk.data[chunk.data.length - 1] === 0x0a
    if (chunk.seq !== undefined && endsWithNewline) {
      syncMeta(chunk.seq)
    }
  }

  proc.onStdout(pushStdoutChunk)
  for (const chunk of options?.bufferedStdout ?? []) {
    pushStdoutChunk(chunk)
  }

  proc.onStderr((chunk) => {
    const text = Buffer.from(chunk.data).toString('utf8').trim()
    if (text.length > 0) {
      emitEvent({
        type: 'message.delta',
        turnId: parserState.turnId,
        messageId: `claude-stderr-${Date.now()}`,
        role: 'system',
        delta: text
      })
    }
  })

  const handleExit = (exitCode: number | null): void => {
    if (exited || proc.isDetached()) {
      return
    }
    exited = true
    lineParser.flush()
    emitEvent({
      type: 'agent.exited',
      agentKind: 'claude',
      exitCode,
      confirmed: true
    })
    emitEvent({
      type: 'session.status',
      status: 'exited'
    })
  }

  proc.onClose((code) => {
    handleExit(code)
  })

  proc.onError((spawnErr) => {
    if (proc.isDetached()) return
    emitEvent({
      type: 'session.status',
      status: 'error',
      reason: spawnErr.message
    })
    handleExit(null)
  })

  if (!reattach && proc.isExited()) {
    handleExit(proc.getExitCode())
  }

  const session: IStructuredAgentSession = {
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
          message = items.value.map(item => item.type === 'image'
            ? { type: 'image', source: { type: 'base64', media_type: item.attachment.mimeType, data: item.data } }
            : { type: 'text', text: attachmentText(item, 'Read') })
          message.push({ type: 'text', text: content.trim() ? content : attachmentPrompt })
        }

        if (turnOptions?.interrupt) {
          const interruptRes = await writeJsonLine(proc, {
            type: 'control_request',
            request: { subtype: 'interrupt' }
          })
          if (!interruptRes.ok) {
            return interruptRes
          }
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

        return await writeTurn(() => writeJsonLine(proc, {
          type: 'user',
          message: { role: 'user', content: message }
        }), emitEvent, turnId)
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
        return err(createHarborError('CONFLICT', 'Claude session has already exited'))
      }
      const epochBeforeWrite = statusEpoch
      const writeRes = await writeJsonLine(proc, {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: {
            behavior: decision,
            ...(reason !== undefined ? { message: reason } : {})
          }
        }
      })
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
        return err(createHarborError('CONFLICT', 'Claude session has already exited'))
      }
      if (configId !== 'mode') {
        return err(createHarborError('INVALID_ARGUMENT', `Unsupported Claude config option "${configId}"`))
      }
      const targetTier = normalizePermissionTier(value, 'claude')
      if (!targetTier) {
        return err(createHarborError('INVALID_ARGUMENT', `Unsupported Claude permission mode "${value}"`))
      }
      const changed = targetTier !== currentMode
      currentMode = targetTier
      if (changed) {
        const writeRes = await writeJsonLine(proc, {
          type: 'control_request',
          request: {
            subtype: 'set_permission_mode',
            mode: toClaudeNativeMode(targetTier)
          }
        })
        if (!writeRes.ok) {
          return writeRes
        }
      }
      if (targetTier === 'bypass' && pendingApprovalIds.size > 0) {
        for (const reqId of [...pendingApprovalIds]) {
          pendingApprovalIds.delete(reqId)
          void writeJsonLine(proc, {
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: reqId,
              response: { behavior: 'allow' }
            }
          })
          emitEvent({
            type: 'approval.resolved',
            requestId: reqId,
            decision: 'allow',
            resolvedBy: 'user'
          })
        }
        emitEvent({ type: 'session.status', status: 'running' })
      }
      const updated = buildClaudeConfigOptions(currentMode)
      emitEvent({ type: 'config.updated', options: updated })
      syncMeta()
      return ok(updated)
    },

    async stop(): Promise<Result<void>> {
      await proc.terminate()
      return ok(undefined)
    },

    async detach(): Promise<void> {
      syncMeta()
      await proc.detach()
    },

    onEvent(listener: (event: AgentEvent) => void): () => void {
      return emitter.subscribe(listener)
    }
  }

  return session
}

const CLAUDE_MANIFEST: AgentAdapterManifest = {
  kind: 'claude',
  displayName: 'Claude Code',
  version: HARBOR_VERSION,
  adapterApiVersion: ADAPTER_API_VERSION,
  driver: 'custom',
  descriptionZh: 'Anthropic 编程助手，用于分析和修改代码',
  description: 'Anthropic coding agent for deep codebase reasoning and edits',
  defaultCommand: 'claude',
  modelInput: 'text',
  effortLevels: CLAUDE_EFFORT_LEVELS,
  supportsStructured: true,
  supportsPty: true,
  supportsConfig: true,
  supportsInterrupt: true,
  supportsResume: true,
  supportsQuota: true,
  quotaMode: 'passive',
  attachmentCapabilities: { images: true, files: true },
  icon: 'brain',
  installHint: 'npm install -g @anthropic-ai/claude-code',
  source: 'builtin'
}

export function createClaudeAdapter(adapterOptions: ClaudeAdapterOptions = {}): IAgentAdapter {
  const startupFallbackTimeoutMs = Math.max(
    1,
    Math.floor(adapterOptions.startupFallbackTimeoutMs ?? DEFAULT_STARTUP_FALLBACK_TIMEOUT_MS)
  )

  return {
    kind: 'claude',
    supportsStructured: true,
    effortLevels: CLAUDE_EFFORT_LEVELS,
    safetyCapabilities: { enforce: true, supportedModes: ['plan', 'default', 'accept-edits', 'auto', 'bypass'] },
    manifest: CLAUDE_MANIFEST,
    supportsSystemContext: true,
    resumeWithLaunchConfig: true,

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const command = options.commandOverride ?? 'claude'
      const args = buildClaudeArgs(options)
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
          args
        },
        missingCommandHint: `Executable "${command}" was not found on PATH. Install it or specify a command override.`,
        launchErrorPrefix: 'Failed to launch Claude CLI: '
      })
      if (!spawned.ok) {
        return spawned
      }
      const proc = spawned.value

      const probe = await waitForStartupReadiness(proc, startupFallbackTimeoutMs)
      if (!probe.ok) {
        return probe
      }

      if (probe.value.exited) {
        const detail = probe.value.bufferedStderr.length > 0 ? `: ${probe.value.bufferedStderr}` : ''
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Claude CLI exited during startup (${formatExitSuffix(probe.value.exitCode, probe.value.exitSignal)})${detail}`
          )
        )
      }

      const session = createClaudeSession(proc, options.sessionId, {
        initialSafetyMode: options.replyOnly ? 'plan' : options.safetyMode,
        replyOnly: options.replyOnly,
        resumeExternalSessionId: options.replyOnly ? undefined : options.resumeExternalSessionId,
        bufferedStdout: probe.value.bufferedStdout,
        bufferedStderr: probe.value.bufferedStderr
      })

      if (options.initialPrompt !== undefined && options.initialPrompt.length > 0) {
        const turnRes = await session.sendTurn(options.initialPrompt)
        if (!turnRes.ok) {
          await session.stop()
          return turnRes
        }
      }

      return ok(session)
    },

    async attachStructured(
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
      return ok(
        createClaudeSession(proc, options.hostedProcess.sessionId, {
          reattachFrom: attached.value.info
        })
      )
    }
  }
}

export function createAdapter(_ctx?: AdapterHostContext): IAgentAdapter {
  return createClaudeAdapter()
}
