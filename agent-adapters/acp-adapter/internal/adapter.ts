import { guardedCommand } from '../../review-guard/index.js'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  createHarborError,
  err,
  ok,
  type AgentAdapterManifest,
  type AgentConfigOption,
  type AgentEvent,
  type AgentStatus,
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
  createAcpProtocolState,
  encodeJsonRpcNotification,
  encodeJsonRpcRequest,
  encodeJsonRpcResponse,
  parseAcpJsonRpcMessage,
  type JsonRpcId
} from './protocol.js'

const MAX_STARTUP_STDERR_BYTES = 4096
const INITIALIZE_TIMEOUT_MS = 8000

function writeFrame(child: ChildProcess, frame: string): Promise<Result<void>> {
  return new Promise((resolve) => {
    if (child.stdin === null || child.stdin.destroyed || !child.stdin.writable) {
      resolve(err(createHarborError('CONFLICT', 'ACP process stdin is not writable')))
      return
    }
    child.stdin.write(frame, 'utf8', (writeErr) => {
      if (writeErr) {
        resolve(
          err(createHarborError('INTERNAL', `Failed writing to ACP stdin: ${writeErr.message}`))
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
    // Ignore termination race.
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

const ACP_MANIFEST: AgentAdapterManifest = {
  kind: 'acp',
  displayName: 'ACP Agent',
  descriptionZh: '连接兼容 ACP 的本地编程助手',
  description: 'Connect any ACP-compatible local coding agent',
  defaultCommand: 'acp',
  supportsStructured: true,
  supportsPty: true,
  supportsConfig: true,
  supportsInterrupt: true,
  supportsResume: false,
  installHint: 'Provide an ACP-compatible CLI binary via Command Override (e.g. agy acp)',
  source: 'builtin'
}

export function createAcpAdapter(): IAgentAdapter {
  return {
    kind: 'acp',
    supportsStructured: true,
    manifest: ACP_MANIFEST,

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const command = options.commandOverride ?? 'acp'
      const args = options.argsOverride ?? []
      const env = options.env ? { ...process.env, ...options.env } : process.env

      let child: ChildProcess
      try {
        child = spawn(...guardedCommand(command, args, options.env), {
          cwd: options.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      } catch (spawnErr) {
        const message = spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
        return err(createHarborError('UNAVAILABLE', `Failed to spawn ACP CLI: ${message}`))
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
              ? `Executable "${command}" was not found on PATH. Install it or specify a command override.`
              : spawnErr.message
          resolve(err(createHarborError('UNAVAILABLE', `Failed to launch ACP CLI: ${hint}`)))
        }
        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
      if (!spawnReady.ok) {
        return spawnReady
      }

      const buildEarlyExitError = (): Result<Record<string, unknown>> => {
        const stderrText = getStartupStderr()
        const detail = stderrText.length > 0 ? `: ${stderrText}` : ''
        return err(
          createHarborError(
            'UNAVAILABLE',
            `ACP CLI exited during startup (${formatExitSuffix(exitCode, exitSignal)})${detail}`
          )
        )
      }

      // ACP v1 initialize handshake + early-crash detection
      const initRes = exited
        ? buildEarlyExitError()
        : await new Promise<Result<Record<string, unknown>>>((resolve) => {
            let settled = false
            const finish = (result: Result<Record<string, unknown>>): void => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              pendingStartupRpc.delete(1)
              resolve(result)
            }

            pendingStartupRpc.set(1, (msg) => {
              finish(ok(msg))
            })

            const timer = setTimeout(() => {
              const stderrText = getStartupStderr()
              const detail = stderrText.length > 0 ? ` (stderr: ${stderrText})` : ''
              finish(
                err(
                  createHarborError(
                    'UNAVAILABLE',
                    `ACP initialize timed out after ${INITIALIZE_TIMEOUT_MS}ms${detail}`
                  )
                )
              )
            }, INITIALIZE_TIMEOUT_MS)
            timer.unref()

            void exitPromise.then(() => {
              finish(buildEarlyExitError())
            })

            const frame = encodeJsonRpcRequest(1, 'initialize', {
              protocolVersion: 1,
              clientCapabilities: {}
            })
            void writeFrame(child, frame).then((writeRes) => {
              if (!writeRes.ok && !settled) {
                const grace = setTimeout(() => {
                  if (exited) {
                    finish(buildEarlyExitError())
                  } else {
                    finish(
                      err(
                        createHarborError(
                          'UNAVAILABLE',
                          `Failed sending ACP initialize: ${writeRes.error.message}`
                        )
                      )
                    )
                  }
                }, 150)
                grace.unref()
              }
            })
          })

      if (!initRes.ok) {
        await terminateChild(child, exitPromise, () => exited)
        return initRes
      }
      const initError = asRecord(initRes.value.error)
      if (initError !== null) {
        await terminateChild(child, exitPromise, () => exited)
        const errorMessage = asString(initError.message) ?? 'Unknown ACP initialize error'
        return err(
          createHarborError('UNAVAILABLE', `ACP initialize failed: ${errorMessage}`)
        )
      }

      const emitter = createBufferedEventEmitter<AgentEvent>()
      const state = createAcpProtocolState('acp-turn-1')
      let rpcIdCounter = 1
      let turnCounter = 0
      let currentStatus: AgentStatus = 'idle'
      let exitEmitted = false
      let latestConfigOptions: readonly AgentConfigOption[] = []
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

      runtimeMessageHandler = (parsed) => {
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
        }
        const events = parseAcpJsonRpcMessage(parsed, state)
        for (const ev of events) {
          emitEvent(ev)
        }
      }
      runtimeNonJsonHandler = (nonJsonLine) => {
        emitEvent({
          type: 'message.delta',
          turnId: state.turnId,
          messageId: `acp-raw-${Date.now()}`,
          role: 'system',
          delta: nonJsonLine
        })
      }
      runtimeStderrHandler = (text) => {
        emitEvent({
          type: 'message.delta',
          turnId: state.turnId,
          messageId: `acp-stderr-${Date.now()}`,
          role: 'system',
          delta: text
        })
      }
      runtimeExitHandler = (code) => {
        if (exitEmitted) return
        exitEmitted = true
        for (const [id, waiter] of pendingRuntimeRpc.entries()) {
          pendingRuntimeRpc.delete(id)
          waiter.fail('ACP session exited while waiting for config update')
        }
        emitEvent({
          type: 'agent.exited',
          agentKind: 'acp',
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
        agentKind: 'acp',
        mode: 'structured',
        confidence: 1,
        detectedBy: 'adapter'
      })

      for (const buffered of earlyRuntimeMessages.splice(0, earlyRuntimeMessages.length)) {
        runtimeMessageHandler(buffered)
      }

      if (exited) {
        runtimeExitHandler(exitCode)
      }

      const session: IStructuredAgentSession = {
        sessionId: options.sessionId,
        agentKind: 'acp',

        async sendTurn(
          content: string,
          turnOptions?: { readonly interrupt?: boolean }
        ): Promise<Result<void>> {
          if (exited) {
            return err(createHarborError('CONFLICT', 'ACP session has already exited'))
          }
          if (turnOptions?.interrupt && content.trim() === '') {
            return writeFrame(
              child,
              encodeJsonRpcNotification('session/cancel', { sessionId: options.sessionId })
            )
          }
          if (turnOptions?.interrupt) {
            const cancelRes = await writeFrame(
              child,
              encodeJsonRpcNotification('session/cancel', { sessionId: options.sessionId })
            )
            if (!cancelRes.ok) {
              return cancelRes
            }
          }

          turnCounter += 1
          const turnId = `acp-turn-${turnCounter}`
          state.turnId = turnId
          rpcIdCounter += 1
          const reqId = rpcIdCounter
          state.pendingPromptTurns.set(reqId, turnId)

          emitEvent({ type: 'turn.started', turnId, userPrompt: content })
          emitEvent({ type: 'session.status', status: 'running' })

          const frame = encodeJsonRpcRequest(reqId, 'session/prompt', {
            sessionId: options.sessionId,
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
            return err(createHarborError('CONFLICT', 'ACP session has already exited'))
          }
          const rpcId = state.pendingPermissions.get(requestId)
          if (rpcId === undefined) {
            return err(
              createHarborError('NOT_FOUND', `No pending ACP permission request for ${requestId}`)
            )
          }
          state.pendingPermissions.delete(requestId)

          const resultPayload =
            decision === 'allow'
              ? { outcome: { outcome: 'selected', optionId: 'allow_once' } }
              : { outcome: { outcome: 'cancelled' }, ...(reason !== undefined ? { reason } : {}) }

          const writeRes = await writeFrame(child, encodeJsonRpcResponse(rpcId, resultPayload))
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
            return err(createHarborError('CONFLICT', 'ACP session has already exited'))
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
                  createHarborError('TIMEOUT', `Timed out updating ACP config option "${configId}"`)
                )
              )
            }, 8000)
            timer.unref()

            pendingRuntimeRpc.set(reqId, {
              resolve: (msg) => finish(ok(msg)),
              fail: (reason) => finish(err(createHarborError('CONFLICT', reason)))
            })

            const frame = encodeJsonRpcRequest(reqId, 'session/set_config_option', {
              sessionId: options.sessionId,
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
