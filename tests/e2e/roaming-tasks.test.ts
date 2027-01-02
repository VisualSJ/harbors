import { DatabaseSync } from 'node:sqlite'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { withTestHosts, type BootHost } from '../harnesses/daemon-harness.js'
import {
  RPC_METHOD,
  taskReservedSessionId,
  type BotRecord,
  type NodeStatus,
  type PluginStatus,
  type TaskRecord,
  type TaskUnmergeResult
} from '../../contracts/index.js'
import { delegationFixturePlugin, publishDelegationRelease } from './delegation-fixture.js'
import { writeTrustedSingleFilePlugin } from './task-fixture.js'

async function bootNode(boot: BootHost, harborHome: string, name: string) {
  const dir = join(harborHome, 'config', 'agents')
  await mkdir(dir, { recursive: true })
  await writeTrustedSingleFilePlugin(dir, 'fixture.mjs', delegationFixturePlugin)
  const { call, close } = await boot(harborHome)
  await call('node.manage', { action: 'rename', name })
  const status = await call<NodeStatus>('node.manage', { action: 'enable' })
  return {
    nodeId: status.nodeId,
    close,
    call,
    status: () => call<NodeStatus>('node.status'),
    manage: (action: string, rest = {}) => call<NodeStatus>('node.manage', { action, ...rest }),
    invite: async () => {
      const res = await call<string | { readonly url: string }>('node.manage', { action: 'invite', host: '127.0.0.1' })
      return typeof res === 'string' ? res : res.url
    }
  }
}

async function pairAndAuthorize(
  left: Awaited<ReturnType<typeof bootNode>>,
  right: Awaited<ReturnType<typeof bootNode>>
) {
  const link = await left.invite()
  const pairPromise = right.manage('pair', { link, confirmNewHub: true })
  await vi.waitFor(async () => {
    const hs = await left.call<{ pending: { requestId: string; kind: string }[] }>(RPC_METHOD.HUB_STATUS, {})
    const req = hs.pending.find((p) => p.kind === 'node')
    expect(req).toBeTruthy()
    await left.call(RPC_METHOD.HUB_MANAGE, { action: 'decidePairing', requestId: req!.requestId, allow: true })
  })
  await pairPromise
  await vi.waitFor(
    async () => {
      const sl = (await left.status()).peers.find((p) => p.nodeId === right.nodeId)
      const sr = (await right.status()).peers.find((p) => p.nodeId === left.nodeId)
      expect(sl?.workbench && sr?.workbench).toBe(true)
    },
    { timeout: 8000 }
  )
}

async function toggleTasks(host: Awaited<ReturnType<typeof bootNode>>, enabled: boolean) {
  const rows = await host.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, { action: 'status', businessVersion: 1 })
  const task = rows.find(row => row.id === 'task')!
  await host.call(RPC_METHOD.DAEMON_PLUGINS, {
    action: 'setEnabled', businessVersion: 1, id: 'task', revision: task.revision,
    generation: task.business!.generation, enabled
  })
}

it('shares fresh ledgers by default, withdraws live permissions and remembers opt-out', async () => {
  await withTestHosts('hb-fresh-', async (root, boot) => {
    const a = await bootNode(boot, join(root, 'a'), 'A')
    const home = join(root, 'b')
    let b = await bootNode(boot, home, 'B')
    const task = await a.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create', fields: { title: 'Before pairing' }
    })
    await pairAndAuthorize(a, b)
    expect((await a.status()).taskSyncMode).toBe('trusted')
    await vi.waitFor(async () => {
      expect(await b.call(RPC_METHOD.TASK_LIST)).toMatchObject([{ id: task.id }])
    }, { timeout: 8000 })
    await toggleTasks(b, false)
    await vi.waitFor(async () => expect((await a.status()).peers[0]?.peerSyncTasks).toBe(false))
    expect((await b.status()).taskSyncMode).toBe('disabled')
    await a.call(RPC_METHOD.TASK_CHANGE, { action: 'edit', id: task.id, fields: { title: 'While off' } })
    await toggleTasks(b, true)
    await vi.waitFor(async () => {
      expect(await b.call(RPC_METHOD.TASK_LIST)).toMatchObject([{ id: task.id, title: 'While off' }])
    }, { timeout: 8000 })
    await b.manage('syncTasks', { nodeId: a.nodeId, enabled: false })
    await b.close()
    b = await bootNode(boot, home, 'B')
    expect(await b.status()).toMatchObject({ taskSyncMode: 'trusted', peers: [{ syncTasks: false }] })
  })
}, 30_000)

