import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startHarborDaemon } from '../../server/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { FRAME_KIND, decodeJsonPayload } from '../../contracts/index.js'
import type { NodeSnapshot, NodeStatus, NodeProgress, BotRecord } from '../../contracts/index.js'
import { plugin } from './task-fixture.js'

async function boot(harborHome: string) {
  const dir = join(harborHome, 'config', 'agents')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'fixture.mjs'), plugin)
  const daemon = await startHarborDaemon({
    harborHome,
    wsHost: '127.0.0.1',
    wsPort: 0,
    nodeLoopbackOnly: true
  })
  const client = await connectRpcClient({ harborHome, autoStart: false })
  if (!client.ok) throw Error(client.error.message)
  const rpc = client.value
  async function call<T>(method: string, params?: unknown) {
    const res = await rpc.call<T>(method, params)
    if (!res.ok) throw Error(res.error.message)
    return res.value
  }
  return {
    daemon,
    call,
    rpc,
    status: () => call<NodeStatus>('node.status'),
    manage: (action: string, rest = {}) => call<NodeStatus>('node.manage', { action, ...rest }),
    invite: () => call<string>('node.manage', { action: 'invite', host: '127.0.0.1' }),
    list: (nodeId: string) => call<NodeSnapshot>('node.call', { nodeId, input: { op: 'list' } }),
    send: (nodeId: string, input: unknown) => call('node.call', { nodeId, input }),
    async close() {
      await rpc.close()
      await daemon.shutdown()
    }
  }
}
const create = (title: string) => ({ op: 'task', command: { action: 'create', fields: { title } } })

