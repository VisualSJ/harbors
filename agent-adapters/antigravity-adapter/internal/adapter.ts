import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  createHarborError,
  err,
  ok,
  type AgentAdapterManifest,
  type AgentConfigOption,
  type AgentEvent,
  type AgentStatus,
  type ExternalAgentSessionSummary,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type RequestId,
  type Result,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import {
  asRecord,
  asString,
  createBufferedEventEmitter,
  createLineParser,
  normalizeAcpConfigOptions,
  normalizeStatusTransition
} from '../../event-normalizer/index.js'
import {
  createAntigravityAcpState,
  encodeAntigravityJsonRpcError,
  encodeAntigravityJsonRpcNotification,
  encodeAntigravityJsonRpcRequest,
  encodeAntigravityJsonRpcResponse,
  finalizeLoadedTurns,
  parseAntigravityAcpMessage,
  resetActiveMessageStreams,
  type JsonRpcId
} from './parser.js'

const MAX_STARTUP_STDERR_BYTES = 4096
const INITIALIZE_TIMEOUT_MS = 8000
const SESSION_NEW_TIMEOUT_MS = 12000

const ANTIGRAVITY_MANIFEST: AgentAdapterManifest = {
  kind: 'antigravity',
  displayName: 'Antigravity (agy)',
  description: 'Interactive coding agent by Google with tool approvals and multi-turn chat',
  defaultCommand: 'agy',
  supportsStructured: true,
  supportsPty: true,
  supportsConfig: true,
  supportsInterrupt: true,
  supportsResume: true,
  supportsExternalDiscovery: true,
  installHint: 'Install Antigravity CLI (agy) and ensure ~/.local/bin is on PATH',
  source: 'builtin'
}

function buildAntigravityArgs(options: StructuredAgentSpawnOptions): readonly string[] {
  if (options.argsOverride !== undefined) {
    return options.argsOverride
  }
  return ['acp']
}

function buildEnhancedEnv(
  overrideEnv?: Readonly<Record<string, string>>
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = overrideEnv
    ? { ...process.env, ...overrideEnv }
    : { ...process.env }

  const existing = (merged.PATH ?? '')
    .split(path.delimiter)
    .filter((entry) => entry.trim().length > 0)
  const extraDirs = [
    path.join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  const seen = new Set(existing.map((entry) => path.resolve(entry)))
  for (const dir of extraDirs) {
    const resolved = path.resolve(dir)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      existing.push(dir)
    }
  }
  merged.PATH = existing.join(path.delimiter)
  return merged
}

function writeFrame(child: ChildProcess, frame: string): Promise<Result<void>> {
  return new Promise((resolve) => {
    if (child.stdin === null || child.stdin.destroyed || !child.stdin.writable) {
      resolve(err(createHarborError('CONFLICT', 'Antigravity process stdin is not writable')))
      return
    }
    child.stdin.write(frame, 'utf8', (writeErr) => {
      if (writeErr) {
        resolve(
          err(
            createHarborError(
              'INTERNAL',
              `Failed writing to Antigravity stdin: ${writeErr.message}`
            )
          )
        )
        return
      }
      resolve(ok(undefined))
    })
  })
}

