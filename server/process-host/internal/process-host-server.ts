import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import {
  createHarborError,
  decodeJsonPayload,
  encodeFrame,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  MAX_FRAME_PAYLOAD_BYTES,
  ok,
  type HarborError,
  type Result
} from '@harbor/contracts'
import { ensurePrivateDir, loadOrCreateToken, verifyBearerToken } from '../../auth/index.js'
import { publishUnixSocket, type PublishedUnixSocket } from '../../socket-publisher/index.js'
import { createProcessManager, type ProcessManager } from './process-manager.js'
import {
  decodeHostWritePayload,
  encodeHostOutputPayload,
  HOST_METHOD,
  type HostAttachParams,
  type HostDetachParams,
  type HostEndStdinParams,
  type HostHelloParams,
  type HostKillParams,
  type HostResizeParams,
  type HostSpawnParams,
  type HostUpdateMetaParams,
  type HostWriteParams,
  type ProcessHostEventPayload,
  type ProcessHostRpcRequest,
  type ProcessHostRpcResponse
} from './protocol.js'

export interface ProcessHostPidMetadata {
  readonly pid: number
  readonly socketPath: string
  readonly startedAtMs: number
}

export interface ProcessHostPaths {
  readonly runDir: string
  readonly socketPath: string
  readonly pidPath: string
  readonly tokenPath: string
}

export function resolveProcessHostPaths(runDir: string): ProcessHostPaths {
  const dir = resolve(runDir)
  return {
    runDir: dir,
    socketPath: join(dir, 'process-host.sock'),
    pidPath: join(dir, 'process-host.pid'),
    tokenPath: join(dir, 'daemon.token')
  }
}

export interface ProcessHostServerOptions {
  readonly socketPath: string
  readonly pidPath?: string
  readonly token: string
  readonly exitedRetentionMs?: number
  readonly maxBufferBytes?: number
  readonly onShutdownRequested?: () => void
}

export interface ProcessHostServerHandle {
  readonly socketPath: string
  readonly pid: number
  readonly manager: ProcessManager
  close(killChildren?: boolean): Promise<void>
}

interface ClientState {
  readonly socket: Socket
  authenticated: boolean
  isController: boolean
}

function writeFrameSafe(socket: Socket, bytes: Uint8Array): void {
  if (socket.destroyed || !socket.writable) return
  if (socket.writableLength > MAX_FRAME_PAYLOAD_BYTES * 2) {
    socket.destroy()
    return
  }
  socket.write(bytes)
}

function sendRpcResult(socket: Socket, id: string, result: unknown): void {
  const res: ProcessHostRpcResponse = { id, result }
  const encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, res)
  if (encoded.ok) writeFrameSafe(socket, encoded.value)
}

function sendRpcError(socket: Socket, id: string, error: HarborError): void {
  const res: ProcessHostRpcResponse = { id, error }
  const encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, res)
  if (encoded.ok) writeFrameSafe(socket, encoded.value)
}

function sendControlEvent(socket: Socket, event: ProcessHostEventPayload): void {
  const encoded = encodeJsonFrame(FRAME_KIND.CTRL_EVENT, event)
  if (encoded.ok) writeFrameSafe(socket, encoded.value)
}