it('pairs isolated daemons, scopes IDs, grants and events, reconnects and revokes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hb-n-'))
  let a = await boot(join(root, 'a'))
  const b = await boot(join(root, 'b'))
  try {
    expect((await a.status()).enabled).toBe(false)
    const A = (await a.manage('enable')).nodeId
    const B = (await b.manage('enable')).nodeId
    const expired = await a.invite()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301000)
    try {
      await expect(b.manage('pair', { link: expired })).rejects.toThrow()
    } finally {
      clock.mockRestore()
    }
    const link = await a.invite()
    expect(link).not.toContain(a.daemon.token)
    await expect(b.manage('pair', { link: link.replace(A, '0'.repeat(64)) })).rejects.toThrow()
    await b.manage('pair', { link })
    await expect(b.manage('pair', { link })).rejects.toThrow()
    await a.send(A, create('A'))
    await b.send(B, create('B'))
    expect((await a.list(B)).tasks).toMatchObject([{ id: 1, title: 'B' }])
    expect((await b.list(A)).tasks).toMatchObject([{ id: 1, title: 'A' }])
    await expect(b.send(A, create('denied'))).rejects.toThrow()
    await expect(b.send(A, { op: 'list', nodeId: B })).rejects.toThrow()
    await expect(b.send(A, { op: 'daemon.shutdown' })).rejects.toThrow()
    await a.manage('grant', { nodeId: B, grant: 'write' })
    await b.send(A, create('from B'))
    await expect(a.send(B, create('denied'))).rejects.toThrow()
    const events: unknown[] = []
    const off = b.rpc.onFrame((frame) => {
      if (frame.kind !== FRAME_KIND.CTRL_EVENT) return
      const value = decodeJsonPayload<{ kind: string }>(frame.payload)
      if (value.ok && value.value.kind === 'node') events.push(value.value)
    })
    const bot = await a.call<BotRecord>('bot.create', { name: 'Owner', agentKind: 'task-fixture' })
    const snapshot = await b.list(A)
    expect(snapshot.bots[0]).not.toHaveProperty('homePath')
    expect(snapshot.sessions[0]).not.toHaveProperty('cwd')
    const sessionId = bot.mainSessionId
    await b.send(A, { op: 'send', sessionId, text: 'hello' })
    const progress = await b.call<NodeProgress>('node.call', {
      nodeId: A,
      input: { op: 'progress', sessionId }
    })
    expect(progress).toMatchObject({ prompt: 'hello', reply: 'missing goal' })
    await vi.waitFor(
      () => expect(events).toContainEqual(expect.objectContaining({ payload: { type: 'node.changed' } })),
      { timeout: 3000 }
    )
    off()
    const repoPath = join(root, 'work')
    await mkdir(repoPath)
    const { workspaceId } = await a.call<{ workspaceId: string }>('workspace.register', {
      repoPath,
      name: 'test'
    })
    const worker = await a.call<{ sessionId: string }>('agent.create', {
      workspaceId,
      agentKind: 'task-fixture',
      createdBySessionId: sessionId,
      initialPrompt: 'worker job'
    })
    expect((await b.list(A)).sessions).toContainEqual(
      expect.objectContaining({
        sessionId: worker.sessionId,
        worker: true,
        writable: false
      })
    )
    expect(await b.send(A, { op: 'progress', sessionId: worker.sessionId })).toMatchObject({
      prompt: expect.stringContaining('worker job')
    })
    await expect(b.send(A, { op: 'send', sessionId: worker.sessionId, text: 'no' })).rejects.toThrow()
    await b.send(A, { op: 'task', command: { id: 1, action: 'archive' } })
    expect((await b.list(A)).tasks.find((t) => t.id === 1)?.archived).toBe(true)
    const state = await readFile(join(a.daemon.paths.dataDir, 'nodes/state.json'), 'utf8')
    expect(state).not.toContain(link.split('/').at(-1))
    await a.close()
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.online).toBe(false))
    await b.send(B, create('offline'))
    a = await boot(join(root, 'a'))
    expect((await a.status()).nodeId).toBe(A)
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.access).toBe('write'), { timeout: 8000 })
    expect((await b.list(A)).tasks.map((t) => t.title)).toEqual(expect.arrayContaining(['A', 'from B']))
    expect((await a.list(B)).tasks).toHaveLength(2)
    await a.manage('grant', { nodeId: B, grant: 'none' })
    await expect(b.list(A)).rejects.toThrow()
    expect((await a.list(B)).tasks).toHaveLength(2)
    await a.manage('revoke', { nodeId: B })
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.online).toBe(false))
    await expect(b.manage('pair', { link })).rejects.toThrow()
    expect((await a.status()).peers).toHaveLength(0)
  } finally {
    await Promise.all([a.close(), b.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

it('discovers over loopback multicast without granting access and pins nearby invitations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hb-d-'))
  const a = await boot(join(root, 'a'))
  let b = await boot(join(root, 'b'))
  try {
    const A = (await a.manage('enable')).nodeId
    await b.manage('enable')
    await b.manage('discover', { enabled: true })
    await a.manage('discover', { enabled: true })
    await vi.waitFor(async () => expect((await b.status()).nearby.map((n) => n.nodeId)).toContain(A), {
      timeout: 6000
    })
    await expect(b.list(A)).rejects.toThrow()
    const link = await a.invite()
    await expect(b.manage('pair', { nearby: A, link: link.replace(A, '1'.repeat(64)) })).rejects.toThrow()
    await b.manage('pair', { nearby: A, link })
    expect((await b.list(A)).tasks).toEqual([])
    const path = join(b.daemon.paths.dataDir, 'nodes/state.json')
    await b.close()
    const state = JSON.parse(await readFile(path, 'utf8'))
    state.peers[0].target.port = 1
    await writeFile(path, JSON.stringify(state))
    b = await boot(join(root, 'b'))
    await vi.waitFor(
      async () =>
        expect((await b.status()).peers[0]).toMatchObject({
          online: true,
          address: '127.0.0.1:' + (await a.status()).port
        }),
      { timeout: 10000 }
    )
    expect((await b.manage('discover', { enabled: false })).nearby).toEqual([])
  } finally {
    await Promise.all([a.close(), b.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 25000)