it('reopens upgraded holds from a cold copy without dispatch and preserves the pre-upgrade ledger', async () => {
  await withTestHosts('hb-upgrade-', async (root, boot) => {
    const home = join(root, 'original')
    const dbPath = (dir: string) => join(dir, 'data', 'state.db')
    await mkdir(join(home, 'data'), { recursive: true })
    const db = new DatabaseSync(dbPath(home))
    try {
      db.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
      for (const title of ['Pause', 'Review']) {
        db.prepare('INSERT INTO tasks(data) VALUES(?)').run(JSON.stringify({
          title, created: Date.now(), tags: [], history: [], version: 1, status: 'todo', sessionIds: ['reference']
        }))
      }
    } finally {
      db.close()
    }
    const before = join(root, 'before.db')
    await copyFile(dbPath(home), before)
    const original = await boot(home)
    const rows = await original.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.launchSessionId).toBeUndefined()
      expect(row.sessionIds).toContain('reference')
      await original.call(RPC_METHOD.TASK_CHANGE, { action: 'start', id: row.id })
      await original.call(RPC_METHOD.TASK_CHANGE, {
        action: row.title === 'Pause' ? 'pauseTask' : 'submitReview', id: row.id, note: 'evidence'
      })
    }
    await original.close()
    const recovery = join(root, 'recovery')
    await mkdir(join(recovery, 'data'), { recursive: true })
    await copyFile(dbPath(home), dbPath(recovery))
    const restored = await boot(recovery)
    const current = await restored.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
    for (const row of rows) {
      expect(current.find(t => t.id === row.id)).toMatchObject({
        status: row.title === 'Pause' ? 'paused' : 'pending_review', sessionIds: ['reference']
      })
    }
    expect(await restored.call(RPC_METHOD.SESSION_LIST)).toEqual([])
    const snapshot = new DatabaseSync(before, { readOnly: true })
    try {
      expect(snapshot.prepare('SELECT data FROM tasks ORDER BY id').all().map(r => JSON.parse(String(r.data)).status))
        .toEqual(['todo', 'todo'])
    } finally {
      snapshot.close()
    }
  })
})

