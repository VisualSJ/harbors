import { randomUUID } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { resolve } from 'node:path'
import {
  CLIENT_CAPABILITIES, validateHelloResult, requiredRpcCapability,
  COMPAT_PROTOCOL_TAG,
  createHarborError,
  createTrace,
  decodeJsonPayload,
  encodeFrame,
  encodeJsonFrame,
  encodePtyFencedWritePayload,
  encodePtyWritePayload,
  err,
  FRAME_KIND,
  FrameDecoder,
  ok,
  PROTOCOL_VERSION,
  RPC_METHOD,
  RPC_POLICIES,
  type FrameKind,
  type HarborError,
  type Result,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type SessionId,
  type TraceContext,
  type WireFrame
} from '@harbor/contracts'
import {
  ensureDaemonRunning,
  probeDaemonSocket,
  readDaemonToken,
  resolveDaemonPaths,
  resolveHarborHome,
  verifySocketParentTrust
} from '../../daemon-launcher/index.js'

const textEncoder = new TextEncoder()

export interface RpcClientOptions {
  readonly harborHome?: string
  readonly socketPath?: string
  readonly token?: string
  readonly autoStart?: boolean
  readonly connectTimeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly serverEntry?: string
  readonly managedSessionId?: string
  readonly managedAgent?: boolean
  readonly buildId?: string
}

export interface RpcCallOptions {
  readonly parent?: TraceContext
  readonly signal?: AbortSignal
  readonly retry?: boolean
}

export interface HarborRpcClient {
  call<T = unknown>(
    method: RpcMethod | string,
    params?: unknown,
    timeoutMs?: number,
    options?: RpcCallOptions
  ): Promise<Result<T>>
  sendPtyWrite(sessionId: SessionId, data: Uint8Array | string): Result<void>
  sendPtyFencedWrite(
    sessionId: SessionId,
    expectedFgPgid: number,
    data: Uint8Array | string
  ): Result<void>
  onFrame(listener: (frame: WireFrame) => void): () => void
  onClose(listener: () => void): () => void
  close(): Promise<void>
}

interface PendingCall {
  finish(result: Result<unknown>, lost?: boolean): void
}

function notify<T>(listener: (value: T) => void, value: T) {
  try {
    const result: unknown = listener(value)
    if (result && typeof result === 'object' && 'then' in result) void Promise.resolve(result).catch(() => {})
  } catch {
    // An observer must not disrupt the client or other listeners.
  }
}

function traceFor(method: string, parent?: TraceContext) {
  if (method === RPC_METHOD.DIAGNOSTICS_READ) return undefined
  try { return createTrace(parent) } catch { return undefined }
}

class UnixRpcClient implements HarborRpcClient {
  private readonly socket: Socket
  private readonly decoder = new FrameDecoder()
  private readonly pending = new Map<string, PendingCall>()
  private readonly frameListeners = new Set<(frame: WireFrame) => void>()
  private readonly closeListeners = new Set<() => void>()
  private readonly defaultTimeoutMs?: number
  private closed = false
  capabilities: readonly string[] = []

  constructor(socket: Socket, defaultTimeoutMs?: number) {
    this.socket = socket
    this.defaultTimeoutMs = defaultTimeoutMs

    socket.on('data', (chunk: Buffer) => {
      const decoded = this.decoder.push(
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      )
      if (!decoded.ok) {
        this.failAllPending(decoded.error)
        socket.destroy()
        return
      }
      for (const frame of decoded.value) {
        this.handleFrame(frame)
      }
    })

    socket.on('error', (cause: Error) => {
      this.failAllPending(
        createHarborError('UNAVAILABLE', `Daemon socket error: ${cause.message}`)
      )
    })

    socket.on('close', () => {
      this.closed = true
      this.failAllPending(createHarborError('UNAVAILABLE', 'Daemon socket closed'))
      for (const listener of [...this.closeListeners]) {
        if (this.closeListeners.has(listener)) notify(listener, undefined)
      }
      this.closeListeners.clear()
      this.frameListeners.clear()
    })
  }

  private handleFrame(frame: WireFrame): void {
    if (frame.kind === FRAME_KIND.CTRL_RPC_RES) {
      const parsed = decodeJsonPayload<RpcResponse>(frame.payload)
      if (parsed.ok && parsed.value) {
        const res = parsed.value
        const entry = this.pending.get(res.id)
        if (entry) {
          entry.finish(res.error ? err(res.error) : ok(res.result))
        }
      }
    }

    for (const listener of [...this.frameListeners]) {
      if (this.closed) break
      if (this.frameListeners.has(listener)) notify(listener, frame)
    }
  }

  private failAllPending(error: HarborError): void {
    for (const entry of [...this.pending.values()]) entry.finish(err(error), true)
  }

