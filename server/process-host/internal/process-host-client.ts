import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createHarborError,
  decodeJsonPayload,
  encodeFrame,
  encodeJsonFrame,
  err,
  FRAME_KIND,
  FrameDecoder,
  MAX_FRAME_PAYLOAD_BYTES,
  ok,
  type HarborError,
  type HostedProcessChunk,
  type HostedProcessExit,
  type HostedProcessInfo,
  type HostedProcessMetadata,
  type HostedProcessSpawnOptions,
  type IHostedProcess,
  type IProcessHostClient,
  type Result,
  type SessionId
} from '@harbor/contracts'
import { loadOrCreateToken, verifyPrivateDirTrust } from '../../auth/index.js'
import { probeUnixSocket } from '../../socket-publisher/index.js'
import { readProcessHostPid, resolveProcessHostPaths } from './process-host-server.js'
import { createProcessManager } from './process-manager.js'
import {
  decodeHostOutputPayload,
  encodeHostWritePayload,
  HOST_METHOD,
  type HostAttachResult,
  type HostHelloResult,
  type HostListResult,
  type HostSpawnResult,
  type HostUpdateMetaResult,
  type ProcessHostEventPayload,
  type ProcessHostRpcRequest,
  type ProcessHostRpcResponse
} from './protocol.js'

class HostedProcessHandle implements IHostedProcess {
  info: HostedProcessInfo
  private fgPgidValue: number
  private readonly dataListeners = new Set<(chunk: HostedProcessChunk) => void>()
  private readonly exitListeners = new Set<(exit: HostedProcessExit) => void>()
  private readonly pendingChunks: HostedProcessChunk[] = []
  private drainingChunks = false
  private earlyExit: HostedProcessExit | null = null
  private detached = false
  private exitRecorded = false
  private drainingExit = false

  constructor(
    initialInfo: HostedProcessInfo,
    private readonly ops: {
      readonly write: (sessionId: SessionId, data: Uint8Array) => Promise<Result<void>>
      readonly endStdin: (sessionId: SessionId) => Promise<Result<void>>
      readonly resize: (sessionId: SessionId, cols: number, rows: number) => Promise<Result<void>>
      readonly updateMeta: (
        sessionId: SessionId,
        patch: Partial<HostedProcessMetadata>,
        ackSeq?: number
      ) => Promise<Result<HostedProcessInfo>>
      readonly kill: (sessionId: SessionId, signal?: string) => Promise<Result<void>>
      readonly detach: (sessionId: SessionId) => Promise<void>
    }
  ) {
    this.info = initialInfo
    this.fgPgidValue = initialInfo.fgPgid ?? initialInfo.pid
  }

  get sessionId(): SessionId {
    return this.info.sessionId
  }

  getFgPgid(): number {
    return this.fgPgidValue
  }

  updateFgPgid(fgPgid: number): void {
    this.fgPgidValue = fgPgid
    this.info = { ...this.info, fgPgid }
  }

  private flushEarlyExit(): void {
    if (!this.earlyExit || this.drainingExit || this.exitListeners.size === 0) return
    if (this.pendingChunks.length > 0 || this.drainingChunks) return
    this.drainingExit = true
    const exit = this.earlyExit
    this.earlyExit = null
    try {
      for (const fn of this.exitListeners) {
        try {
          fn(exit)
        } catch {
          // Isolate subscriber errors
        }
      }
    } finally {
      this.drainingExit = false
    }
  }

