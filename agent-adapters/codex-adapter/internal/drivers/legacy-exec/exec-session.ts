import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  createHarborError,
  err,
  ok,
  type AgentConfigOption,
  type AgentEvent,
  type IProcessHostClient,
  type IStructuredAgentSession,
  type PermissionTier,
  type ResolvedChatAttachment,
  type Result,
  type SessionId,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions,
  type WorkspaceId
} from '@harbor/contracts'
import {
  asRecord,
  attachmentPrompt,
  attachmentText,
  publicTurn,
  readAttachments,
  createBufferedEventEmitter,
  createLineParser,
  spawnPipeProcess,
  wrapHostedPipeProcess,
  type ManagedPipeProcess
} from '../../../../event-normalizer/index.js'
import { resolveCodexBinary } from '../../binary.js'
import {
  codexConfig,
  codexModeOption,
  codexPermissionArgs,
  parseCodexPermissionChoice,
  type CodexConfigController
} from '../../config.js'
import { isCodexThreadId } from '../../thread-id.js'
import { createCodexParserState, parseCodexJsonLine } from './parser.js'

export { isCodexThreadId }

type Finished = Extract<AgentEvent, { type: 'turn.finished' }>

interface CodexPrompt {
  content: string
  stdin: string
  attachments?: readonly ResolvedChatAttachment[]
  clientMessageId?: string
}

interface Execution {
  readonly proc: ManagedPipeProcess
  readonly done: Promise<void>
  readonly begin: (prompt: CodexPrompt) => Promise<Result<void>>
  started: boolean
  interrupted: boolean
}

function execArgs(
  init: CodexControllerInit,
  images: readonly string[],
  thread?: string,
  readOnly = false,
  safetyMode?: PermissionTier
) {
  const { argsOverride, effort, isBotHome, model, replyOnly } = init
  if (argsOverride) return argsOverride
  const configArgs = init.config?.args()
  if (replyOnly) {
    const args = ['exec', '--ephemeral', '--json', '--skip-git-repo-check']
    if (configArgs) args.push(...configArgs)
    else {
      if (model) args.push('--model', model)
      if (effort) args.push('--effort', effort)
    }
    args.push(
      '-c',
      'sandbox_mode="read-only"',
      '-c',
      'approval_policy="never"',
      '-c',
      'features.shell_tool=false',
      '-c',
      'features.plugins=false',
      '-c',
      'features.memories=false'
    )
    args.push('-')
    return args
  }
  const args = thread ? ['exec', 'resume', '--json'] : ['exec', '--json']
  // Harbors creates bot homes for memory and instructions outside Git.
  if (isBotHome) args.push('--skip-git-repo-check')
  if (configArgs) args.push(...configArgs)
  else {
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
  }
  if (readOnly) args.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"')
  else if (safetyMode) args.push(...codexPermissionArgs(safetyMode))
  for (const imgPath of images) args.push('-i', imgPath)
  // End the variadic image list before positional arguments, including stdin's "-".
  if (thread || images.length) args.push('--')
  if (thread) args.push(thread)
  args.push('-')
  return args
}

async function available(command: string, cwd: string, env: NodeJS.ProcessEnv) {
  const paths = command.includes(path.sep) ? [''] : (env.PATH ?? '').split(path.delimiter)
  for (const dir of paths) {
    const candidate = path.resolve(cwd, dir, command)
    try {
      await access(candidate, constants.X_OK)
      if ((await stat(candidate)).isFile()) return true
    } catch {
      /* keep searching PATH */
    }
  }
  return false
}

async function terminateExecution(run: Execution) {
  run.interrupted = true
  await run.proc.terminate(true)
  await run.done
}

interface CodexControllerInit {
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly command: string
  readonly env: NodeJS.ProcessEnv
  readonly rawEnv?: Readonly<Record<string, string>>
  readonly processHost?: IProcessHostClient
  readonly config?: CodexConfigController
  readonly isBotHome?: boolean
  readonly replyOnly?: boolean
  readonly model?: string
  readonly effort?: string
  readonly initialSafetyMode?: PermissionTier
  readonly argsOverride?: readonly string[]
  readonly initialThread?: string
  readonly initialCount?: number
}