  async call<T = unknown>(
    method: RpcMethod | string,
    params?: unknown,
    timeoutMs?: number,
    options?: RpcCallOptions
  ): Promise<Result<T>> {
    const required = requiredRpcCapability(method, params)
    if (required && !this.capabilities.includes(required)) {
      return err(createHarborError('UNAVAILABLE', 'RPC capability not negotiated'))
    }
    const policy = Object.hasOwn(RPC_POLICIES, method) ? RPC_POLICIES[method as RpcMethod] : undefined
    const timeout = timeoutMs ?? this.defaultTimeoutMs ?? policy?.timeoutMs ?? 15_000
    const read = policy?.readonly === true
    const retry = read && options?.retry && method !== RPC_METHOD.DIAGNOSTICS_READ
    const parent = options?.parent ?? (retry ? traceFor(method) : undefined)
    const send = () => this.send<T>(method, params, timeout, read, parent, read ? options?.signal : undefined)
    const first = await send()
    if (!first.ok && retry && !this.closed && !this.socket.destroyed && !options?.signal?.aborted &&
        (first.error.code === 'TIMEOUT' || first.error.code === 'UNAVAILABLE')) return send()
    return first
  }

  private async send<T>(method: string, params: unknown, timeoutMs: number, read: boolean,
    parent?: TraceContext, signal?: AbortSignal): Promise<Result<T>> {
    if (signal?.aborted) return err(createHarborError('CANCELLED', 'Read cancelled'))
    if (this.closed || this.socket.destroyed) {
      return err(createHarborError('UNAVAILABLE', 'RPC client socket is closed'))
    }

    const id = randomUUID()
    const request: RpcRequest = { id, method, params, trace: traceFor(method, parent) }
    let encoded
    try {
      encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, request)
    } catch {
      return err(createHarborError('INVALID_ARGUMENT', 'RPC request is not serializable'))
    }
    if (!encoded.ok) return encoded

    return new Promise<Result<T>>((resolveCall) => {
      const finish: PendingCall['finish'] = (result, lost) => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (!result.ok && !read && (lost || result.error.code === 'TIMEOUT')) {
          result = err(createHarborError('OUTCOME_UNKNOWN',
            'Result unknown. Check the latest state before trying again.'))
        }
        resolveCall(result as Result<T>)
      }
      const abort = () => finish(err(createHarborError('CANCELLED', 'Read cancelled')))
      const timer = setTimeout(() => finish(
        err(createHarborError('TIMEOUT', `RPC call "${method}" timed out after ${timeoutMs}ms`)), true
      ), timeoutMs)
      this.pending.set(id, { finish })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) return abort()
      try {
        this.socket.write(encoded.value, writeErr => {
          if (writeErr) finish(err(createHarborError('UNAVAILABLE', 'Socket write failed')), true)
        })
      } catch {
        finish(err(createHarborError('UNAVAILABLE', 'Socket write failed')))
      }
    })
  }

  private sendPty(kind: FrameKind, payload: () => Uint8Array): Result<void> {
    if (!this.capabilities.includes('binary-frames') ||
        (kind === FRAME_KIND.PTY_FENCED_WRITE && !this.capabilities.includes('fenced-write'))) {
      return err(createHarborError('UNAVAILABLE', 'Terminal capability not negotiated'))
    }
    if (this.closed || !this.socket.writable) {
      return err(createHarborError('UNAVAILABLE', 'RPC client socket is closed'))
    }
    let encoded
    try {
      encoded = encodeFrame(kind, payload())
    } catch {
      return err(createHarborError('INVALID_ARGUMENT', 'Invalid PTY payload'))
    }
    if (!encoded.ok) return encoded
    try {
      this.socket.write(encoded.value)
    } catch {
      return err(createHarborError('UNAVAILABLE', 'Failed to enqueue PTY frame'))
    }
    return ok(undefined)
  }

  sendPtyWrite(sessionId: SessionId, data: Uint8Array | string): Result<void> {
    return this.sendPty(FRAME_KIND.PTY_WRITE, () =>
      encodePtyWritePayload(sessionId, typeof data === 'string' ? textEncoder.encode(data) : data))
  }

  sendPtyFencedWrite(
    sessionId: SessionId,
    expectedFgPgid: number,
    data: Uint8Array | string
  ): Result<void> {
    return this.sendPty(FRAME_KIND.PTY_FENCED_WRITE, () =>
      encodePtyFencedWritePayload(sessionId, expectedFgPgid, typeof data === 'string' ? textEncoder.encode(data) : data))
  }

  onFrame(listener: (frame: WireFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => {
      this.frameListeners.delete(listener)
    }
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.failAllPending(createHarborError('UNAVAILABLE', 'RPC client closed'))

    await new Promise<void>((resolveClose) => {
      if (this.socket.destroyed) {
        resolveClose()
        return
      }
      const timeout = setTimeout(() => {
        this.socket.destroy()
        resolveClose()
      }, 200).unref()
      this.socket.once('close', () => {
        clearTimeout(timeout)
        resolveClose()
      })
      this.socket.end()
    })
  }
}