  pushChunk(chunk: HostedProcessChunk): void {
    if (this.exitRecorded) return
    if (this.dataListeners.size === 0 || this.drainingChunks) {
      this.pendingChunks.push(chunk)
      return
    }
    for (const listener of this.dataListeners) {
      try {
        listener(chunk)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  get hasExited(): boolean {
    return this.exitRecorded
  }

  pushExit(exit: HostedProcessExit): void {
    if (this.exitRecorded) {
      return
    }
    this.exitRecorded = true
    this.info = {
      ...this.info,
      running: false,
      exit
    }
    if (
      this.exitListeners.size === 0 ||
      this.drainingExit ||
      this.pendingChunks.length > 0 ||
      this.drainingChunks
    ) {
      this.earlyExit = exit
      return
    }
    for (const listener of this.exitListeners) {
      try {
        listener(exit)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  async write(data: Uint8Array | string): Promise<Result<void>> {
    if (this.exitRecorded || this.detached) return err(createHarborError('CONFLICT', 'Process no longer active'))
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
    return this.ops.write(this.info.sessionId, bytes)
  }

  async endStdin(): Promise<Result<void>> {
    if (this.exitRecorded || this.detached) return err(createHarborError('CONFLICT', 'Process no longer active'))
    return this.ops.endStdin(this.info.sessionId)
  }

  async resize(cols: number, rows: number): Promise<Result<void>> {
    if (this.exitRecorded || this.detached) return err(createHarborError('CONFLICT', 'Process no longer active'))
    this.info = { ...this.info, cols, rows }
    return this.ops.resize(this.info.sessionId, cols, rows)
  }

  async updateMeta(patch: Partial<HostedProcessMetadata>, ackSeq?: number): Promise<Result<void>> {
    if (this.detached) return err(createHarborError('CONFLICT', 'Process detached'))
    const res = await this.ops.updateMeta(this.info.sessionId, patch, ackSeq)
    if (!res.ok) return res
    this.info = res.value
    return ok(undefined)
  }

  async kill(signal?: string): Promise<Result<void>> {
    if (this.exitRecorded || this.detached) return err(createHarborError('CONFLICT', 'Process no longer active'))
    return this.ops.kill(this.info.sessionId, signal)
  }

  async detach(): Promise<void> {
    this.detached = true
    this.dataListeners.clear()
    this.exitListeners.clear()
    await this.ops.detach(this.info.sessionId)
  }

  onData(listener: (chunk: HostedProcessChunk) => void): () => void {
    this.dataListeners.add(listener)
    if (this.pendingChunks.length > 0 && !this.drainingChunks) {
      this.drainingChunks = true
      queueMicrotask(() => {
        try {
          while (this.pendingChunks.length > 0 && this.dataListeners.size > 0) {
            const batch = this.pendingChunks.splice(0)
            for (const chunk of batch) {
              for (const fn of this.dataListeners) {
                try {
                  fn(chunk)
                } catch {
                  // Isolate subscriber errors
                }
              }
            }
          }
        } finally {
          this.drainingChunks = false
        }
        if (this.earlyExit && this.exitListeners.size > 0 && !this.drainingExit) {
          this.flushEarlyExit()
        }
      })
    }
    return () => {
      this.dataListeners.delete(listener)
    }
  }

  onExit(listener: (exit: HostedProcessExit) => void): () => void {
    this.exitListeners.add(listener)
    if (
      this.earlyExit &&
      !this.drainingExit &&
      this.pendingChunks.length === 0 &&
      !this.drainingChunks
    ) {
      queueMicrotask(() => {
        this.flushEarlyExit()
      })
    }
    return () => {
      this.exitListeners.delete(listener)
    }
  }
}

export interface ConnectProcessHostOptions {
  readonly socketPath: string
  readonly token: string
  readonly claimController?: boolean
  readonly connectTimeoutMs?: number
  readonly requestTimeoutMs?: number
}

export async function connectProcessHost(
  options: ConnectProcessHostOptions
): Promise<Result<IProcessHostClient>> {
  const connectTimeoutMs = options.connectTimeoutMs ?? 3_000
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000

  const trustRes = await verifyPrivateDirTrust(dirname(options.socketPath))
  if (!trustRes.ok) {
    return trustRes
  }

  let socket: Socket
  try {
    socket = await new Promise<Socket>((resolveConnect, rejectConnect) => {
      const sock = createConnection({ path: options.socketPath })
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          sock.destroy()
          rejectConnect(new Error(`Timed out connecting to process-host at ${options.socketPath}`))
        }
      }, connectTimeoutMs)
      timer.unref?.()

      sock.once('connect', () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolveConnect(sock)
        }
      })
      sock.once('error', (cause) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          rejectConnect(cause)
        }
      })
    })
  } catch (cause) {
    return err(
      createHarborError(
        'UNAVAILABLE',
        cause instanceof Error ? cause.message : String(cause)
      )
    )
  }

  const pendingRpc = new Map<
    string,
    {
      readonly resolve: (res: Result<unknown>) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()
  const handles = new Map<SessionId, HostedProcessHandle>()
  let disposed = false

  const failPending = (error: HarborError): void => {
    for (const [id, entry] of pendingRpc) {
      clearTimeout(entry.timer)
      pendingRpc.delete(id)
      entry.resolve(err(error))
    }
  }

  const decoder = new FrameDecoder()
  type DecodedFrame = { readonly kind: number; readonly payload: Uint8Array }
  const deferredInbound: DecodedFrame[] = []
  let rpcBarrierActive = false
  let flushImmediate: ReturnType<typeof setImmediate> | undefined
  let deferredCloseError: HarborError | null = null

  const clearDeferredInbound = (): void => {
    deferredInbound.length = 0
    rpcBarrierActive = false
    if (flushImmediate !== undefined) {
      clearImmediate(flushImmediate)
      flushImmediate = undefined
    }
  }

  const dispatchRpcResponse = (frame: DecodedFrame): void => {
    const parsed = decodeJsonPayload<ProcessHostRpcResponse>(frame.payload)
    if (!parsed.ok) return
    const msg = parsed.value
    const waiter = pendingRpc.get(msg.id)
    if (!waiter) return
    pendingRpc.delete(msg.id)
    clearTimeout(waiter.timer)
    if (msg.error) {
      waiter.resolve(err(msg.error))
    } else {
      waiter.resolve(ok(msg.result))
    }
  }

  const dispatchStreamFrame = (frame: DecodedFrame): void => {
    if (disposed) return
    if (frame.kind === FRAME_KIND.PTY_DATA) {
      const msg = decodeHostOutputPayload(frame.payload)
      if (!msg) return
      const handle = handles.get(msg.sessionId)
      handle?.pushChunk({ seq: msg.seq, stream: msg.stream, data: msg.data })
    } else if (frame.kind === FRAME_KIND.CTRL_EVENT) {
      const parsed = decodeJsonPayload<ProcessHostEventPayload>(frame.payload)
      if (!parsed.ok) return
      const ev = parsed.value
      const handle = handles.get(ev.sessionId)
      if (!handle) return
      if (ev.event === 'exit') {
        handle.pushExit(ev.exit)
      } else if (ev.event === 'fg') {
        handle.updateFgPgid(ev.fgPgid)
      }
    }
  }

  const scheduleInboundFlush = (): void => {
    if (flushImmediate !== undefined) return
    flushImmediate = setImmediate(() => {
      flushImmediate = undefined
      rpcBarrierActive = false
      while (deferredInbound.length > 0 && !disposed) {
        const next = deferredInbound.shift()!
        if (next.kind === FRAME_KIND.CTRL_RPC_RES) {
          dispatchRpcResponse(next)
          rpcBarrierActive = true
          scheduleInboundFlush()
          return
        }
        dispatchStreamFrame(next)
      }
      if (deferredInbound.length === 0 && deferredCloseError) {
        const closeErr = deferredCloseError
        deferredCloseError = null
        failPending(closeErr)
      }
    })
  }

  socket.on('data', (raw: Buffer) => {
    const decoded = decoder.push(raw)
    if (!decoded.ok) {
      socket.destroy()
      return
    }
    for (const frame of decoded.value) {
      // Preserve wire causal ordering: when CTRL_RPC_RES and subsequent PTY_DATA / CTRL_EVENT
      // arrive in the same socket buffer or I/O turn, allow the resolved RPC Promise's microtask
      // chain (e.g. await proc.write -> emit approval.resolved) to run before child stdout/exit.
      if (deferredInbound.length > 0 || rpcBarrierActive) {
        deferredInbound.push(frame)
        scheduleInboundFlush()
        continue
      }
      if (frame.kind === FRAME_KIND.CTRL_RPC_RES) {
        dispatchRpcResponse(frame)
        rpcBarrierActive = true
        scheduleInboundFlush()
      } else {
        dispatchStreamFrame(frame)
      }
    }
  })

  socket.once('close', () => {
    const closeErr = createHarborError('UNAVAILABLE', 'process-host connection closed')
    if (!disposed && (deferredInbound.length > 0 || rpcBarrierActive)) {
      deferredCloseError = closeErr
      scheduleInboundFlush()
      return
    }
    failPending(closeErr)
  })
  socket.once('error', (cause) => {
    const sockErr = createHarborError('UNAVAILABLE', `process-host socket error: ${cause.message}`)
    if (!disposed && (deferredInbound.length > 0 || rpcBarrierActive)) {
      deferredCloseError = sockErr
      scheduleInboundFlush()
      return
    }
    failPending(sockErr)
  })

  const rpc = <T>(method: string, params?: unknown, timeoutOverrideMs?: number): Promise<Result<T>> => {
    if (disposed || socket.destroyed || !socket.writable) {
      return Promise.resolve(err(createHarborError('UNAVAILABLE', 'process-host client is closed')))
    }
    const id = randomUUID()
    const req: ProcessHostRpcRequest = { id, method, params }
    const frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, req)
    if (!frame.ok) return Promise.resolve(frame)

    return new Promise<Result<T>>((resolveReq) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id)
        resolveReq(err(createHarborError('TIMEOUT', `process-host RPC ${method} timed out`)))
      }, timeoutOverrideMs ?? requestTimeoutMs)
      timer.unref?.()

      pendingRpc.set(id, {
        resolve: resolveReq as (res: Result<unknown>) => void,
        timer
      })
      socket.write(frame.value)
    })
  }

  const helloRes = await rpc<HostHelloResult>(HOST_METHOD.HELLO, {
    token: options.token,
    claimController: options.claimController ?? true
  })
  if (!helloRes.ok) {
    socket.destroy()
    return helloRes
  }

  const createHandle = (info: HostedProcessInfo): HostedProcessHandle => {
    const existing = handles.get(info.sessionId)
    if (existing && !existing.hasExited) {
      existing.info = info
      existing.updateFgPgid(info.fgPgid ?? info.pid)
      return existing
    }
    const handle = new HostedProcessHandle(info, {
      async write(sessionId, data) {
        if (disposed || socket.destroyed || !socket.writable) {
          return err(createHarborError('UNAVAILABLE', 'process-host client is closed'))
        }
        if (handle.info.kind === 'pipe') {
          const rpcChunk = 4 * 1024 * 1024
          for (let offset = 0; offset < data.length || (offset === 0 && data.length === 0); offset += rpcChunk) {
            const slice = data.subarray(offset, offset + rpcChunk)
            const res = await rpc<void>(HOST_METHOD.WRITE, {
              sessionId,
              dataBase64: Buffer.from(slice).toString('base64')
            })
            if (!res.ok) {
              if (res.error.code === 'NOT_FOUND' && res.error.message.includes('Unknown process-host method')) {
                break
              }
              return res
            }
            if (offset + rpcChunk >= data.length) {
              return ok(undefined)
            }
          }
        }
        // Fallback / PTY stream write: enqueue complete frame synchronously.
        const limit = MAX_FRAME_PAYLOAD_BYTES - 2 - Buffer.byteLength(sessionId)
        const chunkSize = handle.info.kind === 'pipe' ? limit : Math.max(data.length, 1)
        for (let offset = 0; offset < data.length; offset += chunkSize) {
          const payload = encodeHostWritePayload(sessionId, data.subarray(offset, offset + chunkSize))
          const frame = encodeFrame(FRAME_KIND.PTY_WRITE, payload)
          if (!frame.ok) return frame
          socket.write(frame.value)
        }
        return ok(undefined)
      },
      async endStdin(sessionId) {
        if (handles.get(sessionId) !== handle) return err(createHarborError('CONFLICT', 'Process replaced'))
        return rpc<void>(HOST_METHOD.END_STDIN, { sessionId })
      },
      async resize(sessionId, cols, rows) {
        return rpc<void>(HOST_METHOD.RESIZE, { sessionId, cols, rows })
      },
      async updateMeta(sessionId, patch, ackSeq) {
        if (handles.get(sessionId) !== handle) return err(createHarborError('CONFLICT', 'Process replaced'))
        const res = await rpc<HostUpdateMetaResult>(HOST_METHOD.UPDATE_META, {
          sessionId,
          patch,
          ackSeq
        })
        if (!res.ok) return res
        return ok(res.value.info)
      },
      async kill(sessionId, signal) {
        if (handles.get(sessionId) !== handle) return err(createHarborError('CONFLICT', 'Process replaced'))
        return rpc<void>(HOST_METHOD.KILL, { sessionId, signal })
      },
      async detach(sessionId) {
        if (handles.get(sessionId) !== handle) return
        handles.delete(sessionId)
        await rpc<void>(HOST_METHOD.DETACH, { sessionId }).catch(() => {})
      }
    })
    handles.set(info.sessionId, handle)
    return handle
  }

  return ok({
    isExternal: true,

    async list(): Promise<Result<readonly HostedProcessInfo[]>> {
      const res = await rpc<HostListResult>(HOST_METHOD.LIST, {})
      if (!res.ok) return res
      return ok(res.value.processes)
    },

    async spawn(spawnOpts: HostedProcessSpawnOptions): Promise<Result<IHostedProcess>> {
      // A session may run many successive OS processes. Never reuse listeners or exit state.
      const previous = handles.get(spawnOpts.sessionId)
      if (previous && !previous.hasExited) return err(createHarborError('CONFLICT', 'Hosted process still active'))
      const placeholder = createHandle({
        sessionId: spawnOpts.sessionId,
        pid: 0,
        kind: spawnOpts.kind,
        running: true,
        exit: null,
        headSeq: 0,
        tailSeq: 0,
        cols: spawnOpts.cols,
        rows: spawnOpts.rows,
        meta: { kind: spawnOpts.kind, ...(spawnOpts.meta ?? {}) },
        startedAtMs: Date.now()
      })
      const res = await rpc<HostSpawnResult>(HOST_METHOD.SPAWN, spawnOpts)
      if (!res.ok) {
        if (handles.get(spawnOpts.sessionId) === placeholder) handles.delete(spawnOpts.sessionId)
        return res
      }
      placeholder.info = res.value.info
      placeholder.updateFgPgid(res.value.info.fgPgid ?? res.value.info.pid)
      return ok(placeholder)
    },

    async attach(sessionId: SessionId, afterSeq = 0): Promise<Result<IHostedProcess>> {
      let placeholder = handles.get(sessionId)
      if (!placeholder) {
        placeholder = createHandle({
          sessionId,
          pid: 0,
          kind: 'pipe',
          running: true,
          exit: null,
          headSeq: 0,
          tailSeq: 0,
          meta: { kind: 'pipe' },
          startedAtMs: Date.now()
        })
      }
      const res = await rpc<HostAttachResult>(HOST_METHOD.ATTACH, { sessionId, afterSeq })
      if (!res.ok) {
        handles.delete(sessionId)
        return res
      }
      placeholder.info = res.value.info
      placeholder.updateFgPgid(res.value.info.fgPgid ?? res.value.info.pid)
      return ok(placeholder)
    },

    async kill(sessionId: SessionId, signal?: string): Promise<Result<void>> {
      return rpc<void>(HOST_METHOD.KILL, { sessionId, signal })
    },

    async prepareHandover(): Promise<Result<void>> {
      return rpc<void>(HOST_METHOD.PREPARE_HANDOVER, {})
    },

    async shutdown(): Promise<Result<void>> {
      const res = await rpc<void>(HOST_METHOD.SHUTDOWN, {}, 10_000)
      disposed = true
      clearDeferredInbound()
      handles.clear()
      socket.destroy()
      return res
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      clearDeferredInbound()
      handles.clear()
      failPending(createHarborError('UNAVAILABLE', 'process-host client disposed'))
      socket.destroy()
    }
  })
}