it('relays roaming task ledger across A <-> B <-> C, purges mixed data without tombstones, and deduplicates pure-compute Bot dispatch', async () => {
  await withTestHosts('hb-roam-', async (root, boot) => {
    let a = await bootNode(boot, join(root, 'a'), 'DesktopA')
    const data = join(root, 'b', 'data')
    await mkdir(data, { recursive: true })
    const db = new DatabaseSync(join(data, 'state.db'))
    db.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
    db.prepare('INSERT INTO tasks(data) VALUES(?)').run(JSON.stringify({
      title: 'Legacy private', created: Date.now(), tags: [], history: [], version: 1, status: 'todo'
    }))
    db.close()
    let b = await bootNode(boot, join(root, 'b'), 'LaptopB')
    const c = await bootNode(boot, join(root, 'c'), 'HomeC')
    await pairAndAuthorize(a, b)
    await pairAndAuthorize(b, c)

    expect((await b.status()).taskSyncMode).toBe('confirm')
    expect((await b.status()).peers.every(peer => peer.syncTasks === false)).toBe(true)
    expect((await a.status()).peers[0]).toMatchObject({ syncTasks: true, peerSyncTasks: false })
    await b.manage('syncTasks', { nodeId: c.nodeId, enabled: false })
    const taskA = await a.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create',
      fields: { title: 'From A Private' }
    })
    await expect(
      b.call('node.call', {
        nodeId: a.nodeId,
        input: { op: 'taskSync', versionVector: {} }
      })
    ).rejects.toThrow()

    for (const requester of [a, c]) {
      const nodeId = b.nodeId
      await expect(requester.call('node.call', { nodeId, input: { op: 'list' } })).resolves.toMatchObject({ tasks: [] })
      await expect(requester.call('node.call', { nodeId, input: { op: 'workbench', method: 'task.list' } }))
        .rejects.toThrow()
    }
    // Wait past the sync debounce. A is unconfirmed, C explicitly refused.
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(await a.call(RPC_METHOD.TASK_LIST)).toMatchObject([{ id: taskA.id }])
    expect(await b.call(RPC_METHOD.TASK_LIST)).toMatchObject([{ title: 'Legacy private' }])
    expect(await c.call(RPC_METHOD.TASK_LIST)).toEqual([])
    await b.manage('syncTasks', { nodeId: a.nodeId, enabled: true })
    await vi.waitFor(
      async () => {
        expect(await a.call(RPC_METHOD.TASK_LIST)).toContainEqual(expect.objectContaining({ title: 'Legacy private' }))
        expect(await c.call(RPC_METHOD.TASK_LIST)).toEqual([])
        const listB = await b.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
        expect(listB.some((t) => t.id === taskA.id)).toBe(true)
      },
      { timeout: 8000 }
    )

    // Ledger exchange stays internal even after both sides opt in.
    await expect(b.call('node.call', {
      nodeId: a.nodeId, input: { op: 'taskSync', versionVector: {} }
    })).rejects.toThrow()

    // A pre-existing grant survives migration and restart without promoting C.
    await b.close()
    b = await bootNode(boot, join(root, 'b'), 'LaptopB')
    expect((await b.status()).taskSyncMode).toBe('confirm')
    expect((await b.status()).peers.find(p => p.nodeId === a.nodeId)?.syncTasks).toBe(true)
    expect((await b.status()).peers.find(p => p.nodeId === c.nodeId)?.syncTasks).toBe(false)
    await vi.waitFor(async () => {
      expect((await b.status()).peers.every(p => p.online)).toBe(true)
    }, { timeout: 8000 })
    expect(await c.call(RPC_METHOD.TASK_LIST)).toEqual([])

    // Disconnect A, then enable bidirectional syncTasks between B <-> C -> A's task relays through B to C!
    await a.close()
    await vi.waitFor(
      async () => {
        expect((await b.status()).peers.find((p) => p.nodeId === a.nodeId)?.online).toBe(false)
      },
      { timeout: 8000 }
    )
    await b.manage('syncTasks', { nodeId: c.nodeId, enabled: true })

    await vi.waitFor(
      async () => {
        const listC = await c.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
        expect(listC.some((t) => t.id === taskA.id)).toBe(true)
      },
      { timeout: 8000 }
    )

    // Disconnect B <-> C relay before testing local unmerge of A on B so C cannot echo A's task back mid-test
    await b.manage('syncTasks', { nodeId: c.nodeId, enabled: false })

    // On B, create B's own task and rollback/purge A's imported tasks
    const taskB = await b.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create',
      fields: { title: 'Only On B' }
    })
    const unmerged = await b.call<TaskUnmergeResult>(RPC_METHOD.TASK_UNMERGE, {
      fromNodeId: a.nodeId,
      keepDirty: true
    })
    expect(unmerged.purgedTasks).toBeGreaterThanOrEqual(1)
    expect((await b.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)).some((t) => t.id === taskA.id)).toBe(false)
    expect((await b.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)).some((t) => t.id === taskB.id)).toBe(true)
    expect((await b.status()).peers.find((p) => p.nodeId === a.nodeId)?.syncTasks).toBe(false)

    // Reconnect A (syncTasks remains OFF on B) -> A's original task is 100% preserved!
    a = await bootNode(boot, join(root, 'a'), 'DesktopA')
    await vi.waitFor(
      async () => {
        expect((await b.status()).peers.find((p) => p.nodeId === a.nodeId)?.online).toBe(true)
      },
      { timeout: 8000 }
    )
    expect((await a.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)).some((t) => t.id === taskA.id)).toBe(true)

    // A peer rejection must survive the encrypted response and stop scheduler retries.
    const refused = await b.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create', fields: { title: 'Missing Bot', assigneeBotId: `@${a.nodeId}/bot_missing` }
    })
    await b.call(RPC_METHOD.TASK_CHANGE, { action: 'start', id: refused.id })
    await vi.waitFor(async () => {
      const tasks = await b.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
      expect(tasks.find(t => t.id === refused.id)).toMatchObject({
        status: 'todo', launchError: expect.stringContaining('未找到指定 Bot')
      })
    }, { timeout: 8000 })

    // Idempotent reservedSessionId on pure-compute-node Bot delegate start
    const bot = await a.call<BotRecord>('bot.create', { name: 'Runner', agentKind: 'delegation-fixture' })
    const reserved = taskReservedSessionId(taskA.id)
    const firstStart = await b.call<{ sessionId: string }>('node.call', {
      nodeId: a.nodeId,
      input: {
        op: 'delegate',
        action: 'start',
        reservedSessionId: reserved,
        botId: bot.botId,
        title: 'Task Run',
        prompt: 'hello',
        origin: { hostId: b.nodeId, botId: 'harbor-task', sessionId: taskA.id }
      }
    })
    const secondStart = await b.call<{ sessionId: string }>('node.call', {
      nodeId: a.nodeId,
      input: {
        op: 'delegate',
        action: 'start',
        reservedSessionId: reserved,
        botId: bot.botId,
        title: 'Task Run',
        prompt: 'hello',
        origin: { hostId: b.nodeId, botId: 'harbor-task', sessionId: taskA.id }
      }
    })
    expect(firstStart.sessionId).toBe(reserved)
    expect(secondStart.sessionId).toBe(reserved)
    await toggleTasks(a, false)
    expect(await a.call(RPC_METHOD.SESSION_GET, { sessionId: reserved })).toMatchObject({ sessionId: reserved })
    const lines = await readFile(join(root, 'a', 'adapter-log.jsonl'), 'utf8')
    expect(lines.trim().split('\n').map(line => JSON.parse(line)).filter(turn => turn.sessionId === reserved))
      .toMatchObject([{ sessionId: reserved, userPrompt: 'hello' }])
  })
}, 45_000)

