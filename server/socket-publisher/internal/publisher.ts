import { randomBytes } from 'node:crypto'
import { chmod, link, rename, unlink } from 'node:fs/promises'
import { createConnection, type Server } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { createHarborError, err, ok, type Result } from '@harbor/contracts'

export type SocketProbeState = 'alive' | 'dead' | 'indeterminate'

export interface PublishUnixSocketOptions {
  readonly probeTimeoutMs?: number
}

export interface PublishedUnixSocket {
  readonly canonicalPath: string
  close(): Promise<void>
}

export function probeUnixSocket(
  socketPath: string,
  timeoutMs = 1000
): Promise<SocketProbeState> {
  return new Promise<SocketProbeState>((resolveProbe) => {
    let settled = false
    const finish = (state: SocketProbeState, graceful = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.on('error', () => {})
      if (graceful) {
        socket.resume()
        socket.end()
        const cleanup = setTimeout(() => socket.destroy(), 50)
        cleanup.unref?.()
      } else {
        socket.destroy()
      }
      resolveProbe(state)
    }

    const socket = createConnection({ path: socketPath })
    const timer = setTimeout(() => finish('indeterminate'), timeoutMs)
    timer.unref?.()

    socket.once('connect', () => finish('alive', true))
    socket.once('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ECONNREFUSED' || cause.code === 'ENOENT') {
        finish('dead')
        return
      }
      finish('indeterminate')
    })
  })
}

function listenOnPath(server: Server, path: string): Promise<Result<void>> {
  return new Promise<Result<void>>((resolveListen) => {
    const onError = (cause: Error): void => {
      server.removeListener('listening', onListening)
      resolveListen(
        err(
          createHarborError(
            'UNAVAILABLE',
            `Failed to bind Unix socket at ${path}: ${cause.message}`
          )
        )
      )
    }

    const onListening = (): void => {
      server.removeListener('error', onError)
      resolveListen(ok(undefined))
    }

    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(path)
  })
}

function closeNetServer(server: Server): Promise<void> {
  return new Promise<void>((resolveClose) => {
    if (!server.listening) {
      resolveClose()
      return
    }
    server.close(() => resolveClose())
  })
}

async function unlinkIfExists(targetPath: string): Promise<void> {
  try {
    await unlink(targetPath)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      // Best-effort cleanup of own scratch name
    }
  }
}

export async function publishUnixSocket(
  server: Server,
  canonicalPath: string,
  options: PublishUnixSocketOptions = {}
): Promise<Result<PublishedUnixSocket>> {
  if (!canonicalPath || canonicalPath.trim().length === 0) {
    return err(createHarborError('INVALID_ARGUMENT', 'canonicalPath must not be empty'))
  }

  const probeTimeoutMs = options.probeTimeoutMs ?? 1000
  const resolvedCanonical = resolve(canonicalPath)
  const runtimeDir = dirname(resolvedCanonical)
  const privatePath = join(runtimeDir, `.p${randomBytes(6).toString('hex')}`)

  const bindRes = await listenOnPath(server, privatePath)
  if (!bindRes.ok) {
    await unlinkIfExists(privatePath)
    return bindRes
  }

  if (process.platform !== 'win32') {
    try {
      await chmod(privatePath, 0o600)
    } catch (cause) {
      await closeNetServer(server)
      await unlinkIfExists(privatePath)
      return err(
        createHarborError(
          'UNSAFE_PATH',
          `Failed to set 0o600 permissions on ${privatePath}: ${(cause as Error).message}`
        )
      )
    }
  }

  const failPublish = async (
    code: 'CONFLICT' | 'UNAVAILABLE' | 'INTERNAL',
    message: string
  ): Promise<Result<PublishedUnixSocket>> => {
    await closeNetServer(server)
    await unlinkIfExists(privatePath)
    return err(createHarborError(code, message))
  }

  let published = false

  try {
    await link(privatePath, resolvedCanonical)
    published = true
    await unlinkIfExists(privatePath)
  } catch (cause) {
    const errno = (cause as NodeJS.ErrnoException).code
    if (errno !== 'EEXIST') {
      return failPublish(
        'INTERNAL',
        `Failed to link ${privatePath} to ${resolvedCanonical}: ${(cause as Error).message}`
      )
    }

    // Incumbent entry exists: probe liveness. ONLY ECONNREFUSED/ENOENT proves death.
    const firstProbe = await probeUnixSocket(resolvedCanonical, probeTimeoutMs)
    if (firstProbe === 'alive') {
      return failPublish(
        'CONFLICT',
        `Another live daemon is already listening on ${resolvedCanonical}`
      )
    }
    if (firstProbe === 'indeterminate') {
      return failPublish(
        'UNAVAILABLE',
        `Cannot determine liveness of existing socket at ${resolvedCanonical}; refusing to replace`
      )
    }

    // Re-check before atomic rename replacement.
    const secondProbe = await probeUnixSocket(resolvedCanonical, probeTimeoutMs)
    if (secondProbe === 'alive') {
      return failPublish(
        'CONFLICT',
        `Another live daemon became active on ${resolvedCanonical}`
      )
    }
    if (secondProbe === 'indeterminate') {
      return failPublish(
        'UNAVAILABLE',
        `Cannot confirm death of existing socket at ${resolvedCanonical}; refusing to replace`
      )
    }

    try {
      await rename(privatePath, resolvedCanonical)
      published = true
    } catch (renameCause) {
      return failPublish(
        'INTERNAL',
        `Failed to atomically replace ${resolvedCanonical}: ${(renameCause as Error).message}`
      )
    }
  }

  if (!published) {
    return failPublish('INTERNAL', `Failed to publish socket at ${resolvedCanonical}`)
  }

  let closed = false
  return ok({
    canonicalPath: resolvedCanonical,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      await closeNetServer(server)
      // Clean up our own scratch path if it still exists; NEVER unlink resolvedCanonical!
      await unlinkIfExists(privatePath)
    }
  })
}
