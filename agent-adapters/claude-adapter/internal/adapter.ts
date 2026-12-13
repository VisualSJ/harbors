import { spawn, type ChildProcess } from 'node:child_process'
import {
  createHarborError,
  err,
  ok,
  type AgentAdapterManifest,
  type AgentEvent,
  type AgentStatus,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type RequestId,
  type Result,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import {
  createBufferedEventEmitter,
  createLineParser,
  normalizeStatusTransition
} from '../../event-normalizer/index.js'
import { createClaudeParserState, parseClaudeStreamMessage } from './parser.js'

function buildClaudeArgs(options: StructuredAgentSpawnOptions): readonly string[] {
  if (options.argsOverride !== undefined) {
    return options.argsOverride
  }
  const args = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose']
  if (options.resumeExternalSessionId && options.resumeExternalSessionId.trim().length > 0) {
    args.push('--resume', options.resumeExternalSessionId.trim())
  }
  if (options.model !== undefined && options.model.length > 0) {
    args.push('--model', options.model)
  }
  return args
}

function writeJsonLine(child: ChildProcess, payload: unknown): Promise<Result<void>> {
  return new Promise((resolve) => {
    if (child.stdin === null || child.stdin.destroyed || !child.stdin.writable) {
      resolve(err(createHarborError('CONFLICT', 'Claude process stdin is not writable')))
      return
    }
    const line = `${JSON.stringify(payload)}\n`
    child.stdin.write(line, 'utf8', (writeErr) => {
      if (writeErr) {
        resolve(
          err(
            createHarborError('INTERNAL', `Failed writing to Claude stdin: ${writeErr.message}`)
          )
        )
        return
      }
      resolve(ok(undefined))
    })
  })
}

const STARTUP_SETTLE_MS = 60
const MAX_STARTUP_STDERR_BYTES = 4096

function formatExitSuffix(code: number | null, signal: NodeJS.Signals | null): string {
  if (code !== null) {
    return `code ${code}`
  }
  if (signal !== null) {
    return `signal ${signal}`
  }
  return 'unknown exit'
}

function createClaudeSession(
  child: ChildProcess,
  options: StructuredAgentSpawnOptions,
  bufferedStdout: readonly Buffer[] = []
): IStructuredAgentSession {
  const emitter = createBufferedEventEmitter<AgentEvent>()
  const parserState = createClaudeParserState('turn-1')
  let turnCounter = 0
  let currentStatus: AgentStatus = 'idle'
  let exited = false
  let exitPromiseResolve: (() => void) | null = null
  const exitPromise = new Promise<void>((resolve) => {
    exitPromiseResolve = resolve
  })

  const emitEvent = (event: AgentEvent): void => {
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

  const lineParser = createLineParser(
    (parsed) => {
      const events = parseClaudeStreamMessage(parsed, parserState)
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

  emitEvent({
    type: 'agent.detected',
    agentKind: 'claude',
    mode: 'structured',
    confidence: 1,
    detectedBy: 'adapter'
  })

  if (options.resumeExternalSessionId && options.resumeExternalSessionId.trim().length > 0) {
    emitEvent({
      type: 'agent.session_bound',
      externalSessionId: options.resumeExternalSessionId.trim(),
      resumable: true
    })
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    lineParser.push(chunk)
  })
  for (const chunk of bufferedStdout) {
    lineParser.push(chunk)
  }

  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8').trim()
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
    if (exited) {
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
    exitPromiseResolve?.()
  }

  child.once('close', (code) => {
    handleExit(code)
  })

  child.once('error', (spawnErr) => {
    emitEvent({
      type: 'session.status',
      status: 'error',
      reason: spawnErr.message
    })
    handleExit(null)
  })

  const session: IStructuredAgentSession = {
    sessionId: options.sessionId,
    agentKind: 'claude',

    async sendTurn(
      content: string,
      turnOptions?: { readonly interrupt?: boolean }
    ): Promise<Result<void>> {
      if (exited) {
        return err(createHarborError('CONFLICT', 'Claude session has already exited'))
      }

      if (turnOptions?.interrupt && content.trim() === '') {
        return writeJsonLine(child, {
          type: 'control_request',
          request: { subtype: 'interrupt' }
        })
      }

      if (turnOptions?.interrupt) {
        const interruptRes = await writeJsonLine(child, {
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
      emitEvent({ type: 'turn.started', turnId, userPrompt: content })
      emitEvent({ type: 'session.status', status: 'running' })

      return writeJsonLine(child, {
        type: 'user',
        message: { role: 'user', content }
      })
    },

    async resolveApproval(
      requestId: RequestId,
      decision: 'allow' | 'deny',
      reason?: string
    ): Promise<Result<void>> {
      if (exited) {
        return err(createHarborError('CONFLICT', 'Claude session has already exited'))
      }
      const writeRes = await writeJsonLine(child, {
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
      emitEvent({
        type: 'session.status',
        status: decision === 'allow' ? 'running' : 'idle',
        ...(reason !== undefined ? { reason } : {})
      })
      return ok(undefined)
    },

    async stop(): Promise<Result<void>> {
      if (exited) {
        return ok(undefined)
      }
      try {
        child.stdin?.end()
        child.kill('SIGTERM')
      } catch {
        // Process may already be terminating.
      }
      const killTimer = setTimeout(() => {
        if (!exited) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore kill race.
          }
        }
      }, 2000)
      killTimer.unref()
      await exitPromise
      clearTimeout(killTimer)
      return ok(undefined)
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
  description: 'Anthropic coding agent for deep codebase reasoning and edits',
  defaultCommand: 'claude',
  supportsStructured: true,
  supportsPty: true,
  supportsInterrupt: true,
  supportsResume: true,
  installHint: 'npm install -g @anthropic-ai/claude-code',
  source: 'builtin'
}

export function createClaudeAdapter(): IAgentAdapter {
  return {
    kind: 'claude',
    supportsStructured: true,
    manifest: CLAUDE_MANIFEST,

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const command = options.commandOverride ?? 'claude'
      const args = buildClaudeArgs(options)
      const env = options.env ? { ...process.env, ...options.env } : process.env

      let child: ChildProcess
      try {
        child = spawn(command, args, {
          cwd: options.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      } catch (spawnErr) {
        const message = spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
        return err(createHarborError('UNAVAILABLE', `Failed to spawn Claude CLI: ${message}`))
      }

      // Prevent unhandled EPIPE errors if the child exits immediately while writing.
      child.stdin?.on('error', () => {})

      let startupStderrBytes = 0
      const startupStderrChunks: string[] = []
      const bufferedStdout: Buffer[] = []
      let earlyExited = false
      let earlyExitCode: number | null = null
      let earlyExitSignal: NodeJS.Signals | null = null
      let resolveEarlyExit: (() => void) | null = null
      const earlyExitPromise = new Promise<void>((resolve) => {
        resolveEarlyExit = resolve
      })

      const onStartupStdout = (chunk: Buffer): void => {
        bufferedStdout.push(chunk)
      }
      const onStartupStderr = (chunk: Buffer): void => {
        if (startupStderrBytes < MAX_STARTUP_STDERR_BYTES) {
          const remaining = MAX_STARTUP_STDERR_BYTES - startupStderrBytes
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
          startupStderrBytes += slice.length
          startupStderrChunks.push(slice.toString('utf8'))
        }
      }
      const onEarlyClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        earlyExited = true
        earlyExitCode = code
        earlyExitSignal = signal
        resolveEarlyExit?.()
      }

      child.stdout?.on('data', onStartupStdout)
      child.stderr?.on('data', onStartupStderr)
      child.once('close', onEarlyClose)

      const detachStartupListeners = (): void => {
        child.stdout?.off('data', onStartupStdout)
        child.stderr?.off('data', onStartupStderr)
        child.off('close', onEarlyClose)
      }

      const spawnReady = await new Promise<Result<void>>((resolve) => {
        const onSpawn = (): void => {
          child.off('error', onError)
          resolve(ok(undefined))
        }
        const onError = (spawnErr: NodeJS.ErrnoException): void => {
          child.off('spawn', onSpawn)
          const hint =
            spawnErr.code === 'ENOENT'
              ? `Executable "${command}" was not found on PATH. Install it or specify a command override.`
              : spawnErr.message
          resolve(err(createHarborError('UNAVAILABLE', `Failed to launch Claude CLI: ${hint}`)))
        }
        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
      if (!spawnReady.ok) {
        detachStartupListeners()
        return spawnReady
      }

      // Brief settle window to catch immediate startup crashes (bad flags, broken runtime, etc.)
      if (!earlyExited) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, STARTUP_SETTLE_MS)
          timer.unref()
          void earlyExitPromise.then(() => {
            clearTimeout(timer)
            resolve()
          })
        })
      }

      detachStartupListeners()

      if (earlyExited) {
        const stderrText = startupStderrChunks.join('').trim()
        const detail = stderrText.length > 0 ? `: ${stderrText}` : ''
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Claude CLI exited during startup (${formatExitSuffix(earlyExitCode, earlyExitSignal)})${detail}`
          )
        )
      }

      const session = createClaudeSession(child, options, bufferedStdout)

      if (options.initialPrompt !== undefined && options.initialPrompt.length > 0) {
        const turnRes = await session.sendTurn(options.initialPrompt)
        if (!turnRes.ok) {
          await session.stop()
          return turnRes
        }
      }

      return ok(session)
    }
  }
}