it('keeps offline cancellation ahead of a late result when two ledger hosts reconnect', async () => {
  await withTestHosts('hb-stop-', async (root, boot) => {
    const a = await bootNode(boot, join(root, 'a'), 'A')
    const b = await bootNode(boot, join(root, 'b'), 'B')
    await pairAndAuthorize(a, b)
    const bot = await b.call<BotRecord>('bot.create', { name: 'Runner', agentKind: 'delegation-fixture' })
    const { id } = await b.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create', fields: { title: 'partition [HOLD_UNTIL_RELEASE]', assigneeBotId: bot.botId }
    })
    await b.call(RPC_METHOD.TASK_CHANGE, { action: 'start', id })
    const row = async (node: typeof a) => (await node.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)).find(t => t.id === id)
    const wait = { timeout: 10000 }
    await vi.waitFor(async () => expect((await row(a))?.launchSessionId).toBeTruthy(), wait)
    await a.manage('pause', { nodeId: b.nodeId, paused: true })
    await vi.waitFor(async () => expect((await row(a))?.executionOffline).toBe(true), wait)
    const stopped = await a.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, { action: 'cancel', id })
    expect(stopped).toMatchObject({ status: 'cancelled', stopPending: true })
    await expect(a.call(RPC_METHOD.TASK_CHANGE, { action: 'reopen', id })).rejects.toThrow('核实')
    expect((await row(b))?.status).toBe('in_progress')
    await b.call(RPC_METHOD.TASK_CHANGE, { action: 'submitReview', id, note: 'late delivery' })
    await a.manage('pause', { nodeId: b.nodeId, paused: false })
    await vi.waitFor(async () => {
      for (const node of [a, b]) {
        const t = await row(node)
        expect(t?.status).toBe('cancelled')
        expect(t?.stopPending).toBeFalsy()
        expect(t?.stopAck).toBe(stopped.stopRequest!.id)
      }
    }, wait)
    const lines = await readFile(join(root, 'b', 'adapter-log.jsonl'), 'utf8')
    expect(lines.trim().split('\n')).toHaveLength(1)
  })
}, 35_000)