export function createInlineProcessHost(): IProcessHostClient {
  const handles = new Map<SessionId, HostedProcessHandle>()
  let disposed = false

  const manager = createProcessManager({
    listeners: {
      onOutput(sessionId, chunk) {
        handles.get(sessionId)?.pushChunk(chunk)
      },
      onExit(sessionId, exit) {
        handles.get(sessionId)?.pushExit(exit)
      },
      onFgChange(sessionId, fgPgid) {
        handles.get(sessionId)?.updateFgPgid(fgPgid)
      }
    }
  })

  const createHandle = (info: HostedProcessInfo): HostedProcessHandle => {
    const existing = handles.get(info.sessionId)
    if (existing && !existing.hasExited) {
      existing.info = info
      existing.updateFgPgid(info.fgPgid ?? info.pid)
      return existing
    }
    const handle = new HostedProcessHandle(info, {
      async write(sessionId, data) {
        return manager.write(sessionId, data)
      },
      async endStdin(sessionId) {
        if (handles.get(sessionId) !== handle) return err(createHarborError('CONFLICT', 'Process replaced'))
        return manager.endStdin(sessionId)
      },
      async resize(sessionId, cols, rows) {
        return manager.resize(sessionId, cols, rows)
      },
      async updateMeta(sessionId, patch, ackSeq) {
        if (handles.get(sessionId) !== handle) return err(createHarborError('CONFLICT', 'Process replaced'))
        return manager.updateMeta(sessionId, patch, ackSeq)
      },
      async kill(sessionId, signal) {
        if (handles.get(sessionId) !== handle) return err(createHarborError('CONFLICT', 'Process replaced'))
        return manager.kill(sessionId, signal)
      },
      async detach(sessionId) {
        if (handles.get(sessionId) !== handle) return
        handles.delete(sessionId)
        manager.detach(sessionId)
      }
    })
    handles.set(info.sessionId, handle)
    return handle
  }

  return {
    isExternal: false,

    async list(): Promise<Result<readonly HostedProcessInfo[]>> {
      return ok(manager.list())
    },

    async spawn(options: HostedProcessSpawnOptions): Promise<Result<IHostedProcess>> {
      if (disposed) {
        return err(createHarborError('UNAVAILABLE', 'Inline process host disposed'))
      }
      // A session may run many successive OS processes. Never reuse listeners or exit state.
      const previous = handles.get(options.sessionId)
      if (previous && !previous.hasExited) return err(createHarborError('CONFLICT', 'Hosted process still active'))
      const placeholder = createHandle({
        sessionId: options.sessionId,
        pid: 0,
        kind: options.kind,
        running: true,
        exit: null,
        headSeq: 0,
        tailSeq: 0,
        cols: options.cols,
        rows: options.rows,
        meta: { kind: options.kind, ...(options.meta ?? {}) },
        startedAtMs: Date.now()
      })
      const res = await manager.spawn(options, true)
      if (!res.ok) {
        if (handles.get(options.sessionId) === placeholder) handles.delete(options.sessionId)
        return res
      }
      placeholder.info = res.value
      placeholder.updateFgPgid(res.value.fgPgid ?? res.value.pid)
      if (!res.value.running && res.value.exit) {
        placeholder.pushExit(res.value.exit)
      }
      return ok(placeholder)
    },

    async attach(sessionId: SessionId, afterSeq = 0): Promise<Result<IHostedProcess>> {
      if (disposed) {
        return err(createHarborError('UNAVAILABLE', 'Inline process host disposed'))
      }
      const placeholder = createHandle({
        sessionId,
        pid: 0,
        kind: 'pipe',
        running: true,
        exit: null,
        headSeq: 0,
        tailSeq: 0,
        meta: { kind: 'pipe' },
        startedAtMs: Date.now()
      })
      const res = manager.attach(sessionId, afterSeq)
      if (!res.ok) {
        handles.delete(sessionId)
        return res
      }
      placeholder.info = res.value.info
      placeholder.updateFgPgid(res.value.info.fgPgid ?? res.value.info.pid)
      for (const chunk of res.value.replay) {
        placeholder.pushChunk(chunk)
      }
      if (!res.value.info.running && res.value.info.exit) {
        placeholder.pushExit(res.value.info.exit)
      }
      return ok(placeholder)
    },

    async kill(sessionId: SessionId, signal?: string): Promise<Result<void>> {
      return manager.kill(sessionId, signal)
    },

    async prepareHandover(): Promise<Result<void>> {
      manager.prepareHandover()
      return ok(undefined)
    },

    async shutdown(): Promise<Result<void>> {
      disposed = true
      handles.clear()
      await manager.dispose()
      return ok(undefined)
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      handles.clear()
      await manager.dispose()
    }
  }
}