function createCodexSessionHandle(init: CodexControllerInit) {
  const events = createBufferedEventEmitter<AgentEvent>()
  let thread = init.initialThread
  let active: Execution | undefined
  let launching = false
  let stopped = false
  let detached = false
  let count = init.initialCount ?? 0
  let explicitSafetyMode: PermissionTier | undefined = init.initialSafetyMode
  const buildOptions = (): readonly AgentConfigOption[] => [
    ...(init.config?.options().filter(option => option.id !== 'speed') ?? []),
    codexModeOption(explicitSafetyMode)
  ]
  const unavailable = (reason: string) => err(createHarborError('UNAVAILABLE', reason))
  const conflict = (reason: string) => err(createHarborError('CONFLICT', reason))

  function bindExecution(
    proc: ManagedPipeProcess,
    turnId: string,
    promptStarted: boolean,
    pendingFinish?: Finished
  ): { readonly run: Execution; readonly getDiagnostic: () => string } {
    const state = createCodexParserState(turnId)
    let finish = pendingFinish
    let diagnostic = ''
    let failure = ''
    let settle!: () => void
    const done = new Promise<void>((resolve) => {
      settle = resolve
    })
    const syncMeta = (ackSeq?: number): void => {
      proc.updateMeta(
        {
          kind: 'pipe',
          agentKind: 'codex',
          workspaceId: init.workspaceId,
          cwd: init.cwd,
          command: init.command,
          externalSessionId: thread ?? null,
          turnId,
          configOptions: buildOptions(),
          custom: {
            driver: 'legacy-exec',
            count,
            status: run.started ? 'running' : 'idle',
            pendingFinish: finish
          }
        },
        ackSeq
      )
    }

    const run: Execution = {
      proc,
      done,
      started: promptStarted,
      interrupted: false,
      async begin({ content, stdin, attachments, clientMessageId }) {
        run.started = true
        syncMeta()
        events.emit({
          type: 'turn.started',
          turnId,
          ...publicTurn(content, attachments, clientMessageId)
        })
        events.emit({ type: 'session.status', status: 'running' })
        let result: Result<void>
        try {
          result = await proc.write(stdin)
          if (result.ok) result = await proc.endStdin()
        } catch {
          result = unavailable('Codex input unavailable')
        }
        if (!result.ok) {
          failure = result.error.message
          await terminateExecution(run)
          return result
        }
        return result
      }
    }
    active = run

    function note(text: string) {
      diagnostic = (diagnostic + text).slice(-4096)
    }

    const lines = createLineParser((raw) => {
      if (!run.started || stopped || detached || run.interrupted) return
      const record = asRecord(raw)
      if (record?.type === 'turn.started') return
      if (record?.type === 'error') {
        note(String(record.message ?? 'Codex error'))
        return
      }
      for (const event of parseCodexJsonLine(raw, state)) {
        if (event.type === 'turn.finished') {
          finish = event
          continue
        }
        if (event.type === 'session.status') continue
        if (event.type === 'agent.session_bound') {
          thread = event.externalSessionId
          syncMeta()
        }
        if (event.type === 'approval.requested') {
          failure = init.replyOnly
            ? 'Tool or permission request is forbidden in replyOnly mode'
            : 'Codex exec cannot answer interactive approvals. Use a terminal session.'
          void terminateExecution(run)
          return
        }
        if (init.replyOnly && event.type === 'tool.started') {
          failure = 'Tool invocation is forbidden in replyOnly mode'
          void terminateExecution(run)
          return
        }
        events.emit(event)
      }
    }, note)

    proc.onStdout((chunk) => {
      lines.push(Buffer.from(chunk.data))
      const endsWithNewline = chunk.data.length > 0 && chunk.data[chunk.data.length - 1] === 0x0a
      if (chunk.seq !== undefined && endsWithNewline) {
        syncMeta(chunk.seq)
      }
    })
    proc.onStderr((chunk) => {
      note(Buffer.from(chunk.data).toString('utf8'))
    })
    proc.onClose((code, signal) => {
      lines.flush()
      if (active === run) active = undefined
      if (!stopped && !detached && !proc.isDetached() && run.started) {
        const message =
          failure || diagnostic.trim() || 'Codex exited without a result (' + (signal ?? code) + ')'
        const failed: Finished = {
          type: 'turn.finished',
          turnId,
          outcome: 'failed',
          errorMessage: message
        }
        let result = failed
        if (!failure && run.interrupted) {
          result = { type: 'turn.finished', turnId, outcome: 'interrupted' }
        } else if (!failure && finish && (code === 0 || finish.outcome === 'failed')) {
          result = finish
        }
        events.emit(result)
        events.emit(
          result.outcome === 'failed'
            ? {
                type: 'session.status',
                status: 'error',
                ...(result.errorMessage ? { reason: result.errorMessage } : {})
              }
            : { type: 'session.status', status: 'idle' }
        )
      }
      settle()
    })

    return {
      run,
      getDiagnostic: () => failure || diagnostic.trim()
    }
  }

  async function launch(
    content?: string,
    attachments: readonly ResolvedChatAttachment[] = [],
    readOnly = false,
    clientMessageId?: string
  ): Promise<Result<void>> {
    launching = true
    try {
      const images: string[] = []
      let prompt: CodexPrompt | undefined
      if (content !== undefined) {
        const parts = [content.trim() ? content : attachmentPrompt]
        if (attachments.length) {
          const files = await readAttachments(attachments.filter((a) => a.kind === 'file'))
          if (!files.ok) return files
          if (stopped) return conflict('Codex session has stopped')
          for (const file of files.value) {
            if (file.type !== 'image') parts.push(attachmentText(file))
          }
          for (const attachment of attachments) {
            if (attachment.kind !== 'image') continue
            if (init.argsOverride) {
              return err(
                createHarborError('INVALID_ARGUMENT', 'Custom Codex arguments cannot attach images')
              )
            }
            images.push(attachment.path)
          }
        }
        prompt = {
          content,
          stdin: parts.join('\n\n'),
          attachments,
          ...(clientMessageId ? { clientMessageId } : {})
        }
        if (active) {
          return await active.begin(prompt)
        }
      }
      const args = execArgs(init, images, thread, readOnly, explicitSafetyMode)
      const turnId = 'codex-turn-' + ++count

      const spawned = await spawnPipeProcess({
        sessionId: init.sessionId,
        command: init.command,
        args,
        cwd: init.cwd,
        env: init.env,
        processHost: init.processHost,
        detachedProcessGroup: process.platform !== 'win32',
        meta: {
          kind: 'pipe',
          agentKind: 'codex',
          workspaceId: init.workspaceId,
          cwd: init.cwd,
          command: init.command,
          args,
          externalSessionId: thread ?? null,
          turnId,
          custom: { driver: 'legacy-exec', count }
        },
        missingCommandHint: 'Executable "' + init.command + '" was not found on PATH.',
        launchErrorPrefix: 'Failed to launch Codex: '
      })
      if (!spawned.ok) {
        return unavailable('Could not start Codex: ' + spawned.error.message)
      }

      const proc = spawned.value
      const { run, getDiagnostic } = bindExecution(proc, turnId, prompt !== undefined)
      const res = await proc.waitForSpawn()
      if (!res.ok) {
        if (active === run) active = undefined
        return res
      }
      if (prompt !== undefined && !stopped) {
        return await run.begin(prompt)
      } else if (prompt === undefined) {
        await Promise.race([run.done, new Promise<void>((resolve) => setTimeout(resolve, 100))])
        if (active !== run) {
          const sig = proc.getExitSignal()
          const exit = sig ? 'signal ' + sig : 'code ' + proc.getExitCode()
          const detail = getDiagnostic()
          return unavailable('Codex CLI exited during startup (' + exit + '): ' + detail)
        }
      }
      return ok(undefined)
    } finally {
      launching = false
    }
  }

  const session: IStructuredAgentSession = {
    sessionId: init.sessionId,
    agentKind: 'codex',
    setConfigOption: !init.argsOverride
      ? async (id: string, value: string) => {
          if (stopped || active) return conflict('Codex must be idle to change settings')
          if (id === 'mode') {
            const parsed = parseCodexPermissionChoice(value)
            if (!parsed) {
              return err(createHarborError('INVALID_ARGUMENT', `Unsupported Codex mode "${value}"`))
            }
            explicitSafetyMode = parsed
            const updated = buildOptions()
            events.emit({ type: 'config.updated', options: updated })
            return ok(updated)
          }
          if (id === 'speed' || !init.config || !init.config.update(id, value)) {
            return err(createHarborError('INVALID_ARGUMENT', 'Unsupported Codex option'))
          }
          const updated = buildOptions()
          events.emit({ type: 'config.updated', options: updated })
          return ok(updated)
        }
      : undefined,
    async sendTurn(content, request) {
      if (stopped) return conflict('Codex session has stopped')
      if (request?.interrupt) {
        if (!active?.started || active.interrupted) return conflict('No running Codex turn')
        await terminateExecution(active)
        return ok(undefined)
      }
      if (!content.trim() && !request?.attachments?.length) {
        return err(createHarborError('INVALID_ARGUMENT', 'A prompt is required'))
      }
      if (launching || active?.started) return conflict('Codex is already running a turn')
      if (request?.readOnly && init.argsOverride) {
        return conflict('Custom Codex arguments cannot enforce read-only mode')
      }
      return launch(content, request?.attachments, request?.readOnly, request?.clientMessageId)
    },
    async resolveApproval() {
      return conflict('Codex exec cannot answer interactive approvals')
    },
    async stop() {
      stopped = true
      if (active) await terminateExecution(active)
      return ok(undefined)
    },
    async detach() {
      detached = true
      if (active) {
        await active.proc.detach()
      }
    },
    onEvent: events.subscribe
  }

  return { session, events, launch, bindExecution, buildOptions }
}