it('retries only the stopped delegation before reading a late reply on reconnect', async () => {
  await withTestHosts('hb-delegate-stop-', async (root, boot) => {
    const a = await bootNode(boot, join(root, 'a'), 'Origin')
    const b = await bootNode(boot, join(root, 'b'), 'Executor')
    await pairAndAuthorize(a, b)
    const bot = await a.call<BotRecord>(RPC_METHOD.BOT_CREATE, { name: 'Origin', agentKind: 'delegation-fixture' })
    const target = await b.call<BotRecord>(RPC_METHOD.BOT_CREATE, { name: 'Runner', agentKind: 'delegation-fixture' })
    const { sessionId: parentSessionId } = await a.call<{ sessionId: string }>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: bot.botId, title: 'Parent'
    })
    const launch = (requestId: string) => a.call<{ sessionId: string; dispatchId: string }>(RPC_METHOD.WORKER_START, {
      requestId, parentSessionId, fromBotSession: parentSessionId, targetBotId: target.botId,
      targetHost: b.nodeId, initialPrompt: requestId + ' [HOLD_UNTIL_RELEASE]'
    })
    const first = await launch('stop-this')
    const second = await launch('keep-this')
    const read = async (dispatchId: string) => (await a.call<{ dispatch: { status: string; errorMessage?: string } }>(
      RPC_METHOD.WORKER_READ, { dispatchId })).dispatch
    await a.manage('pause', { nodeId: b.nodeId, paused: true })
    await vi.waitFor(async () => expect((await read(first.dispatchId)).status).toBe('uncertain'), { timeout: 5000 })
    await expect(a.call(RPC_METHOD.WORKER_STOP, { sessionId: first.sessionId, parentSessionId })).rejects.toThrow('待确认')
    expect((await read(first.dispatchId)).errorMessage).toContain('停止待确认')
    await publishDelegationRelease(join(root, 'b', 'release.flag'), 'offline result')
    await vi.waitFor(async () => {
      for (const d of [first, second]) {
        expect(await b.call(RPC_METHOD.SESSION_GET, { sessionId: d.sessionId.slice(66) })).toMatchObject({ status: 'idle' })
      }
    })
    await a.manage('pause', { nodeId: b.nodeId, paused: false })
    await vi.waitFor(async () => {
      expect((await read(first.dispatchId)).status).toBe('interrupted')
      expect((await read(second.dispatchId)).status).toBe('completed')
    }, { timeout: 10000 })
    const lines = await readFile(join(root, 'b', 'adapter-log.jsonl'), 'utf8')
    expect(lines.trim().split('\n').filter(line => JSON.parse(line).userPrompt)).toHaveLength(2)
  })
}, 35_000)