export interface EnsureProcessHostOptions {
  readonly runDir: string
  readonly token?: string
  readonly entryPath?: string
  readonly startupTimeoutMs?: number
}

function defaultProcessHostEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    // Compiled: server/dist/process-host/internal/process-host-client.js -> server/dist/process-host.js
    resolve(here, '../../process-host.js'),
    // Source / Vitest: server/process-host/internal/process-host-client.ts -> server/dist/process-host.js
    resolve(here, '../../dist/process-host.js')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]!
}

async function waitForProcessHostSocket(
  socketPath: string,
  token: string,
  timeoutMs: number
): Promise<Result<IProcessHostClient>> {
  const deadline = Date.now() + timeoutMs
  let lastError: HarborError | undefined
  while (Date.now() < deadline) {
    const probe = await probeUnixSocket(socketPath, 300)
    if (probe === 'alive') {
      const conn = await connectProcessHost({
        socketPath,
        token,
        claimController: true
      })
      if (conn.ok) return conn
      lastError = conn.error
    } else if (probe === 'indeterminate') {
      lastError = createHarborError(
        'UNAVAILABLE',
        `Process host socket probe is indeterminate at ${socketPath}`
      )
    }
    await new Promise((r) => setTimeout(r, 80))
  }
  return err(
    lastError ?? createHarborError('TIMEOUT', `Timed out waiting for process-host at ${socketPath}`)
  )
}