function openUnixSocket(socketPath: string, timeoutMs: number): Promise<Result<Socket>> {
  return new Promise<Result<Socket>>((resolveOpen) => {
    let settled = false
    const socket = createConnection({ path: socketPath })

    const finish = (res: Result<Socket>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
      resolveOpen(res)
    }

    const onConnect = (): void => finish(ok(socket))
    const onError = (cause: Error): void => {
      socket.destroy()
      finish(
        err(
          createHarborError(
            'UNAVAILABLE',
            `Failed to connect to daemon socket ${socketPath}: ${cause.message}`
          )
        )
      )
    }

    const timer = setTimeout(() => {
      socket.destroy()
      finish(
        err(
          createHarborError(
            'TIMEOUT',
            `Timed out after ${timeoutMs}ms connecting to daemon socket ${socketPath}`
          )
        )
      )
    }, timeoutMs)

    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

export async function connectRpcClient(
  options: RpcClientOptions = {}
): Promise<Result<HarborRpcClient>> {
  const harborHome = options.harborHome ?? resolveHarborHome()
  const paths = resolveDaemonPaths(harborHome)
  const socketPath = options.socketPath ?? paths.socketPath
  const autoStart = options.autoStart ?? true
  const connectTimeoutMs = options.connectTimeoutMs ?? 3000
  const requestTimeoutMs = options.requestTimeoutMs

  const isManagedEnv =
    process.env.HARBOR_MANAGED_AGENT === '1' ||
    process.env.HARBOR_MANAGED_TOKEN !== undefined

  let token = options.token
  if (!token) {
    if (isManagedEnv) {
      const managedToken = process.env.HARBOR_MANAGED_TOKEN?.trim()
      if (!managedToken) {
        return err(
          createHarborError(
            'UNAUTHORIZED',
            'Managed agent environment requires a valid HARBOR_MANAGED_TOKEN; refusing to fall back to daemon.token (SEC-09)'
          )
        )
      }
      token = managedToken
    }
  }

  if (autoStart && !options.socketPath && !isManagedEnv) {
    const probe = await probeDaemonSocket(socketPath)
    if (probe === 'dead') {
      const launch = await ensureDaemonRunning({
        harborHome,
        serverEntry: options.serverEntry
      })
      if (!launch.ok) return launch
    }
  }

  const trust = await verifySocketParentTrust(socketPath)
  if (!trust.ok) return trust

  if (!token) {
    const tokenRes = await readDaemonToken(paths.tokenPath)
    if (!tokenRes.ok) return tokenRes
    token = tokenRes.value
  }

  const socketRes = await openUnixSocket(socketPath, connectTimeoutMs)
  if (!socketRes.ok) return socketRes

  const client = new UnixRpcClient(socketRes.value, requestTimeoutMs)

  const envHome = process.env.HARBOR_HOME?.trim()
  const inheritEnvProvenance = !envHome || resolve(harborHome) === resolve(envHome)
  const envSessionId = inheritEnvProvenance
    ? (process.env.HARBOR_SESSION_ID?.trim() || process.env.HARBOR_BOT_SESSION_ID?.trim() || undefined)
    : undefined
  const managedSessionId = options.managedSessionId?.trim() || envSessionId
  const managedAgent =
    options.managedAgent ??
    (Boolean(managedSessionId) ||
      (inheritEnvProvenance &&
        Boolean(
          process.env.HARBOR_MANAGED_AGENT?.trim() ||
            process.env.HARBOR_BOT_ID?.trim() ||
            process.env.HARBOR_WORKER_OWNER?.trim()
        )))

  const helloRes = await client.call(
    RPC_METHOD.HELLO,
    {
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: PROTOCOL_VERSION,
      token,
      clientKind: 'cli',
      capabilities: [...CLIENT_CAPABILITIES],
      ...(options.buildId ? { buildId: options.buildId } : {}),
      ...(managedSessionId ? { managedSessionId } : {}),
      ...(managedAgent ? { managedAgent: true } : {})
    },
    connectTimeoutMs
  )

  if (!helloRes.ok) {
    await client.close()
    return helloRes
  }

  const checked = validateHelloResult(helloRes.value, PROTOCOL_VERSION, CLIENT_CAPABILITIES, true)
  if (!checked.ok) {
    await client.close()
    return err(createHarborError('INVALID_ARGUMENT', checked.error.message, { compatError: checked.error }))
  }
  client.capabilities = checked.value.capabilities
  return ok(client)
}
