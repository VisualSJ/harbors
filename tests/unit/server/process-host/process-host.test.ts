import { Socket } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostedProcessChunk, HostedProcessExit } from '@harbor/contracts'
import {
  connectProcessHost,
  createInlineProcessHost,
  createProcessManager,
  stopDetachedProcessHost,
  startProcessHostServer,
  type ProcessHostServerHandle
} from '../../../../server/process-host/index.js'
import { ProcessOutputRingBuffer } from '../../../../server/process-host/internal/ring-buffer.js'

const cleanupFns: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn().catch(() => {})
  }
})

describe('process-host server & client', () => {
  it('pauses a pipe for a slow controller and delivers the full stream after drain', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hb-slow-'))
    cleanupFns.push(() => rm(dir, { recursive: true, force: true }))
    const options = { socketPath: join(dir, 'host.sock'), token: 'test-slow-controller-token' }
    const server = await startProcessHostServer(options)
    if (!server.ok) throw Error(server.error.message)
    cleanupFns.push(() => server.value.close(true))
    const pause = vi.spyOn(server.value.manager, 'pausePipe')
    const connect = vi.spyOn(Socket.prototype, 'connect')
    const client = await connectProcessHost(options)
    const reader = connect.mock.contexts[0] as Socket
    connect.mockRestore()
    if (!client.ok) throw Error(client.error.message)
    cleanupFns.push(() => client.value.dispose())
    const proc = await client.value.spawn({
      sessionId: 'slow', kind: 'pipe', command: process.execPath, cwd: dir,
      args: ['-e', "process.stdin.once('data', () => { process.stdin.pause(); process.stdout.end(Buffer.alloc(40 * 1024 * 1024)) })"]
    })
    if (!proc.ok) throw Error(proc.error.message)
    let bytes = 0
    proc.value.onData(chunk => { bytes += chunk.data.length })
    reader.pause()
    const written = proc.value.write('start')
    try {
      await vi.waitFor(() => expect(pause).toHaveBeenCalledWith('slow'), { timeout: 3000 })
      expect(bytes).toBe(0)
    } finally {
      reader.resume()
    }
    expect((await written).ok).toBe(true)
    await vi.waitFor(() => expect(bytes).toBe(40 * 1024 * 1024), { timeout: 5000 })
    expect((await client.value.list()).ok).toBe(true)
  }, 10000)

  it('survives controller disconnect / eviction and replays buffered pipe output from afterSeq', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hb-ph-test-'))
    cleanupFns.push(() => rm(dir, { recursive: true, force: true }))

    const sock = join(dir, 'process-host.sock')
    const pidPath = join(dir, 'process-host.pid')
    const token = 'test-secret-token-123456'

    const serverRes = await startProcessHostServer({
      socketPath: sock,
      pidPath,
      token
    })
    expect(serverRes.ok).toBe(true)
    if (!serverRes.ok) return
    const server: ProcessHostServerHandle = serverRes.value
    cleanupFns.push(() => server.close(true))

    const clientARes = await connectProcessHost({ socketPath: sock, token, claimController: true })
    expect(clientARes.ok).toBe(true)
    if (!clientARes.ok) return
    const clientA = clientARes.value
    await expect(stopDetachedProcessHost(dir, token)).rejects.toThrow('Controller role required')

    const spawnedRes = await clientA.spawn({
      sessionId: 'sess_handover',
      kind: 'pipe',
      command: process.execPath,
      args: [
        '-e',
        `
        const rl = require('node:readline').createInterface({ input: process.stdin });
        console.log('line-1');
        rl.on('line', (line) => {
          console.log('echo:' + line);
          if (line === 'bye') process.exit(0);
        });
        `
      ],
      cwd: dir,
      meta: { kind: 'pipe', agentKind: 'claude', externalSessionId: 'ext-1', turnId: 'turn-1' }
    })
    expect(spawnedRes.ok).toBe(true)
    if (!spawnedRes.ok) return
    const procA = spawnedRes.value
    const childPid = procA.info.pid

    const chunksA: HostedProcessChunk[] = []
    procA.onData((chunk) => chunksA.push(chunk))

    // Wait for line-1
    await vi.waitFor(() => {
      expect(chunksA.map((c) => Buffer.from(c.data).toString('utf8')).join('')).toContain('line-1')
    })
    const seqAfterLine1 = chunksA[chunksA.length - 1]!.seq
    await procA.updateMeta({ turnId: 'turn-2' }, seqAfterLine1)

    // Handover must also release a producer paused by the old socket.
    server.manager.pausePipe('sess_handover')
    // Controller A prepares handover & disconnects WITHOUT killing child!
    await clientA.prepareHandover()
    await clientA.dispose()

    // Child emits while daemon is gone!
    // Wait briefly, verify PID still alive
    expect(() => process.kill(childPid, 0)).not.toThrow()

    // Controller B connects with claimController: true
    const clientBRes = await connectProcessHost({ socketPath: sock, token, claimController: true })
    expect(clientBRes.ok).toBe(true)
    if (!clientBRes.ok) return
    const clientB = clientBRes.value
    cleanupFns.push(() => clientB.dispose())

    const listRes = await clientB.list()
    expect(listRes.ok).toBe(true)
    if (!listRes.ok) return
    expect(listRes.value).toHaveLength(1)
    expect(listRes.value[0]!.pid).toBe(childPid)
    expect(listRes.value[0]!.meta.turnId).toBe('turn-2')
    expect(listRes.value[0]!.meta.ackSeq).toBe(seqAfterLine1)

    const reattachedRes = await clientB.attach('sess_handover', seqAfterLine1)
    expect(reattachedRes.ok).toBe(true)
    if (!reattachedRes.ok) return
    const procB = reattachedRes.value

    const chunksB: HostedProcessChunk[] = []
    let exitB: HostedProcessExit | null = null
    procB.onData((c) => chunksB.push(c))
    procB.onExit((e) => {
      exitB = e
    })

    await procB.write('bye\n')
    await vi.waitFor(() => {
      expect(exitB).not.toBeNull()
    })
    const outputB = chunksB.map((c) => Buffer.from(c.data).toString('utf8')).join('')
    expect(outputB).toContain('echo:bye')
    expect(outputB).not.toContain('line-1')
    expect(exitB!.exitCode).toBe(0)
  })

  it('rejects a missing pipe prefix but accepts a complete tail', async () => {
    const manager = createProcessManager({ maxBufferBytes: 6 })
    cleanupFns.push(() => manager.dispose())
    const id = 'sess_overflow'
    const spawned = await manager.spawn({
      sessionId: id, kind: 'pipe', command: process.execPath, cwd: tmpdir(),
      args: ['-e', "console.log('first'); console.log('last')"], meta: { kind: 'pipe' }
    })
    expect(spawned.ok).toBe(true)
    await vi.waitFor(() => expect(manager.getInfo(id)?.running).toBe(false))
    expect(manager.attach(id, 0)).toMatchObject({
      ok: false, error: { code: 'OUTCOME_UNKNOWN', details: { evictedThrough: 1 } }
    })
    expect(manager.attach(id, 1)).toMatchObject({ ok: true, value: { replay: [{ seq: 2 }] } })
  })

  it('bounds ring buffer to maxBufferBytes and evicts oldest chunks while advancing headSeq', () => {
    const ring = new ProcessOutputRingBuffer(40)
    ring.push('stdout', Buffer.from('0123456789abcdefghij')) // 20 bytes, seq 1
    ring.push('stdout', Buffer.from('klmnopqrstuvwxyz0123')) // 20 bytes, seq 2 (total 40)
    expect(ring.headSeq).toBe(0)
    expect(ring.sizeBytes).toBe(40)

    ring.push('stdout', Buffer.from('AAAAABBBBBCCCCCDDDDD')) // 20 bytes, seq 3 -> evicts seq 1
    expect(ring.sizeBytes).toBe(40)
    expect(ring.headSeq).toBe(1)
    expect(ring.tailSeq).toBe(3)

    const replayed = ring.since(0)
    expect(replayed.map((c) => c.seq)).toEqual([2, 3])
    expect(replayed.map((c) => Buffer.from(c.data).toString('utf8')).join('')).toBe(
      'klmnopqrstuvwxyz0123AAAAABBBBBCCCCCDDDDD'
    )
  })

  it('survives ENOENT spawn failure cleanly without affecting other hosted processes, and rejects unauthorized mutating RPCs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hb-ph-enoent-'))
    cleanupFns.push(() => rm(dir, { recursive: true, force: true }))

    const sock = join(dir, 'process-host.sock')
    const token = 'test-secret-token-enoent'
    const serverRes = await startProcessHostServer({ socketPath: sock, token })
    expect(serverRes.ok).toBe(true)
    if (!serverRes.ok) return
    cleanupFns.push(() => serverRes.value.close(true))

    const controllerRes = await connectProcessHost({ socketPath: sock, token, claimController: true })
    expect(controllerRes.ok).toBe(true)
    if (!controllerRes.ok) return
    const controller = controllerRes.value
    cleanupFns.push(() => controller.dispose())

    // Spawn one healthy process first
    const healthyRes = await controller.spawn({
      sessionId: 'sess_healthy',
      kind: 'pipe',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: dir
    })
    expect(healthyRes.ok).toBe(true)
    if (!healthyRes.ok) return
    const healthyPid = healthyRes.value.info.pid

    // Spawn nonexistent binary: must fail cleanly with UNAVAILABLE, NOT crash sidecar!
    const badRes = await controller.spawn({
      sessionId: 'sess_enoent',
      kind: 'pipe',
      command: 'nonexistent-harbor-cmd-xyz-12345',
      args: [],
      cwd: dir
    })
    expect(badRes.ok).toBe(false)
    if (!badRes.ok) {
      expect(badRes.error.code).toBe('UNAVAILABLE')
    }

    // Sidecar and healthy child must still be alive
    expect(() => process.kill(healthyPid, 0)).not.toThrow()
    const listRes = await controller.list()
    expect(listRes.ok).toBe(true)
    if (listRes.ok) {
      expect(listRes.value.some((p) => p.sessionId === 'sess_healthy' && p.running)).toBe(true)
    }

    // Non-controller read-only client cannot mutate hosted processes
    const roRes = await connectProcessHost({ socketPath: sock, token, claimController: false })
    expect(roRes.ok).toBe(true)
    if (!roRes.ok) return
    const ro = roRes.value
    cleanupFns.push(() => ro.dispose())
    expect((await ro.list()).ok).toBe(true)
    const killRes = await ro.kill('sess_healthy')
    expect(killRes.ok).toBe(false)
    if (!killRes.ok) expect(killRes.error.code).toBe('UNAUTHORIZED')

    // Inline sanity check
    const inlineHost = createInlineProcessHost()
    cleanupFns.push(() => inlineHost.dispose())
    const inlineBad = await inlineHost.spawn({
      sessionId: 'inline_enoent',
      kind: 'pipe',
      command: 'nonexistent-harbor-cmd-xyz-12345',
      args: [],
      cwd: dir
    })
    expect(inlineBad.ok).toBe(false)
  })
})