export async function ensureProcessHost(
  options: EnsureProcessHostOptions
): Promise<Result<IProcessHostClient>> {
  const paths = resolveProcessHostPaths(options.runDir)
  let token = options.token
  if (!token) {
    const tokRes = await loadOrCreateToken(paths.tokenPath)
    if (!tokRes.ok) return tokRes
    token = tokRes.value
  }

  const probe = await probeUnixSocket(paths.socketPath, 300)
  if (probe === 'indeterminate') {
    return err(
      createHarborError(
        'UNAVAILABLE',
        `Process host socket probe is indeterminate at ${paths.socketPath}; refusing to spawn duplicate sidecar`
      )
    )
  }
  if (probe === 'alive') {
    let connected = await connectProcessHost({
      socketPath: paths.socketPath,
      token,
      claimController: true
    })
    if (connected.ok) {
      return connected
    }
    // A previous sidecar can finish closing between probeUnixSocket('alive') and
    // connectProcessHost(). Re-probe briefly only for ECONNREFUSED/ENOENT; fail
    // closed on 'indeterminate' and only spawn once the socket is confirmed 'dead'.
    let socketDead = false
    for (let attempt = 0; attempt < 10; attempt++) {
      const msg = connected.error.message
      if (
        !msg.includes('ECONNREFUSED') &&
        !msg.includes('ENOENT') &&
        !msg.includes('ECONNRESET')
      ) {
        return connected
      }
      await new Promise((r) => setTimeout(r, 80))
      const reProbe = await probeUnixSocket(paths.socketPath, 300)
      if (reProbe === 'indeterminate') {
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Process host socket probe is indeterminate at ${paths.socketPath}; refusing to spawn duplicate sidecar`
          )
        )
      }
      if (reProbe === 'dead') {
        socketDead = true
        break
      }
      connected = await connectProcessHost({
        socketPath: paths.socketPath,
        token,
        claimController: true
      })
      if (connected.ok) {
        return connected
      }
    }
    if (!socketDead) {
      return connected
    }
  }

  const entryPath = options.entryPath ?? defaultProcessHostEntryPath()
  const child = spawn(
    process.execPath,
    [
      entryPath,
      '--run-dir',
      paths.runDir,
      '--socket-path',
      paths.socketPath,
      '--pid-path',
      paths.pidPath,
      '--token-path',
      paths.tokenPath
    ],
    {
      detached: true,
      stdio: 'ignore',
      env: process.env
    }
  )
  child.unref()

  return waitForProcessHostSocket(paths.socketPath, token, options.startupTimeoutMs ?? 5_000)
}

export async function probeProcessHostStatus(runDir: string): Promise<{
  readonly status: 'alive' | 'dead' | 'indeterminate'
  readonly alive: boolean
  readonly pid: number | null
  readonly socketPath: string
  readonly hostedCount?: number
  readonly error?: string
}> {
  const paths = resolveProcessHostPaths(runDir)
  const pidMeta = await readProcessHostPid(paths.pidPath)
  const probe = await probeUnixSocket(paths.socketPath, 300)
  if (probe === 'dead') {
    return {
      status: 'dead',
      alive: false,
      pid: null,
      socketPath: paths.socketPath
    }
  }
  if (probe === 'indeterminate') {
    return {
      status: 'indeterminate',
      alive: false,
      pid: pidMeta?.pid ?? null,
      socketPath: paths.socketPath,
      error: 'Process host socket probe returned indeterminate'
    }
  }
  const trustRes = await verifyPrivateDirTrust(dirname(paths.socketPath))
  if (!trustRes.ok) {
    return {
      status: 'indeterminate',
      alive: false,
      pid: pidMeta?.pid ?? null,
      socketPath: paths.socketPath,
      error: trustRes.error.message
    }
  }
  const tokRes = await loadOrCreateToken(paths.tokenPath)
  if (!tokRes.ok) {
    return {
      status: 'indeterminate',
      alive: false,
      pid: pidMeta?.pid ?? null,
      socketPath: paths.socketPath,
      error: tokRes.error.message
    }
  }
  const conn = await connectProcessHost({
    socketPath: paths.socketPath,
    token: tokRes.value,
    claimController: false,
    connectTimeoutMs: 1000
  })
  if (!conn.ok) {
    return {
      status: 'indeterminate',
      alive: false,
      pid: pidMeta?.pid ?? null,
      socketPath: paths.socketPath,
      error: conn.error.message
    }
  }
  const listRes = await conn.value.list()
  const hostedCount = listRes.ok ? listRes.value.filter((p) => p.running).length : undefined
  await conn.value.dispose()
  if (!listRes.ok) {
    return {
      status: 'indeterminate',
      alive: false,
      pid: pidMeta?.pid ?? null,
      socketPath: paths.socketPath,
      error: listRes.error.message
    }
  }
  return {
    status: 'alive',
    alive: true,
    pid: pidMeta?.pid ?? null,
    socketPath: paths.socketPath,
    ...(hostedCount !== undefined ? { hostedCount } : {})
  }
}

export async function stopDetachedProcessHost(runDir: string, token?: string): Promise<void> {
  const paths = resolveProcessHostPaths(runDir)
  const trustRes = await verifyPrivateDirTrust(dirname(paths.socketPath))
  if (!trustRes.ok) {
    throw new Error(trustRes.error.message)
  }
  const credential = token ?? (await readFile(paths.tokenPath, 'utf8')).trim()
  const conn = await connectProcessHost({
    socketPath: paths.socketPath, token: credential, claimController: false, connectTimeoutMs: 1500
  })
  if (!conn.ok) throw new Error(conn.error.message)
  const result = await conn.value.shutdown()
  if (!result.ok) throw new Error(result.error.message)
}
