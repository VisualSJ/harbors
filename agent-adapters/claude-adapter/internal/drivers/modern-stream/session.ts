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
  matchesPendingQuestion, resolveClaudeAskUserAnswers,
  spawnPipeProcess,
  wrapHostedPipeProcess,
  writeTurn,
  type ManagedPipeProcess,
  type PipeDataChunk
} from '../../../../event-normalizer/index.js'
import { readClaudeSessionUsageBaseline, type ClaudeUsageBaseline } from '../../discovery.js'
import {
  createClaudeParserState,
  isClaudeAskUserQuestionControlRequest,
  parseClaudeStreamMessage,
  type PendingClaudeQuestionRequest
} from './parser.js'

const EXIT_STDIO_DRAIN_MS = 250
const MAX_STARTUP_STDERR_BYTES = 4096
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const CLI_DEFAULT = 'cli-default'

const CLAUDE_MODE_CHOICES = enginePermissionChoices('claude')
export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const CLAUDE_EFFORT_SET: ReadonlySet<string> = new Set(CLAUDE_EFFORT_LEVELS)
const CLAUDE_BUILTIN_MODEL_CHOICES: readonly AgentConfigChoice[] = [
  { value: CLI_DEFAULT, name: 'CLI default' },
  { value: 'sonnet', name: 'sonnet' },
  { value: 'opus', name: 'opus' },
  { value: 'haiku', name: 'haiku' },
  { value: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6' },
  { value: 'claude-opus-4-6', name: 'claude-opus-4-6' },
  { value: 'claude-haiku-4-5', name: 'claude-haiku-4-5' }
]

export type ModernClaudeSpawnOutcome =
  | { readonly ok: true; readonly value: IStructuredAgentSession }
  | {
      readonly ok: false
      readonly error: import('@harbor/contracts').HarborError
      readonly fallbackToLegacy?: boolean
    }

export function isUnsupportedEffortFlagError(stderrText: string): boolean {
  return /(unknown option ['"]?--effort|unrecognized option ['"]?--effort|invalid option ['"]?--effort|unexpected argument ['"]?--effort)/i.test(
    stderrText
  )
}

export function toClaudeNativeMode(tier: PermissionTier): string {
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

export function buildModernClaudeConfigOptions(input: {
  readonly mode: PermissionTier | 'dontAsk'
  readonly model?: string
  readonly nativeLaunchMode?: string
  readonly speed?: string
  readonly effort?: string
}): readonly AgentConfigOption[] {
  const activeModel =
    input.model && input.model.trim() && input.model !== CLI_DEFAULT
      ? input.model.trim()
      : CLI_DEFAULT
  const activeEffort =
    input.effort && input.effort.trim() && input.effort !== CLI_DEFAULT
      ? input.effort.trim()
      : CLI_DEFAULT

  const modelChoices: AgentConfigChoice[] = CLAUDE_BUILTIN_MODEL_CHOICES.some(
    (c) => c.value === activeModel
  )
    ? [...CLAUDE_BUILTIN_MODEL_CHOICES]
    : [...CLAUDE_BUILTIN_MODEL_CHOICES, { value: activeModel, name: activeModel }]

  const effortChoices: AgentConfigChoice[] = [
    { value: CLI_DEFAULT, name: 'CLI default' },
    ...CLAUDE_EFFORT_LEVELS.map((lvl) => ({ value: lvl, name: lvl }))
  ]

  // Keep `mode` at index 0 so existing positional expectations remain 100% intact.
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: input.mode,
      options: [...CLAUDE_MODE_CHOICES, { value: 'dontAsk', name: 'Don’t ask' }]
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: activeModel,
      options: modelChoices
    },
    {
      id: 'thought_level',
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      currentValue: activeEffort,
      options: effortChoices
    }
  ]
}

export function buildModernClaudeArgs(options: {
  readonly argsOverride?: readonly string[]
  readonly replyOnly?: boolean
  readonly systemContext?: string
  readonly resumeExternalSessionId?: string
  readonly model?: string
  readonly nativeLaunchMode?: string
  readonly speed?: string
  readonly effort?: string
  readonly safetyMode?: PermissionTier
  readonly attachmentDir?: string
}): readonly string[] {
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
  const cleanModel =
    options.model && options.model !== CLI_DEFAULT ? options.model.trim() : undefined
  const cleanEffort =
    options.effort && options.effort !== CLI_DEFAULT ? options.effort.trim() : undefined

  if (options.replyOnly) {
    args.push('--tools', '', '--strict-mcp-config', '--no-session-persistence')
    if (cleanModel) args.push('--model', cleanModel)
    if (cleanEffort) args.push('--effort', cleanEffort)
    args.push('--permission-mode', 'plan')
    return args
  }
  if (options.systemContext) {
    args.push('--append-system-prompt', options.systemContext)
  }
  if (options.resumeExternalSessionId && options.resumeExternalSessionId.trim().length > 0) {
    args.push('--resume', options.resumeExternalSessionId.trim())
  }
  if (cleanModel) args.push('--model', cleanModel)
  if (options.nativeLaunchMode === 'dontAsk') args.push('--permission-mode', 'dontAsk')
  if (options.speed) args.push('--settings', JSON.stringify({ fastMode: options.speed === 'fast' }))
  if (cleanEffort) args.push('--effort', cleanEffort)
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

export interface StartupProbeResult {
  readonly exited: boolean
  readonly exitCode: number | null
  readonly exitSignal: string | null
  readonly bufferedStdout: readonly PipeDataChunk[]
  readonly bufferedStderr: string
}

export async function waitForClaudeStartupReadiness(
  proc: ManagedPipeProcess,
  fallbackTimeoutMs: number
): Promise<Result<StartupProbeResult>> {
  const startupStderr = createBoundedOutputCollector(MAX_STARTUP_STDERR_BYTES)
  const bufferedStdout: PipeDataChunk[] = []
  let sawReadySignal = false
  let closed = proc.isExited()
  let exitCode: number | null = proc.getExitCode()
  let exitSignal: string | null = proc.getExitSignal()

  let resolveSignal: (() => void) | null = null
  const notifySignal = (): void => {
    const fn = resolveSignal
    resolveSignal = null
    fn?.()
  }

  let finishDrain: (() => void) | undefined
  let exitDrainTimer: ReturnType<typeof setTimeout> | null = null

  const unsubStdout = proc.onStdout((chunk) => {
    bufferedStdout.push(chunk)
    if (!sawReadySignal && chunk.data.byteLength > 0) {
      sawReadySignal = true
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
    finishDrain?.()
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

  if (!closed && !sawReadySignal) {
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
      if (closed || sawReadySignal) {
        finish()
      }
    })
  }

  if (proc.isExited() && !closed) {
    await new Promise<void>((resolve) => {
      finishDrain = resolve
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

function restorePendingApprovalMap(
  raw: Readonly<Record<string, unknown>> | undefined
): Map<RequestId, { readonly action: string; readonly title: string }> {
  const out = new Map<RequestId, { readonly action: string; readonly title: string }>()
  if (!raw) return out
  for (const [reqId, val] of Object.entries(raw)) {
    const rec = asRecord(val)
    if (rec) {
      out.set(reqId, {
        action: asString(rec.action) ?? 'permission',
        title: asString(rec.title) ?? `Claude requests permission`
      })
    } else if (val) {
      out.set(reqId, { action: 'permission', title: 'Claude requests permission' })
    }
  }
  return out
}

function createModernClaudeSession(
  initialProc: ManagedPipeProcess,
  sessionId: SessionId,
  options: {
    readonly command: string
    readonly cwd: string
    readonly workspaceId: string
    readonly env: NodeJS.ProcessEnv
    readonly processHost?: StructuredAgentSpawnOptions['processHost']
    readonly argsOverride?: readonly string[]
    readonly attachmentDir?: string
    readonly systemContext?: string
    readonly startupFallbackTimeoutMs: number
    readonly initialSafetyMode?: PermissionTier
    readonly initialModel?: string
    readonly initialNativeMode?: string
    readonly initialSpeed?: string
    readonly initialEffort?: string
    readonly replyOnly?: boolean
    readonly resumeExternalSessionId?: string
    readonly initialUsageBaseline?: ClaudeUsageBaseline
    readonly bufferedStdout?: readonly PipeDataChunk[]
    readonly bufferedStderr?: string
    readonly reattachFrom?: HostedProcessInfo
  }
): IStructuredAgentSession {
  let proc = initialProc
  const reattach = options.reattachFrom
  const replyOnly = options.replyOnly === true
  const custom = asRecord(reattach?.meta.custom)
  const savedConfigList = Array.isArray(reattach?.meta.configOptions)
    ? (reattach!.meta.configOptions as readonly AgentConfigOption[])
    : []

  const restoredBaselineRec = asRecord(custom?.usageBaseline)
  const initialBaseline: ClaudeUsageBaseline | undefined = restoredBaselineRec
    ? {
        inputTokens: typeof restoredBaselineRec.inputTokens === 'number' ? restoredBaselineRec.inputTokens : 0,
        outputTokens: typeof restoredBaselineRec.outputTokens === 'number' ? restoredBaselineRec.outputTokens : 0,
        cacheReadTokens: typeof restoredBaselineRec.cacheReadTokens === 'number' ? restoredBaselineRec.cacheReadTokens : 0,
        ...(typeof restoredBaselineRec.totalCostUsd === 'number'
          ? { totalCostUsd: restoredBaselineRec.totalCostUsd }
          : {}),
        ...(typeof restoredBaselineRec.lastResultUuid === 'string'
          ? { lastResultUuid: restoredBaselineRec.lastResultUuid }
          : {})
      }
    : options.initialUsageBaseline

  const isResumed =
    Boolean(options.resumeExternalSessionId?.trim()) ||
    Boolean(reattach?.meta.externalSessionId) ||
    custom?.isResumedSession === true

  const emitter = createBufferedEventEmitter<AgentEvent>()
  const parserState = createClaudeParserState(reattach?.meta.turnId ?? 'turn-1', {
    isResumedSession: isResumed,
    usageBaseline: initialBaseline
  })

  let turnCounter = typeof custom?.turnCounter === 'number' ? custom.turnCounter : 0
  let externalSessionId: string | null =
    reattach?.meta.externalSessionId ?? options.resumeExternalSessionId?.trim() ?? null
  let currentStatus: AgentStatus =
    typeof custom?.status === 'string' ? (custom.status as AgentStatus) : 'idle'
  let speed = options.initialSpeed ?? (typeof custom?.speed === 'string' ? custom.speed : undefined)
  let currentMode: PermissionTier | 'dontAsk' =
    (options.initialNativeMode === 'dontAsk' || savedConfigList.find(o => o.id === 'mode')?.currentValue === 'dontAsk' ? 'dontAsk' : undefined) ??
    options.initialSafetyMode ??
    (savedConfigList.length > 0
      ? (normalizePermissionTier(
          savedConfigList.find((o) => o.id === 'mode')?.currentValue,
          'claude'
        ) ?? 'default')
      : 'default')
  let currentModel: string | undefined =
    options.initialModel ??
    (typeof custom?.model === 'string'
      ? custom.model
      : savedConfigList.find((o) => o.id === 'model')?.currentValue)
  if (currentModel === CLI_DEFAULT) currentModel = undefined
  let currentEffort: string | undefined =
    options.initialEffort ??
    (typeof custom?.effort === 'string'
      ? custom.effort
      : savedConfigList.find((o) => o.id === 'thought_level')?.currentValue)
  if (currentEffort === CLI_DEFAULT) currentEffort = undefined

  const pendingApprovals = restorePendingApprovalMap(reattach?.meta.pendingApprovals)
  const savedQuestion = asRecord(custom?.pendingQuestion)
  if (
    savedQuestion &&
    typeof savedQuestion.requestId === 'string' &&
    typeof savedQuestion.turnId === 'string' &&
    Array.isArray(savedQuestion.questions)
  ) {
    parserState.pendingQuestion = {
      requestId: savedQuestion.requestId,
      turnId: savedQuestion.turnId,
      originalInput: savedQuestion.originalInput ?? {},
      questions: savedQuestion.questions as PendingClaudeQuestionRequest['questions']
    }
  }

  let pendingConfigRespawn = custom?.pendingConfigRespawn === true
  let exited = false
  let sendingTurn = false
  let internalRespawning = false
  let procUnsubscribers: Array<() => void> = []

  const buildCurrentConfigOptions = (): readonly AgentConfigOption[] =>
    [...buildModernClaudeConfigOptions({
      mode: currentMode,
      model: currentModel,
      effort: currentEffort
    }), {
      id: 'speed', category: 'speed', name: 'Speed', type: 'select',
      currentValue: speed ?? CLI_DEFAULT,
      options: [CLI_DEFAULT, 'standard', 'fast'].map(value => ({ name: value, value }))
    }]

  const syncMeta = (ackSeq?: number): void => {
    proc.updateMeta(
      {
        kind: 'pipe',
        agentKind: 'claude',
        workspaceId: options.workspaceId,
        cwd: options.cwd,
        command: options.command,
        externalSessionId,
        turnId: parserState.turnId,
        pendingApprovals: Object.fromEntries(pendingApprovals.entries()),
        configOptions: buildCurrentConfigOptions(),
        custom: {
          driver: 'modern-stream',
          turnCounter,
          status: currentStatus,
          isResumedSession: parserState.isResumedSession,
          usageBaseline: parserState.usageBaseline,
          ...(currentModel ? { model: currentModel } : {}),
          ...(speed ? { speed } : {}),
          ...(currentEffort ? { effort: currentEffort } : {}),
          ...(pendingConfigRespawn ? { pendingConfigRespawn: true } : {}),
          ...(parserState.pendingQuestion ? { pendingQuestion: parserState.pendingQuestion } : {})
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
      pendingApprovals.set(event.requestId, { action: event.action, title: event.title })
      syncMeta()
    }
    if (event.type === 'approval.resolved') {
      pendingApprovals.delete(event.requestId)
      syncMeta()
    }
    if (event.type === 'turn.finished') {
      statusEpoch += 1
      pendingApprovals.clear()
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

  const createProcessLineParser = () =>
    createLineParser(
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

        const isQuestionFrame = isClaudeAskUserQuestionControlRequest(parsed)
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

        if (!replyOnly && currentMode === 'bypass' && !isQuestionFrame) {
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

  let activeLineParser = createProcessLineParser()

  const handleExit = (exitCode: number | null): void => {
    if (internalRespawning || exited || proc.isDetached()) {
      return
    }
    exited = true
    activeLineParser.flush()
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

  const bindPipeProcess = (
    targetProc: ManagedPipeProcess,
    bufferedChunks?: readonly PipeDataChunk[]
  ): void => {
    for (const unsub of procUnsubscribers.splice(0)) {
      unsub()
    }
    proc = targetProc
    activeLineParser = createProcessLineParser()

    const pushStdoutChunk = (chunk: PipeDataChunk): void => {
      activeLineParser.push(Buffer.from(chunk.data))
      const endsWithNewline = chunk.data.length > 0 && chunk.data[chunk.data.length - 1] === 0x0a
      if (chunk.seq !== undefined && endsWithNewline) {
        syncMeta(chunk.seq)
      }
    }

    procUnsubscribers.push(targetProc.onStdout(pushStdoutChunk))
    for (const chunk of bufferedChunks ?? []) {
      pushStdoutChunk(chunk)
    }

    procUnsubscribers.push(
      targetProc.onStderr((chunk) => {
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
    )

    procUnsubscribers.push(
      targetProc.onClose((code) => {
        handleExit(code)
      })
    )

    procUnsubscribers.push(
      targetProc.onError((spawnErr) => {
        if (targetProc.isDetached() || internalRespawning) return
        emitEvent({
          type: 'session.status',
          status: 'error',
          reason: spawnErr.message
        })
        handleExit(null)
      })
    )
  }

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
      options: buildCurrentConfigOptions()
    })

    if (options.bufferedStderr && options.bufferedStderr.length > 0) {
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

  bindPipeProcess(initialProc, options.bufferedStdout)

  if (!reattach && proc.isExited()) {
    handleExit(proc.getExitCode())
  }

  const respawnForUpdatedConfigIfNeeded = async (): Promise<Result<void>> => {
    if (!pendingConfigRespawn || options.argsOverride || replyOnly) {
      return ok(undefined)
    }
    if (turnCounter > 0 && !externalSessionId) {
      // Cannot safely reconnect mid-conversation without a bound externalSessionId;
      // keep config updated for child inheritance and future resume.
      pendingConfigRespawn = false
      syncMeta()
      return ok(undefined)
    }

    const nextArgs = buildModernClaudeArgs({
      systemContext: turnCounter === 0 ? options.systemContext : undefined,
      resumeExternalSessionId: externalSessionId ?? undefined,
      model: currentModel,
      speed,
      effort: currentEffort,
      safetyMode: currentMode === 'dontAsk' ? undefined : currentMode,
      nativeLaunchMode: currentMode === 'dontAsk' ? currentMode : undefined,
      attachmentDir: options.attachmentDir
    })

    internalRespawning = true
    try {
      await proc.terminate().catch(() => {})
      for (const unsub of procUnsubscribers.splice(0)) {
        unsub()
      }

      const spawned = await spawnPipeProcess({
        sessionId,
        command: options.command,
        args: nextArgs,
        cwd: options.cwd,
        env: options.env,
        processHost: options.processHost,
        meta: {
          kind: 'pipe',
          agentKind: 'claude',
          workspaceId: options.workspaceId,
          cwd: options.cwd,
          command: options.command,
          args: nextArgs,
          externalSessionId
        },
        missingCommandHint: `Executable "${options.command}" was not found on PATH.`,
        launchErrorPrefix: 'Failed to relaunch Claude CLI with updated config: '
      })
      if (!spawned.ok) {
        return spawned
      }

      const nextProc = spawned.value
      const probe = await waitForClaudeStartupReadiness(nextProc, options.startupFallbackTimeoutMs)
      if (!probe.ok) {
        await nextProc.terminate().catch(() => {})
        return probe
      }
      if (probe.value.exited) {
        const detail =
          probe.value.bufferedStderr.length > 0 ? `: ${probe.value.bufferedStderr}` : ''
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Claude CLI exited while applying config (${formatExitSuffix(probe.value.exitCode, probe.value.exitSignal)})${detail}`
          )
        )
      }

      if (externalSessionId) {
        parserState.isResumedSession = true
      }
      pendingConfigRespawn = false
      bindPipeProcess(nextProc, probe.value.bufferedStdout)
      syncMeta()
      return ok(undefined)
    } finally {
      internalRespawning = false
    }
  }

  const session: IStructuredAgentSession = {
    sessionId,
    agentKind: 'claude',

    async sendTurn(content, turnOptions) {
      if (exited || (!pendingConfigRespawn && proc.isExited())) {
        return err(createHarborError('CONFLICT', 'Claude session has already exited'))
      }

      const reply = turnOptions?.questionReply
      const pending = parserState.pendingQuestion
      if (reply && !matchesPendingQuestion(reply, pending?.requestId, pending?.questions)) {
        return err(createHarborError('CONFLICT', 'Question is no longer active'))
      }
      const attachments = turnOptions?.attachments ?? []
      if (turnOptions?.interrupt && !attachments.length && content.trim() === '') {
        if (parserState.pendingQuestion) {
          const cancelledQ = parserState.pendingQuestion
          parserState.pendingQuestion = null
          syncMeta()
          await writeJsonLine(proc, {
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: cancelledQ.requestId,
              response: { behavior: 'deny', message: 'Interrupted by user' }
            }
          })
        }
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
        // Answer pending native AskUserQuestion (`waiting_input` -> `control_response`)
        if (parserState.pendingQuestion && !turnOptions?.interrupt) {
          const pendingQ = parserState.pendingQuestion
          parserState.pendingQuestion = null
          const updatedInput = resolveClaudeAskUserAnswers(
            pendingQ.originalInput,
            pendingQ.questions,
            content,
            reply?.answers
          )
          turnCounter += 1
          const nextTurnId = `turn-${turnCounter}`
          parserState.turnId = nextTurnId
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
            () =>
              writeJsonLine(proc, {
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: pendingQ.requestId,
                  response: {
                    behavior: 'allow',
                    updatedInput
                  }
                }
              }),
            emitEvent,
            nextTurnId
          )
        }

        if (
          pendingConfigRespawn &&
          !turnOptions?.interrupt &&
          pendingApprovals.size === 0 &&
          currentStatus !== 'running'
        ) {
          const respawned = await respawnForUpdatedConfigIfNeeded()
          if (!respawned.ok) return respawned
        }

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

        return await writeTurn(
          () =>
            writeJsonLine(proc, {
              type: 'user',
              message: { role: 'user', content: message }
            }),
          emitEvent,
          turnId
        )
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
          status:
            pendingApprovals.size > 0
              ? 'waiting_approval'
              : decision === 'allow'
                ? 'running'
                : 'idle',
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

      if (configId === 'mode') {
        const targetTier = value === 'dontAsk' ? value : normalizePermissionTier(value, 'claude')
        if (!targetTier) {
          return err(
            createHarborError('INVALID_ARGUMENT', `Unsupported Claude permission mode "${value}"`)
          )
        }
        const changed = targetTier !== currentMode
        currentMode = targetTier
        if (changed) {
          const writeRes = await writeJsonLine(proc, {
            type: 'control_request',
            request: {
              subtype: 'set_permission_mode',
              mode: targetTier === 'dontAsk' ? targetTier : toClaudeNativeMode(targetTier)
            }
          })
          if (!writeRes.ok) {
            return writeRes
          }
        }
        if (targetTier === 'bypass' && pendingApprovals.size > 0) {
          for (const reqId of [...pendingApprovals.keys()]) {
            pendingApprovals.delete(reqId)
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
        const updated = buildCurrentConfigOptions()
        emitEvent({ type: 'config.updated', options: updated })
        syncMeta()
        return ok(updated)
      }

      if (configId === 'model') {
        const trimmed = value.trim()
        const normalizedModel =
          trimmed === '' || trimmed === CLI_DEFAULT ? undefined : trimmed
        if (normalizedModel !== undefined && !SAFE_MODEL_ID_RE.test(normalizedModel)) {
          return err(
            createHarborError('INVALID_ARGUMENT', `Invalid Claude model identifier "${value}"`)
          )
        }
        if (normalizedModel !== currentModel) {
          currentModel = normalizedModel
          if (!options.argsOverride && !replyOnly) {
            pendingConfigRespawn = true
          } else if (normalizedModel) {
            void writeJsonLine(proc, {
              type: 'control_request',
              request: { subtype: 'set_model', model: normalizedModel }
            }).catch(() => {})
          }
        }
        const updated = buildCurrentConfigOptions()
        emitEvent({ type: 'config.updated', options: updated })
        syncMeta()
        return ok(updated)
      }

      if (configId === 'speed' && [CLI_DEFAULT, 'standard', 'fast'].includes(value) && !options.argsOverride && !replyOnly) {
        speed = value === CLI_DEFAULT ? undefined : value
        pendingConfigRespawn = true
        const updated = buildCurrentConfigOptions()
        emitEvent({ type: 'config.updated', options: updated })
        syncMeta()
        return ok(updated)
      }
      if (configId === 'thought_level') {
        const trimmed = value.trim()
        const normalizedEffort =
          trimmed === '' || trimmed === CLI_DEFAULT ? undefined : trimmed
        if (normalizedEffort !== undefined && !CLAUDE_EFFORT_SET.has(normalizedEffort)) {
          return err(
            createHarborError(
              'INVALID_ARGUMENT',
              `Unsupported Claude reasoning effort "${value}" (expected one of: ${CLAUDE_EFFORT_LEVELS.join(', ')})`
            )
          )
        }
        if (normalizedEffort !== currentEffort) {
          currentEffort = normalizedEffort
          if (!options.argsOverride && !replyOnly) {
            pendingConfigRespawn = true
          }
        }
        const updated = buildCurrentConfigOptions()
        emitEvent({ type: 'config.updated', options: updated })
        syncMeta()
        return ok(updated)
      }

      return err(
        createHarborError('INVALID_ARGUMENT', `Unsupported Claude config option "${configId}"`)
      )
    },

    async stop(): Promise<Result<void>> {
      try {
        await proc.terminate()
      } finally {
        for (const unsub of procUnsubscribers.splice(0)) {
          unsub()
        }
      }
      return ok(undefined)
    },

    async detach(): Promise<void> {
      syncMeta()
      await proc.detach()
      for (const unsub of procUnsubscribers.splice(0)) {
        unsub()
      }
    },

    onEvent(listener: (event: AgentEvent) => void): () => void {
      return emitter.subscribe(listener)
    }
  }

  return session
}

export async function spawnModernClaudeSession(
  options: StructuredAgentSpawnOptions,
  driverOpts: {
    readonly resolvedCommand: string
    readonly effortProbeTimeoutMs: number
    readonly startupFallbackTimeoutMs: number
  }
): Promise<ModernClaudeSpawnOutcome> {
  const command = driverOpts.resolvedCommand
  const args = buildModernClaudeArgs(options)
  const env = options.env ? { ...process.env, ...options.env } : process.env
  const resumeId = options.replyOnly ? undefined : options.resumeExternalSessionId?.trim()

  const initialUsageBaseline = resumeId
    ? await readClaudeSessionUsageBaseline(resumeId, options.cwd, { env })
    : undefined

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
      externalSessionId: resumeId ?? null,
      custom: { driver: 'modern-stream' }
    },
    missingCommandHint: `Executable "${command}" was not found on PATH. Install it or specify a command override.`,
    launchErrorPrefix: 'Failed to launch Claude CLI: '
  })
  if (!spawned.ok) {
    return { ok: false, error: spawned.error }
  }
  const proc = spawned.value

  const negotiatingEffort = !options.argsOverride && args.includes('--effort')
  const probe = await waitForClaudeStartupReadiness(
    proc, negotiatingEffort ? driverOpts.effortProbeTimeoutMs : driverOpts.startupFallbackTimeoutMs
  )
  if (!probe.ok) {
    return { ok: false, error: probe.error }
  }

  if (probe.value.exited) {
    const stderr = probe.value.bufferedStderr
    const detail = stderr.length > 0 ? `: ${stderr}` : ''
    const fallbackToLegacy =
      negotiatingEffort &&
      !probe.value.bufferedStdout.some(chunk => chunk.data.byteLength > 0) &&
      isUnsupportedEffortFlagError(stderr)
    return {
      ok: false,
      error: createHarborError(
        'UNAVAILABLE',
        `Claude CLI exited during startup (${formatExitSuffix(probe.value.exitCode, probe.value.exitSignal)})${detail}`
      ),
      fallbackToLegacy
    }
  }

  const session = createModernClaudeSession(proc, options.sessionId, {
    command,
    cwd: options.cwd,
    workspaceId: options.workspaceId,
    env,
    processHost: options.processHost,
    argsOverride: options.argsOverride,
    attachmentDir: options.attachmentDir,
    systemContext: options.systemContext,
    startupFallbackTimeoutMs: driverOpts.startupFallbackTimeoutMs,
    initialSafetyMode: options.replyOnly ? 'plan' : options.safetyMode,
    initialModel: options.model,
    initialNativeMode: options.nativeLaunchMode,
    initialSpeed: options.speed,
    initialEffort: options.effort,
    replyOnly: options.replyOnly,
    resumeExternalSessionId: resumeId,
    initialUsageBaseline,
    bufferedStdout: probe.value.bufferedStdout,
    bufferedStderr: probe.value.bufferedStderr
  })

  if (options.initialPrompt !== undefined && options.initialPrompt.length > 0) {
    const turnRes = await session.sendTurn(options.initialPrompt)
    if (!turnRes.ok) {
      await session.stop()
      return { ok: false, error: turnRes.error }
    }
  }

  return { ok: true, value: session }
}

export async function attachModernClaudeSession(
  options: StructuredAgentAttachOptions,
  startupFallbackTimeoutMs: number
): Promise<Result<IStructuredAgentSession>> {
  const attached = await options.processHost.attach(
    options.hostedProcess.sessionId,
    options.hostedProcess.meta.ackSeq ?? 0
  )
  if (!attached.ok) {
    return attached
  }
  const proc = wrapHostedPipeProcess(attached.value, options.processHost)
  const env = options.env ? { ...process.env, ...options.env } : process.env
  return ok(
    createModernClaudeSession(proc, options.hostedProcess.sessionId, {
      command: attached.value.info.meta.command ?? 'claude',
      cwd: options.cwd,
      workspaceId: options.workspaceId,
      env,
      processHost: options.processHost,
      startupFallbackTimeoutMs,
      reattachFrom: attached.value.info
    })
  )
}
