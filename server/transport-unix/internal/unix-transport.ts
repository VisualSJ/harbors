import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { dirname } from 'node:path'
import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  createHarborError,
  createProtocolCompatError,
  decodeJsonPayload,
  FRAME_KIND,
  FrameDecoder,
  HelloParamsSchema,
  MAX_FRAME_PAYLOAD_BYTES,
  normalizeBuildId,
  ok,
  PROTOCOL_VERSION,
  RPC_METHOD,
  RpcRequestSchema,
  SERVER_CAPABILITIES,
  type Result,
  type RpcResponse,
  type WireFrame
} from '@harbor/contracts'
import { ensurePrivateDir, verifyBearerToken } from '../../auth/index.js'
import { publishUnixSocket } from '../../socket-publisher/index.js'
import {
  createTransportRouter, frameSender, writeRpcResponse,
  type RpcDeliveryObserver, type TransportConnection, type TransportHandler
} from '../../transport-common/index.js'

export type UnixClientKind = TransportConnection['clientKind']
export type UnixTransportConnection = TransportConnection
export type UnixTransportHandler = TransportHandler

export interface UnixTransportOptions {
  readonly socketPath: string
  readonly token: string
  readonly handler: UnixTransportHandler
  readonly getServerInfo?: () => Readonly<Record<string, unknown>>
  readonly authTimeoutMs?: number
  readonly probeTimeoutMs?: number
  readonly buildId?: string
}

export interface UnixTransportServer {
  readonly socketPath: string
  close(): Promise<void>
}

function canWrite(socket: Socket): boolean {
  if (socket.destroyed || !socket.writable) return false
  // A false from socket.write means its bytes are already queued. Bound the
  // queue before accepting another frame instead of retrying the same write.
  if (socket.writableLength > MAX_FRAME_PAYLOAD_BYTES) {
    socket.destroy()
    return false
  }
  return true
}

function sendRpcResponse(
  socket: Socket, response: RpcResponse, closeAfter = false, observer?: RpcDeliveryObserver
): void {
  writeRpcResponse(response, {
    active: () => canWrite(socket),
    write(bytes, done) {
      if (closeAfter) socket.end(bytes, done)
      else socket.write(bytes, done)
    },
    abort: () => socket.destroy()
  }, observer)
}