async function terminateChild(
  child: ChildProcess,
  exitPromise: Promise<void>,
  isExited: () => boolean
): Promise<void> {
  if (isExited()) {
    return
  }
  try {
    child.stdin?.end()
    child.kill('SIGTERM')
  } catch {
    // Process may already be terminating.
  }
  const killTimer = setTimeout(() => {
    if (!isExited()) {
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
}

function formatExitSuffix(code: number | null, signal: NodeJS.Signals | null): string {
  if (code !== null) {
    return `code ${code}`
  }
  if (signal !== null) {
    return `signal ${signal}`
  }
  return 'unknown exit'
}

export function createAntigravityAdapter(): IAgentAdapter {
  return {
    kind: 'antigravity',
    supportsStructured: true,
    manifest: ANTIGRAVITY_MANIFEST,

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const command = options.commandOverride ?? 'agy'
      const args = buildAntigravityArgs(options)
      const env = buildEnhancedEnv(options.env)

      let child: ChildProcess
      try {
        child = spawn(command, args, {
          cwd: options.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      } catch (spawnErr) {
        const message = spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
        return err(
          createHarborError('UNAVAILABLE', `Failed to spawn Antigravity CLI: ${message}`)
        )
      }

      // Prevent unhandled EPIPE errors if the child exits immediately while writing.
      child.stdin?.on('error', () => {})

      let startupPhase = true
      let startupStderrBytes = 0
      const startupStderrChunks: string[] = []
      const getStartupStderr = (): string => startupStderrChunks.join('').trim()

      let exited = false
      let exitCode: number | null = null
      let exitSignal: NodeJS.Signals | null = null
      let exitPromiseResolve: (() => void) | null = null
      const exitPromise = new Promise<void>((resolve) => {
        exitPromiseResolve = resolve
      })

      let runtimeMessageHandler: ((parsed: unknown) => void) | null = null
      let runtimeNonJsonHandler: ((line: string) => void) | null = null
      let runtimeStderrHandler: ((text: string) => void) | null = null
      let runtimeExitHandler: ((code: number | null) => void) | null = null
      const earlyRuntimeMessages: unknown[] = []

      const pendingStartupRpc = new Map<
        JsonRpcId,
        (msg: Record<string, unknown>) => void
      >()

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

      child.stdout?.on('data', (chunk: Buffer) => {
        lineParser.push(chunk)
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        if (startupPhase) {
          if (startupStderrBytes < MAX_STARTUP_STDERR_BYTES) {
            const remaining = MAX_STARTUP_STDERR_BYTES - startupStderrBytes
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
            startupStderrBytes += slice.length
            startupStderrChunks.push(slice.toString('utf8'))
          }
          return
        }
        const text = chunk.toString('utf8').trim()
        if (text.length > 0) {
          runtimeStderrHandler?.(text)
        }
      })

      child.once('close', (code, signal) => {
        if (exited) {
          return
        }
        exited = true
        exitCode = code
        exitSignal = signal
        lineParser.flush()
        runtimeExitHandler?.(code)
        exitPromiseResolve?.()
      })

      const spawnReady = await new Promise<Result<void>>((resolve) => {
        const onSpawn = (): void => {
          child.off('error', onError)
          resolve(ok(undefined))
        }
        const onError = (spawnErr: NodeJS.ErrnoException): void => {
          child.off('spawn', onSpawn)
          const hint =
            spawnErr.code === 'ENOENT'
              ? `Executable "${command}" was not found on PATH. Install Antigravity CLI (agy) or specify a command override.`
              : spawnErr.message
          resolve(
            err(createHarborError('UNAVAILABLE', `Failed to launch Antigravity CLI: ${hint}`))
          )
        }
        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
      if (!spawnReady.ok) {
        return spawnReady
      }

      const sendStartupRpc = async (
        id: number,
        method: string,
        params: Record<string, unknown>,
        timeoutMs: number
      ): Promise<Result<Record<string, unknown>>> => {
        const buildEarlyExitError = (): Result<Record<string, unknown>> => {
          const stderrText = getStartupStderr()
          const detail = stderrText.length > 0 ? `: ${stderrText}` : ''
          return err(
            createHarborError(
              'UNAVAILABLE',
              `Antigravity CLI exited during startup (${formatExitSuffix(exitCode, exitSignal)})${detail}`
            )
          )
        }

        if (exited) {
          return buildEarlyExitError()
        }

        return new Promise<Result<Record<string, unknown>>>((resolve) => {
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
                  `Antigravity ACP ${method} timed out after ${timeoutMs}ms${detail}`
                )
              )
            )
          }, timeoutMs)
          timer.unref()

          void exitPromise.then(() => {
            finish(buildEarlyExitError())
          })

          const frame = encodeAntigravityJsonRpcRequest(id, method, params)
          void writeFrame(child, frame).then((writeRes) => {
            if (!writeRes.ok && !settled) {
              // Give close event a short moment to flush stderr before reporting write failure.
              const grace = setTimeout(() => {
                if (exited) {
                  finish(buildEarlyExitError())
                } else {
                  finish(
                    err(
                      createHarborError(
                        'UNAVAILABLE',
                        `Failed sending Antigravity ACP ${method}: ${writeRes.error.message}`
                      )
                    )
                  )
                }
              }, 150)
              grace.unref()
            }
          })
        })
      }

      // 1. ACP v1 initialize handshake
      const initRes = await sendStartupRpc(
        1,
        'initialize',
        { protocolVersion: 1, clientCapabilities: {} },
        INITIALIZE_TIMEOUT_MS
      )
      if (!initRes.ok) {
        await terminateChild(child, exitPromise, () => exited)
        return initRes
      }
      const initError = asRecord(initRes.value.error)
      if (initError !== null) {
        await terminateChild(child, exitPromise, () => exited)
        const errorMessage = asString(initError.message) ?? 'Unknown ACP initialize error'
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Antigravity ACP initialize failed: ${errorMessage}`
          )
        )
      }

      // 2. ACP v1 session/new, session/resume, or session/load handshake
      const resumeId = options.resumeExternalSessionId?.trim()
      const sessionMethod =
        resumeId && resumeId.length > 0
          ? options.resumeMode === 'load'
            ? 'session/load'
            : 'session/resume'
          : 'session/new'
      const sessionParams: Record<string, unknown> =
        resumeId && resumeId.length > 0
          ? { sessionId: resumeId, cwd: options.cwd, mcpServers: [] }
          : { cwd: options.cwd, mcpServers: [] }

      const sessionNewRes = await sendStartupRpc(
        2,
        sessionMethod,
        sessionParams,
        SESSION_NEW_TIMEOUT_MS
      )
      if (!sessionNewRes.ok) {
        await terminateChild(child, exitPromise, () => exited)
        return sessionNewRes
      }
      const sessionNewError = asRecord(sessionNewRes.value.error)
      if (sessionNewError !== null) {
        await terminateChild(child, exitPromise, () => exited)
        const errorMessage =
          asString(sessionNewError.message) ?? 'Failed to start Antigravity conversation'
        if (resumeId && resumeId.length > 0) {
          return err(
            createHarborError(
              'NOT_FOUND',
              `Antigravity session "${resumeId}" could not be resumed: ${errorMessage}`
            )
          )
        }
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Antigravity failed to start conversation: ${errorMessage}. Check your agy login (run 'agy acp --login') and network connection.`
          )
        )
      }

      const sessionNewResult = asRecord(sessionNewRes.value.result)
      const acpSessionId =
        asString(sessionNewResult?.sessionId) ??
        asString(sessionNewResult?.session_id) ??
        (resumeId && resumeId.length > 0 ? resumeId : undefined)
      if (acpSessionId === undefined || acpSessionId.length === 0) {
        await terminateChild(child, exitPromise, () => exited)
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Antigravity ACP ${sessionMethod} did not return a sessionId`
          )
        )
      }

      // 3. Transition to live ACP v1 runtime session
      const emitter = createBufferedEventEmitter<AgentEvent>()
      const state = createAntigravityAcpState('turn-1', acpSessionId)
      let rpcIdCounter = 2
      let turnCounter = 0
      let currentStatus: AgentStatus = 'idle'
      let exitEmitted = false
      const initialConfigOptions = normalizeAcpConfigOptions(sessionNewResult)
      let latestConfigOptions: readonly AgentConfigOption[] = initialConfigOptions
      const pendingRuntimeRpc = new Map<
        JsonRpcId,
        {
          readonly resolve: (msg: Record<string, unknown>) => void
          readonly fail: (reason: string) => void
        }
      >()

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

      const handleRuntimeMessage = (parsed: unknown): void => {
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
            method !== undefined &&
            rpcId !== undefined &&
            method !== 'session/request_permission'
          ) {
            void writeFrame(
              child,
              encodeAntigravityJsonRpcError(
                rpcId,
                -32601,
                `Unsupported client ACP method: ${method}`
              )
            )
            return
          }
        }
        const events = parseAntigravityAcpMessage(parsed, state)
        for (const ev of events) {
          emitEvent(ev)
        }
      }

      runtimeMessageHandler = handleRuntimeMessage
      runtimeNonJsonHandler = (nonJsonLine) => {
        emitEvent({
          type: 'message.delta',
          turnId: state.turnId,
          messageId: `agy-raw-${Date.now()}`,
          role: 'system',
          delta: nonJsonLine
        })
      }
      runtimeStderrHandler = (text) => {
        emitEvent({
          type: 'message.delta',
          turnId: state.turnId,
          messageId: `agy-stderr-${Date.now()}`,
          role: 'system',
          delta: text
        })
      }
      runtimeExitHandler = (code) => {
        if (exitEmitted) return
        exitEmitted = true
        for (const [id, waiter] of pendingRuntimeRpc.entries()) {
          pendingRuntimeRpc.delete(id)
          waiter.fail('Antigravity session exited while waiting for config update')
        }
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
        runtimeExitHandler?.(null)
      })

      startupPhase = false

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

      for (const buffered of earlyRuntimeMessages.splice(0, earlyRuntimeMessages.length)) {
        handleRuntimeMessage(buffered)
      }

      if (options.resumeMode === 'load') {
        for (const ev of finalizeLoadedTurns(state)) {
          emitEvent(ev)
        }
      }

      if (exited) {
        runtimeExitHandler(exitCode)
      }

      const session: IStructuredAgentSession = {
        sessionId: options.sessionId,
        agentKind: 'antigravity',

        async sendTurn(
          content: string,
          turnOptions?: { readonly interrupt?: boolean }
        ): Promise<Result<void>> {
          if (exited) {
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
          if (exited) {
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
          if (exited) {
            return err(createHarborError('CONFLICT', 'Antigravity session has already exited'))
          }
          rpcIdCounter += 1
          const reqId = rpcIdCounter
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
                  createHarborError(
                    'TIMEOUT',
                    `Timed out updating Antigravity config option "${configId}"`
                  )
                )
              )
            }, 8000)
            timer.unref()

            pendingRuntimeRpc.set(reqId, {
              resolve: (msg) => finish(ok(msg)),
              fail: (reason) => finish(err(createHarborError('CONFLICT', reason)))
            })

            const frame = encodeAntigravityJsonRpcRequest(reqId, 'session/set_config_option', {
              sessionId: acpSessionId,
              configId,
              value
            })
            void writeFrame(child, frame).then((writeRes) => {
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
          await terminateChild(child, exitPromise, () => exited)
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
    },

    async listExternalSessions(listOpts: {
      readonly cwd: string
      readonly env?: Readonly<Record<string, string>>
      readonly commandOverride?: string
    }): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
      const command = listOpts.commandOverride ?? 'agy'
      const env = buildEnhancedEnv(listOpts.env)

      let child: ChildProcess
      try {
        child = spawn(command, ['acp'], {
          cwd: listOpts.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      } catch (spawnErr) {
        const message = spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
        return err(createHarborError('UNAVAILABLE', `Failed to spawn Antigravity CLI: ${message}`))
      }

      child.stdin?.on('error', () => {})

      let exited = false
      let exitResolve: (() => void) | null = null
      const exitPromise = new Promise<void>((resolve) => {
        exitResolve = resolve
      })

      const pendingRpc = new Map<JsonRpcId, (msg: Record<string, unknown>) => void>()
      const lineParser = createLineParser((parsed) => {
        const rec = asRecord(parsed)
        if (!rec) return
        const method = asString(rec.method)
        const rpcId =
          typeof rec.id === 'string' || typeof rec.id === 'number' ? rec.id : undefined
        if (method === undefined && rpcId !== undefined) {
          const waiter = pendingRpc.get(rpcId)
          if (waiter) {
            pendingRpc.delete(rpcId)
            waiter(rec)
          }
        }
      })

      child.stdout?.on('data', (chunk: Buffer) => lineParser.push(chunk))
      child.once('close', () => {
        if (exited) return
        exited = true
        lineParser.flush()
        exitResolve?.()
      })

      const spawnReady = await new Promise<Result<void>>((resolve) => {
        const onSpawn = (): void => {
          child.off('error', onError)
          resolve(ok(undefined))
        }
        const onError = (spawnErr: NodeJS.ErrnoException): void => {
          child.off('spawn', onSpawn)
          resolve(
            err(
              createHarborError(
                'UNAVAILABLE',
                spawnErr.code === 'ENOENT'
                  ? `Executable "${command}" was not found on PATH.`
                  : spawnErr.message
              )
            )
          )
        }
        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
      if (!spawnReady.ok) {
        return spawnReady
      }

      const callRpc = (
        id: JsonRpcId,
        method: string,
        params: Record<string, unknown>,
        timeoutMs: number
      ): Promise<Result<Record<string, unknown>>> =>
        new Promise((resolve) => {
          let settled = false
          const finish = (res: Result<Record<string, unknown>>): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            pendingRpc.delete(id)
            resolve(res)
          }
          const timer = setTimeout(() => {
            finish(err(createHarborError('TIMEOUT', `Antigravity ACP ${method} timed out`)))
          }, timeoutMs)
          timer.unref()
          pendingRpc.set(id, (msg) => finish(ok(msg)))
          void exitPromise.then(() => {
            finish(err(createHarborError('UNAVAILABLE', `Antigravity exited during ${method}`)))
          })
          void writeFrame(child, encodeAntigravityJsonRpcRequest(id, method, params)).then((w) => {
            if (!w.ok) finish(w)
          })
        })

      try {
        const initRes = await callRpc(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} }, 6000)
        if (!initRes.ok) return initRes
        const listRes = await callRpc(2, 'session/list', { cwd: listOpts.cwd }, 8000)
        if (!listRes.ok) return listRes

        const rpcErr = asRecord(listRes.value.error)
        if (rpcErr !== null) {
          return err(
            createHarborError(
              'UNAVAILABLE',
              asString(rpcErr.message) ?? 'Failed to list Antigravity sessions'
            )
          )
        }

        const resultRec = asRecord(listRes.value.result)
        const rawSessions = Array.isArray(resultRec?.sessions) ? resultRec.sessions : []
        const summaries: ExternalAgentSessionSummary[] = []
        for (const rawItem of rawSessions) {
          const item = asRecord(rawItem)
          if (!item) continue
          const sid = asString(item.sessionId) ?? asString(item.session_id)
          if (!sid) continue
          const cwd = asString(item.cwd) ?? listOpts.cwd
          const title = asString(item.title)?.trim() || `Antigravity (${sid.slice(0, 8)})`
          const updatedAtRaw = asString(item.updatedAt) ?? asString(item.updated_at)
          const parsedTs = updatedAtRaw ? Date.parse(updatedAtRaw) : Number.NaN
          summaries.push({
            externalSessionId: sid,
            agentKind: 'antigravity',
            cwd,
            title,
            ...(Number.isFinite(parsedTs) ? { updatedAtMs: parsedTs } : {})
          })
        }
        summaries.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
        return ok(summaries)
      } finally {
        await terminateChild(child, exitPromise, () => exited)
      }
    }
  }
}