// exec consumes one raw prompt through EOF. The logical session owns at most
// one execution at a time and retains the CLI thread ID between executions.
export async function createExecSession(
  options: StructuredAgentSpawnOptions
): Promise<Result<IStructuredAgentSession>> {
  const env = { ...process.env, ...options.env }
  if (options.speed) return err(createHarborError('UNAVAILABLE', 'Speed selection requires Codex app-server'))
  if (!options.replyOnly && options.codexNetwork && (options.safetyMode === 'auto' || options.safetyMode === 'accept-edits')) {
    return err(createHarborError('UNAVAILABLE', 'Codex 沙箱网络设置需要 app-server，无法降级至 legacy-exec'))
  }
  const resolvedDefault = options.commandOverride ? null : await resolveCodexBinary({ env })
  const command = options.commandOverride ?? resolvedDefault ?? 'codex'
  const thread = options.resumeExternalSessionId?.trim()
  if (thread && !options.commandOverride && !options.argsOverride && !isCodexThreadId(thread)) {
    return err(createHarborError('INVALID_ARGUMENT', 'Expected a Codex thread UUID to resume'))
  }

  const config = options.argsOverride ? undefined : await codexConfig(env.CODEX_HOME, options.model)
  if (options.effort) config?.update('thought_level', options.effort)

  const controller = createCodexSessionHandle({
    sessionId: options.sessionId,
    workspaceId: options.workspaceId,
    cwd: options.cwd,
    command,
    env,
    rawEnv: options.env,
    processHost: options.processHost,
    config,
    isBotHome: options.isBotHome,
    replyOnly: options.replyOnly,
    model: options.model,
    effort: options.effort,
    initialSafetyMode: options.replyOnly ? 'plan' : options.safetyMode,
    argsOverride: options.argsOverride,
    initialThread: options.replyOnly ? undefined : thread
  })

  controller.events.emit({
    type: 'agent.detected',
    attachmentCapabilities: { images: !options.argsOverride, files: true },
    agentKind: 'codex',
    mode: 'structured',
    confidence: 1,
    detectedBy: 'adapter'
  })
  if (!options.argsOverride) {
    controller.events.emit({ type: 'config.updated', options: controller.buildOptions() })
  }
  if (thread) {
    controller.events.emit({
      type: 'agent.session_bound',
      externalSessionId: thread,
      resumable: true
    })
  }

  if (options.initialPrompt?.trim() || options.argsOverride) {
    const res = await controller.launch(
      options.initialPrompt?.trim() ? options.initialPrompt : undefined
    )
    if (!res.ok) return res
  } else if (!(await available(command, options.cwd, env))) {
    return err(
      createHarborError(
        'UNAVAILABLE',
        'Executable "' +
          command +
          '" was not found on PATH. Install it or specify a command override.'
      )
    )
  }

  return ok(controller.session)
}

export async function attachExecSession(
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
  const command = meta.command ?? 'codex'
  const env = options.env ? { ...process.env, ...options.env } : process.env
  const config = await codexConfig(env.CODEX_HOME)

  const controller = createCodexSessionHandle({
    sessionId: options.hostedProcess.sessionId,
    workspaceId: options.workspaceId,
    cwd: options.cwd,
    command,
    env,
    rawEnv: options.env,
    processHost: options.processHost,
    config,
    isBotHome: options.isBotHome,
    initialThread: meta.externalSessionId ?? undefined,
    initialCount: typeof custom?.count === 'number' ? custom.count : 1
  })

  controller.bindExecution(
    proc,
    meta.turnId ?? 'codex-turn-1',
    true,
    (custom?.pendingFinish as Finished | undefined)?.turnId === meta.turnId
      ? (custom?.pendingFinish as Finished | undefined)
      : undefined
  )
  return ok(controller.session)
}