it('streams a 20 MiB image batch as one intact JSON line across external host frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-large-'))
  cleanupFns.push(() => rm(dir, { recursive: true, force: true }))
  const options = { socketPath: join(dir, 'host.sock'), token: 'test-large-attachment-token' }
  const server = await startProcessHostServer({ ...options, pidPath: join(dir, 'host.pid') })
  if (!server.ok) throw Error(server.error.message)
  cleanupFns.push(() => server.value.close(true))
  const client = await connectProcessHost(options)
  if (!client.ok) throw Error(client.error.message)
  cleanupFns.push(() => client.value.dispose())
  const proc = await client.value.spawn({
    sessionId: 'large', kind: 'pipe', cwd: dir, command: process.execPath,
    args: ['-e', `
      const lines = require('node:readline').createInterface({ input: process.stdin })
      lines.on('line', line => {
        const items = JSON.parse(line)
        console.log(items.map(x => Buffer.from(x, 'base64').length).join(','))
      })
    `]
  })
  if (!proc.ok) throw Error(proc.error.message)
  let output = ''
  proc.value.onData(chunk => { output += Buffer.from(chunk.data).toString() })
  const image = Buffer.alloc(4 * 1024 * 1024, 17).toString('base64')
  const line = JSON.stringify(Array(5).fill(image)) + '\n'
  expect((await proc.value.write(line)).ok).toBe(true)
  await vi.waitFor(() => expect(output.trim()).toBe(Array(5).fill(4194304).join(',')), { timeout: 10000 })
}, 15000)