export async function startUnixTransport(
  options: UnixTransportOptions
): Promise<Result<UnixTransportServer>> {
  const { socketPath, token } = options
  const authTimeoutMs = options.authTimeoutMs ?? 10_000

  const dirRes = await ensurePrivateDir(dirname(socketPath))
  if (!dirRes.ok) {
    return dirRes
  }

  const activeSockets = new Set<Socket>()

  const server = createServer((socket: Socket) => {
    activeSockets.add(socket)
    const decoder = new FrameDecoder()
    let router: ReturnType<typeof createTransportRouter> | undefined

    const authTimer = setTimeout(() => {
      if (!router && !socket.destroyed) {
        socket.destroy()
      }
    }, authTimeoutMs)
    authTimer.unref?.()

    const cleanupConnection = (): void => {
      clearTimeout(authTimer)
      activeSockets.delete(socket)
      router?.onDisconnect()
    }

    const handleFrame = (frame: WireFrame): void => {
      if (!router) {
        if (frame.kind !== FRAME_KIND.CTRL_RPC_REQ) {
          socket.destroy()
          return
        }

        const jsonRes = decodeJsonPayload<unknown>(frame.payload)
        if (!jsonRes.ok) {
          socket.destroy()
          return
        }

        const parsedReq = RpcRequestSchema.safeParse(jsonRes.value)
        if (!parsedReq.success) {
          socket.destroy()
          return
        }

        const req = parsedReq.data
        if (req.method !== RPC_METHOD.HELLO) {
          sendRpcResponse(
            socket,
            {
              id: req.id,
              error: createHarborError('UNAUTHORIZED', 'Must authenticate with hello first')
            },
            true
          )
          return
        }

        const parsedHello = HelloParamsSchema.safeParse(req.params)
        if (!parsedHello.success) {
          sendRpcResponse(
            socket,
            {
              id: req.id,
              error: createHarborError('INVALID_ARGUMENT', 'Invalid hello parameters')
            },
            true
          )
          return
        }

        if (parsedHello.data.protocolVersion !== PROTOCOL_VERSION) {
          const compatError = createProtocolCompatError({
            code: 'INVALID_NEGOTIATION',
            layer: 'rpc',
            localVersion: COMPAT_PROTOCOL_VERSION,
            remoteVersion: parsedHello.data.protocolVersion,
            upgradeTarget: parsedHello.data.protocolVersion < PROTOCOL_VERSION ? 'local' : 'remote',
            message: `Unsupported protocolVersion ${parsedHello.data.protocolVersion}; expected ${PROTOCOL_VERSION}`
          })
          sendRpcResponse(
            socket,
            {
              id: req.id,
              error: createHarborError('INVALID_ARGUMENT', compatError.message, { compatError })
            },
            true
          )
          return
        }

        const localBuildId = normalizeBuildId(options.buildId)
        const remoteBuildId = normalizeBuildId(parsedHello.data.buildId)
        if (localBuildId && remoteBuildId && localBuildId !== remoteBuildId) {
          sendRpcResponse(
            socket,
            {
              id: req.id,
              error: createHarborError(
                'CONFLICT',
                '本机 CLI 与 Daemon 构建不一致，请完成更新或重启',
                {
                  buildMismatch: true,
                  layer: 'rpc',
                  localBuildId,
                  remoteBuildId,
                  upgradeTarget: 'local'
                }
              )
            },
            true
          )
          return
        }

        if (!verifyBearerToken(token, parsedHello.data.token)) {
          sendRpcResponse(
            socket,
            {
              id: req.id,
              error: createHarborError('UNAUTHORIZED', 'Invalid bearer token')
            },
            true
          )
          return
        }

        clearTimeout(authTimer)

        const conn: UnixTransportConnection = {
          id: `unix_${randomUUID()}`,
          transport: 'unix',
          clientKind: parsedHello.data.clientKind,
          capabilities: parsedHello.data.capabilities,
          ...(parsedHello.data.managedSessionId
            ? { managedSessionId: parsedHello.data.managedSessionId }
            : {}),
          ...(parsedHello.data.managedAgent ? { managedAgent: true } : {}),
          ...frameSender(() => canWrite(socket), bytes => socket.write(bytes)),
          close(): void {
            if (!socket.destroyed) {
              socket.end()
            }
          }
        }

        router = createTransportRouter(
          conn,
          {
            ...options,
            getHelloMetadata: () => ({
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: COMPAT_PROTOCOL_VERSION,
              wireVersion: COMPAT_PROTOCOL_VERSION,
              capabilities: SERVER_CAPABILITIES,
              maxFrameBytes: MAX_FRAME_PAYLOAD_BYTES,
              ...(localBuildId ? { buildId: localBuildId } : {})
            })
          },
          (response, observer) => sendRpcResponse(socket, response, false, observer)
        )
        router.onConnect(req.id)
        return
      }

      router.onFrame(frame)
    }

    socket.on('data', (chunk: Buffer) => {
      const decoded = decoder.push(
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      )
      if (!decoded.ok) {
        socket.destroy()
        return
      }
      for (const frame of decoded.value) {
        if (!canWrite(socket)) break
        handleFrame(frame)
      }
    })

    socket.on('error', cleanupConnection)
    socket.on('close', cleanupConnection)
  })

  const publishedRes = await publishUnixSocket(server, socketPath, {
    probeTimeoutMs: options.probeTimeoutMs
  })
  if (!publishedRes.ok) {
    return publishedRes
  }

  const published = publishedRes.value

  return ok({
    socketPath: published.canonicalPath,
    async close(): Promise<void> {
      for (const sock of activeSockets) {
        sock.destroy()
      }
      activeSockets.clear()
      await published.close()
    }
  })
}
