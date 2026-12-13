import {
  createHarborError,
  err,
  ok,
  type Result,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { asRecord, asString, createLineParser } from '../../event-normalizer/index.js'
import {
  encodeAntigravityJsonRpcError,
  encodeAntigravityJsonRpcRequest,
  type JsonRpcId
} from './parser.js'
import { formatExitSuffix, writeFrame, type ManagedAntigravityProcess } from './process.js'

const MAX_STARTUP_STDERR_BYTES = 4096
const INITIALIZE_TIMEOUT_MS = 8000
const SESSION_NEW_TIMEOUT_MS = 12000

export interface AcpRuntimeCallbacks {
  readonly onMessage: (parsed: unknown) => void
  readonly onNonJson: (line: string) => void
  readonly onStderr: (text: string) => void
  readonly onExit: (code: number | null) => void
}

export interface AcpRpcTransport {
  sendStartupRpc(
    id: number,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Result<Record<string, unknown>>>
  sendRuntimeRpc(
    reqId: number,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    timeoutMessage: string
  ): Promise<Result<Record<string, unknown>>>
  activateRuntime(callbacks: AcpRuntimeCallbacks): readonly unknown[]
  failPendingRuntimeRpc(reason: string): void
}

export interface AcpHandshakeResult {
  readonly acpSessionId: string
  readonly sessionNewResult: Record<string, unknown> | null
}

export function createAcpRpcTransport(proc: ManagedAntigravityProcess): AcpRpcTransport {
  const { child, exitPromise } = proc

  let startupPhase = true
  let startupStderrBytes = 0
  const startupStderrChunks: string[] = []
  const getStartupStderr = (): string => startupStderrChunks.join('').trim()

  let runtimeCallbacks: AcpRuntimeCallbacks | null = null
  const earlyRuntimeMessages: unknown[] = []

  const pendingStartupRpc = new Map<JsonRpcId, (msg: Record<string, unknown>) => void>()
  const pendingRuntimeRpc = new Map<
    JsonRpcId,
    {
      readonly resolve: (msg: Record<string, unknown>) => void
      readonly fail: (reason: string) => void
    }
  >()

  const dispatchRuntimeParsed = (parsed: unknown): void => {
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
    runtimeCallbacks?.onMessage(parsed)
  }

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
      dispatchRuntimeParsed(parsed)
    },
    (nonJsonLine) => {
      if (!startupPhase) {
        runtimeCallbacks?.onNonJson(nonJsonLine)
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
      runtimeCallbacks?.onStderr(text)
    }
  })

  proc.onClose((code) => {
    lineParser.flush()
    runtimeCallbacks?.onExit(code)
  })

  const buildEarlyExitError = (): Result<Record<string, unknown>> => {
    const stderrText = getStartupStderr()
    const detail = stderrText.length > 0 ? `: ${stderrText}` : ''
    return err(
      createHarborError(
        'UNAVAILABLE',
        `Antigravity CLI exited during startup (${formatExitSuffix(proc.getExitCode(), proc.getExitSignal())})${detail}`
      )
    )
  }

  return {
    async sendStartupRpc(
      id: number,
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number
    ): Promise<Result<Record<string, unknown>>> {
      if (proc.isExited()) {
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
              if (proc.isExited()) {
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
    },

    sendRuntimeRpc(
      reqId: number,
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
      timeoutMessage: string
    ): Promise<Result<Record<string, unknown>>> {
      return new Promise<Result<Record<string, unknown>>>((resolve) => {
        let settled = false
        const finish = (result: Result<Record<string, unknown>>): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          pendingRuntimeRpc.delete(reqId)
          resolve(result)
        }
        const timer = setTimeout(() => {
          finish(err(createHarborError('TIMEOUT', timeoutMessage)))
        }, timeoutMs)
        timer.unref()

        pendingRuntimeRpc.set(reqId, {
          resolve: (msg) => finish(ok(msg)),
          fail: (reason) => finish(err(createHarborError('CONFLICT', reason)))
        })

        const frame = encodeAntigravityJsonRpcRequest(reqId, method, params)
        void writeFrame(child, frame).then((writeRes) => {
          if (!writeRes.ok) {
            finish(writeRes)
          }
        })
      })
    },

    activateRuntime(callbacks: AcpRuntimeCallbacks): readonly unknown[] {
      runtimeCallbacks = callbacks
      startupPhase = false
      const buffered = earlyRuntimeMessages.splice(0, earlyRuntimeMessages.length)
      for (const msg of buffered) {
        dispatchRuntimeParsed(msg)
      }
      return buffered
    },

    failPendingRuntimeRpc(reason: string): void {
      for (const [id, waiter] of pendingRuntimeRpc.entries()) {
        pendingRuntimeRpc.delete(id)
        waiter.fail(reason)
      }
    }
  }
}

export async function performAcpHandshake(
  proc: ManagedAntigravityProcess,
  transport: AcpRpcTransport,
  options: StructuredAgentSpawnOptions
): Promise<Result<AcpHandshakeResult>> {
  // 1. ACP v1 initialize handshake
  const initRes = await transport.sendStartupRpc(
    1,
    'initialize',
    { protocolVersion: 1, clientCapabilities: {} },
    INITIALIZE_TIMEOUT_MS
  )
  if (!initRes.ok) {
    await proc.terminate()
    return initRes
  }
  const initError = asRecord(initRes.value.error)
  if (initError !== null) {
    await proc.terminate()
    const errorMessage = asString(initError.message) ?? 'Unknown ACP initialize error'
    return err(
      createHarborError('UNAVAILABLE', `Antigravity ACP initialize failed: ${errorMessage}`)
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

  const sessionNewRes = await transport.sendStartupRpc(
    2,
    sessionMethod,
    sessionParams,
    SESSION_NEW_TIMEOUT_MS
  )
  if (!sessionNewRes.ok) {
    await proc.terminate()
    return sessionNewRes
  }
  const sessionNewError = asRecord(sessionNewRes.value.error)
  if (sessionNewError !== null) {
    await proc.terminate()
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
    await proc.terminate()
    return err(
      createHarborError(
        'UNAVAILABLE',
        `Antigravity ACP ${sessionMethod} did not return a sessionId`
      )
    )
  }

  return ok({ acpSessionId, sessionNewResult })
}