it.each(['inline', 'external'])('delivers separate exits for successive turns in one %s session', async mode => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-ph-test-'))
  cleanupFns.push(() => rm(dir, { recursive: true, force: true }))
  const connect = async () => {
    if (mode === 'inline') return createInlineProcessHost()
    const opts = { socketPath: join(dir, 'ph.sock'), pidPath: join(dir, 'ph.pid'), token: 'test-secret-token-123456' }
    const server = await startProcessHostServer(opts)
    if (!server.ok) throw Error(server.error.message)
    cleanupFns.push(() => server.value.close(true))
    const client = await connectProcessHost({ ...opts, claimController: true })
    if (!client.ok) throw Error(client.error.message)
    return client.value
  }
  const host = await connect()
  cleanupFns.push(() => host.dispose())
  let previous: import('@harbor/contracts').IHostedProcess | undefined
  const output = ['', '']
  const exits: number[] = []
  for (const turn of [0, 1]) {
    const proc = await host.spawn({
      sessionId: 'sess_multi', kind: 'pipe', command: process.execPath,
      args: ['-e', 'console.log(' + turn + ')'], cwd: dir
    })
    if (!proc.ok) throw Error(proc.error.message)
    if (previous) {
      expect(proc.value).not.toBe(previous)
      await previous.detach()
      expect((await previous.kill()).ok).toBe(false)
    }
    previous = proc.value
    proc.value.onData(chunk => { output[turn] += Buffer.from(chunk.data).toString() })
    proc.value.onExit(() => exits.push(turn))
    await vi.waitFor(() => expect(exits).toContain(turn), { timeout: 2000 })
  }
  expect(exits).toEqual([0, 1])
  expect(output).toEqual(['0\n', '1\n'])
})

