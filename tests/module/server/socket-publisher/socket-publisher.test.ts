import { chmod, lstat, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createConnection, createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { probeUnixSocket, publishUnixSocket, type PublishedUnixSocket } from '../../../../server/socket-publisher/index.js'

function connectAndReadPing(socketPath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const client = createConnection({ path: socketPath })
    let buf = ''
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      client.end()
    })
    client.on('end', () => resolve(buf))
    client.on('error', reject)
  })
}

describe('server/socket-publisher', () => {
  const tempDirs: string[] = []
  const handles: PublishedUnixSocket[] = []
  const rawServers: Server[] = []

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close()
    }
    while (rawServers.length > 0) {
      const srv = rawServers.pop()!
      if (srv.listening) {
        await new Promise<void>((resolve) => srv.close(() => resolve()))
      }
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('publishes atomically, leaves canonical socket intact on shutdown, and replaces stale dead socket cleanly', async () => {
    const dir = await mkdtemp(join('/tmp', 'hb-sp-'))
    await chmod(dir, 0o700)
    tempDirs.push(dir)

    const canonicalPath = join(dir, 'daemon.sock')

    // 1. First daemon publishes
    const firstServer = createServer((sock) => {
      sock.on('error', () => {})
      sock.end('first')
    })
    const firstPub = await publishUnixSocket(firstServer, canonicalPath)
    expect(firstPub.ok).toBe(true)
    if (!firstPub.ok) return

    expect(await connectAndReadPing(canonicalPath)).toBe('first')

    // No scratch .p* files should remain
    const entriesAfterFirst = await readdir(dir)
    expect(entriesAfterFirst.filter((name) => name.startsWith('.p'))).toEqual([])

    // 2. Shutdown first daemon: MUST NOT unlink canonicalPath!
    await firstPub.value.close()
    const staleStat = await lstat(canonicalPath)
    expect(staleStat.isSocket()).toBe(true)
    expect(await probeUnixSocket(canonicalPath)).toBe('dead')

    // 3. Second daemon detects dead incumbent (ECONNREFUSED) and atomically replaces it
    const secondServer = createServer((sock) => {
      sock.on('error', () => {})
      sock.end('second')
    })
    const secondPub = await publishUnixSocket(secondServer, canonicalPath)
    expect(secondPub.ok).toBe(true)
    if (!secondPub.ok) return
    handles.push(secondPub.value)

    expect(await connectAndReadPing(canonicalPath)).toBe('second')

    const entriesAfterSecond = await readdir(dir)
    expect(entriesAfterSecond.filter((name) => name.startsWith('.p'))).toEqual([])
  })

  it('refuses to overwrite a live listening socket and leaves incumbent untouched', async () => {
    const dir = await mkdtemp(join('/tmp', 'hb-sp-'))
    await chmod(dir, 0o700)
    tempDirs.push(dir)

    const canonicalPath = join(dir, 'daemon.sock')

    const incumbentServer = createServer((sock) => {
      sock.on('error', () => {})
      sock.end('incumbent')
    })
    const incumbentPub = await publishUnixSocket(incumbentServer, canonicalPath)
    expect(incumbentPub.ok).toBe(true)
    if (!incumbentPub.ok) return
    handles.push(incumbentPub.value)

    const challengerServer = createServer((sock) => {
      sock.on('error', () => {})
      sock.end('challenger')
    })
    rawServers.push(challengerServer)

    const challengerPub = await publishUnixSocket(challengerServer, canonicalPath)
    expect(challengerPub.ok).toBe(false)
    if (!challengerPub.ok) {
      expect(challengerPub.error.code).toBe('CONFLICT')
    }

    // Incumbent must remain reachable and no scratch files should be left behind
    expect(await connectAndReadPing(canonicalPath)).toBe('incumbent')
    const entries = await readdir(dir)
    expect(entries.filter((name) => name.startsWith('.p'))).toEqual([])
  })
})