export async function startProcessHostServer(
  options: ProcessHostServerOptions
): Promise<Result<ProcessHostServerHandle>> {
  const dirRes = await ensurePrivateDir(dirname(options.socketPath))
  if (!dirRes.ok) return dirRes

  if (options.pidPath) {
    await mkdir(dirname(options.pidPath), { recursive: true, mode: 0o700 })
  }

  let activeController: ClientState | null = null
  const clients = new Set<ClientState>()
  let closed = false

  const manager = createProcessManager({
    exitedRetentionMs: options.exitedRetentionMs,
    maxBufferBytes: options.maxBufferBytes,
    listeners: {
      onOutput(sessionId, chunk) {
        if (!activeController || activeController.socket.destroyed) return
        const payload = encodeHostOutputPayload(sessionId, chunk.seq, chunk.stream, chunk.data)
        const encoded = encodeFrame(FRAME_KIND.PTY_DATA, payload)
        if (encoded.ok) {
          const socket = activeController.socket
          writeFrameSafe(socket, encoded.value)
          // The frame is already accepted. Stop reading this producer until drain.
          if (socket.writableNeedDrain) manager.pausePipe(sessionId)
        }
      },
      onExit(sessionId, exit) {
        if (!activeController || activeController.socket.destroyed) return
        sendControlEvent(activeController.socket, { event: 'exit', sessionId, exit })
      },
      onFgChange(sessionId, fgPgid) {
        if (!activeController || activeController.socket.destroyed) return
        sendControlEvent(activeController.socket, { event: 'fg', sessionId, fgPgid })
      }
    }
  })

  let published: PublishedUnixSocket | null = null
  const server = createServer((socket) => {
    const state: ClientState = {
      socket,
      authenticated: false,
      isController: false
    }
    clients.add(state)
    socket.on('drain', () => {
      if (activeController === state) manager.resumePipes()
    })

    const authTimer = setTimeout(() => {
      if (!state.authenticated && !socket.destroyed) {
        socket.destroy()
      }
    }, 10_000)
    authTimer.unref?.()

    const decoder = new FrameDecoder()
    let processing = Promise.resolve()

    const handleRpc = async (req: ProcessHostRpcRequest): Promise<void> => {
      if (!req.id || typeof req.method !== 'string') return

      if (req.method === HOST_METHOD.HELLO) {
        const params = (req.params ?? {}) as Partial<HostHelloParams>
        if (typeof params.token !== 'string' || !verifyBearerToken(params.token, options.token)) {
          sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Invalid process-host token'))
          socket.end()
          return
        }
        state.authenticated = true
        clearTimeout(authTimer)

        if (params.claimController !== false) {
          if (activeController && activeController !== state) {
            manager.prepareHandover()
            activeController.isController = false
            activeController.socket.destroy()
          }
          state.isController = true
          activeController = state
        }

        sendRpcResult(socket, req.id, {
          pid: process.pid,
          hostedCount: manager.list().length
        })
        return
      }

      if (!state.authenticated) {
        sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Authenticate with hello first'))
        socket.end()
        return
      }

      switch (req.method) {
        case HOST_METHOD.LIST:
          sendRpcResult(socket, req.id, { processes: manager.list() })
          return

        case HOST_METHOD.SPAWN: {
          if (!state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          const params = req.params as HostSpawnParams
          // Defer attached live streaming until after CTRL_RPC_RES so initial output/exit
          // never precedes the spawn response on the wire.
          const spawned = await manager.spawn(params, false)
          if (!spawned.ok) {
            sendRpcError(socket, req.id, spawned.error)
            return
          }
          sendRpcResult(socket, req.id, { info: spawned.value })
          const attached = manager.attach(params.sessionId, 0)
          if (attached.ok) {
            for (const chunk of attached.value.replay) {
              const payload = encodeHostOutputPayload(
                params.sessionId,
                chunk.seq,
                chunk.stream,
                chunk.data
              )
              const frame = encodeFrame(FRAME_KIND.PTY_DATA, payload)
              if (frame.ok) writeFrameSafe(socket, frame.value)
            }
            if (!attached.value.info.running && attached.value.info.exit) {
              sendControlEvent(socket, {
                event: 'exit',
                sessionId: params.sessionId,
                exit: attached.value.info.exit
              })
            }
          }
          return
        }

        case HOST_METHOD.ATTACH: {
          if (!state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          const params = req.params as HostAttachParams
          const attached = manager.attach(params.sessionId, params.afterSeq ?? 0)
          if (!attached.ok) {
            sendRpcError(socket, req.id, attached.error)
            return
          }
          sendRpcResult(socket, req.id, { info: attached.value.info })
          for (const chunk of attached.value.replay) {
            const payload = encodeHostOutputPayload(
              params.sessionId,
              chunk.seq,
              chunk.stream,
              chunk.data
            )
            const frame = encodeFrame(FRAME_KIND.PTY_DATA, payload)
            if (frame.ok) writeFrameSafe(socket, frame.value)
          }
          if (!attached.value.info.running && attached.value.info.exit) {
            sendControlEvent(socket, {
              event: 'exit',
              sessionId: params.sessionId,
              exit: attached.value.info.exit
            })
          }
          return
        }

        case HOST_METHOD.DETACH: {
          if (!state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          const params = req.params as HostDetachParams
          const res = manager.detach(params.sessionId)
          if (!res.ok) {
            sendRpcError(socket, req.id, res.error)
            return
          }
          sendRpcResult(socket, req.id, { ok: true })
          return
        }

        case HOST_METHOD.WRITE: {
          if (!state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          const params = req.params as HostWriteParams
          if (typeof params?.sessionId !== 'string' || typeof params?.dataBase64 !== 'string') {
            sendRpcError(socket, req.id, createHarborError('INVALID_ARGUMENT', 'sessionId and dataBase64 are required'))
            return
          }
          const res = manager.write(params.sessionId, Buffer.from(params.dataBase64, 'base64'))
          if (!res.ok) {
            sendRpcError(socket, req.id, res.error)
            return
          }
          sendRpcResult(socket, req.id, { ok: true })
          return
        }

        case HOST_METHOD.END_STDIN: {
          if (!state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          const params = req.params as HostEndStdinParams
          const res = manager.endStdin(params.sessionId)
          if (!res.ok) {
            sendRpcError(socket, req.id, res.error)
            return
          }
          sendRpcResult(socket, req.id, { ok: true })
          return
        }

        case HOST_METHOD.RESIZE: {
          if (!state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          const params = req.params as HostResizeParams
          const res = manager.resize(params.sessionId, params.cols, params.rows)
          if (!res.ok) {
            sendRpcError(socket, req.id, res.error)
            return
          }
          sendRpcResult(socket, req.id, { ok: true })
          return
        }

        case HOST_METHOD.UPDATE_META: {
          if (!state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          const params = req.params as HostUpdateMetaParams
          const res = manager.updateMeta(params.sessionId, params.patch ?? {}, params.ackSeq)
          if (!res.ok) {
            sendRpcError(socket, req.id, res.error)
            return
          }
          sendRpcResult(socket, req.id, { info: res.value })
          return
        }

        case HOST_METHOD.KILL: {
          if (!state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          const params = req.params as HostKillParams
          const res = manager.kill(params.sessionId, params.signal)
          if (!res.ok) {
            sendRpcError(socket, req.id, res.error)
            return
          }
          sendRpcResult(socket, req.id, { ok: true })
          return
        }

        case HOST_METHOD.PREPARE_HANDOVER:
          if (!state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          manager.prepareHandover()
          sendRpcResult(socket, req.id, { ok: true })
          return

        case HOST_METHOD.SHUTDOWN: {
          // An authenticated orphan cleanup must never evict a live controller.
          if (activeController && !state.isController) {
            sendRpcError(socket, req.id, createHarborError('UNAUTHORIZED', 'Controller role required'))
            return
          }
          sendRpcResult(socket, req.id, { ok: true })
          const timer = setTimeout(() => {
            void closeHandle(true).finally(() => {
              options.onShutdownRequested?.()
            })
          }, 15)
          timer.unref?.()
          return
        }

        default:
          sendRpcError(
            socket,
            req.id,
            createHarborError('NOT_FOUND', `Unknown process-host method: ${req.method}`)
          )
      }
    }

    socket.on('data', (chunk: Buffer) => {
      const decoded = decoder.push(chunk)
      if (!decoded.ok) {
        socket.destroy()
        return
      }
      processing = processing.then(async () => {
        for (const frame of decoded.value) {
          if (frame.kind === FRAME_KIND.CTRL_RPC_REQ) {
            const parsed = decodeJsonPayload<ProcessHostRpcRequest>(frame.payload)
            if (parsed.ok) {
              await handleRpc(parsed.value)
            }
          } else if (frame.kind === FRAME_KIND.PTY_WRITE) {
            if (!state.authenticated || !state.isController) {
              socket.destroy()
              return
            }
            const writeMsg = decodeHostWritePayload(frame.payload)
            if (writeMsg) {
              manager.write(writeMsg.sessionId, writeMsg.data)
            }
          }
        }
      })
    })

    const cleanupSocket = (): void => {
      clearTimeout(authTimer)
      clients.delete(state)
      if (activeController === state) {
        activeController = null
        manager.prepareHandover()
      }
    }

    socket.once('close', cleanupSocket)
    socket.once('error', cleanupSocket)
  })

  const pubRes = await publishUnixSocket(server, options.socketPath)
  if (!pubRes.ok) {
    await manager.dispose()
    return pubRes
  }
  published = pubRes.value

  if (options.pidPath) {
    const pidMeta: ProcessHostPidMetadata = {
      pid: process.pid,
      socketPath: published.canonicalPath,
      startedAtMs: Date.now()
    }
    await writeFile(options.pidPath, JSON.stringify(pidMeta), { mode: 0o600 })
  }

  const closeHandle = async (killChildren = true): Promise<void> => {
    if (closed) return
    closed = true
    for (const c of clients) {
      c.socket.destroy()
    }
    clients.clear()
    manager.prepareHandover()
    activeController = null

    if (published) {
      await published.close()
      published = null
    }
    if (options.pidPath) {
      await unlink(options.pidPath).catch(() => {})
    }
    if (killChildren) {
      await manager.dispose()
    }
  }

  return ok({
    socketPath: published.canonicalPath,
    pid: process.pid,
    manager,
    close: closeHandle
  })
}

export async function readProcessHostPid(pidPath: string): Promise<ProcessHostPidMetadata | null> {
  try {
    const raw = await readFile(pidPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ProcessHostPidMetadata>
    if (typeof parsed.pid === 'number' && typeof parsed.socketPath === 'string') {
      return parsed as ProcessHostPidMetadata
    }
    return null
  } catch {
    return null
  }
}

export async function runProcessHostCli(argv: readonly string[]): Promise<void> {
  let runDir = ''
  let socketPath = ''
  let pidPath = ''
  let tokenPath = ''

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--run-dir' && next) {
      runDir = next
      i++
    } else if (arg === '--socket-path' && next) {
      socketPath = next
      i++
    } else if (arg === '--pid-path' && next) {
      pidPath = next
      i++
    } else if (arg === '--token-path' && next) {
      tokenPath = next
      i++
    }
  }

  if (!runDir && !socketPath) {
    throw new Error('process-host requires --run-dir or --socket-path')
  }

  const defaults = runDir ? resolveProcessHostPaths(runDir) : null
  const finalSocketPath = socketPath || defaults!.socketPath
  const finalPidPath = pidPath || defaults?.pidPath
  const finalTokenPath = tokenPath || defaults?.tokenPath

  if (!finalTokenPath) {
    throw new Error('process-host requires --token-path or --run-dir')
  }

  const tokenRes = await loadOrCreateToken(finalTokenPath)
  if (!tokenRes.ok) {
    throw new Error(tokenRes.error.message)
  }

  const started = await startProcessHostServer({
    socketPath: finalSocketPath,
    pidPath: finalPidPath,
    token: tokenRes.value,
    onShutdownRequested() {
      process.exit(0)
    }
  })
  if (!started.ok) {
    throw new Error(started.error.message)
  }

  const handle = started.value
  const onSignal = (): void => {
    void handle.close(true).finally(() => {
      process.exit(0)
    })
  }
  process.once('SIGTERM', onSignal)
  process.once('SIGINT', onSignal)
}