it('settles await proc.write microtask continuations before delivering coalesced PTY_DATA and exit frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-ph-order-'))
  cleanupFns.push(() => rm(dir, { recursive: true, force: true }))
  const opts = { socketPath: join(dir, 'ph.sock'), pidPath: join(dir, 'ph.pid'), token: 'test-order-token-123456' }
  const server = await startProcessHostServer(opts)
  if (!server.ok) throw Error(server.error.message)
  cleanupFns.push(() => server.value.close(true))
  const client = await connectProcessHost({ ...opts, claimController: true })
  if (!client.ok) throw Error(client.error.message)
  cleanupFns.push(() => client.value.dispose())

  const proc = await client.value.spawn({
    sessionId: 'sess_causal_order',
    kind: 'pipe',
    cwd: dir,
    command: process.execPath,
    args: [
      '-e',
      `
      process.stdin.on('data', () => {
        process.stdout.write('AFTER_WRITE\\n');
        process.exit(0);
      });
      `
    ]
  })
  if (!proc.ok) throw Error(proc.error.message)

  const timeline: string[] = []
  proc.value.onData((chunk) => {
    if (Buffer.from(chunk.data).toString('utf8').includes('AFTER_WRITE')) {
      timeline.push('onData')
    }
  })
  proc.value.onExit(() => {
    timeline.push('onExit')
  })

  // Simulate multi-hop async wrapper around proc.write (like adapter resolveApproval -> eventBridge)
  const wrappedWrite = async () => {
    const res = await proc.value.write('approve\n')
    expect(res.ok).toBe(true)
    await Promise.resolve()
    timeline.push('writeSettled')
  }
  await wrappedWrite()

  await vi.waitFor(() => {
    expect(timeline).toEqual(['writeSettled', 'onData', 'onExit'])
  })
})
