import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { withTestHosts, type BootHost } from './daemon-harness.js'
import {
  RPC_METHOD,
  taskReservedSessionId,
  type BotRecord,
  type NodeStatus,
  type TaskRecord,
  type TaskUnmergeResult
} from '../../contracts/index.js'
import { delegationFixturePlugin } from './delegation-fixture.js'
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
  await left.manage('authorize', {
    nodeId: right.nodeId,
    grant: 'write',
    taskRead: true,
    taskWrite: true,
    taskExecute: true,
    delegatedCapCeiling: {
      workspaceRead: true,
      agentChat: true,
      taskRead: true,
      taskWrite: true,
      taskExecute: true,
      approvalStandard: true,
      approvalHighRisk: false,
      terminalRead: false,
      terminalControl: false,
      adminSettings: false,
      multiHost: false
    }
  })
  await right.manage('authorize', {
    nodeId: left.nodeId,
    grant: 'write',
    taskRead: true,
    taskWrite: true,
    taskExecute: true,
    delegatedCapCeiling: {
      workspaceRead: true,
      agentChat: true,
      taskRead: true,
      taskWrite: true,
      taskExecute: true,
      approvalStandard: true,
      approvalHighRisk: false,
      terminalRead: false,
      terminalControl: false,
      adminSettings: false,
      multiHost: false
    }
  })
  await left.manage('confirmFullTrust', { nodeId: right.nodeId })
  await right.manage('confirmFullTrust', { nodeId: left.nodeId })
  await vi.waitFor(
    async () => {
      const sl = (await left.status()).peers.find((p) => p.nodeId === right.nodeId)
      const sr = (await right.status()).peers.find((p) => p.nodeId === left.nodeId)
      expect(sl?.workbench && sr?.workbench).toBe(true)
    },
    { timeout: 8000 }
  )
}

it('relays roaming task ledger across A <-> B <-> C, purges mixed data without tombstones, and deduplicates pure-compute Bot dispatch', async () => {
  await withTestHosts('hb-roam-', async (root, boot) => {
    let a = await bootNode(boot, join(root, 'a'), 'DesktopA')
    const b = await bootNode(boot, join(root, 'b'), 'LaptopB')
    const c = await bootNode(boot, join(root, 'c'), 'HomeC')
    await pairAndAuthorize(a, b)
    await pairAndAuthorize(b, c)

    // Default: syncTasks is OFF (pure compute nodes do NOT share task ledgers)
    expect((await a.status()).peers[0]?.syncTasks).toBe(false)
    expect((await b.status()).peers.find((p) => p.nodeId === c.nodeId)?.syncTasks).toBe(false)

    // Create task on A before enabling syncTasks -> must NOT appear on B yet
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

    // Enable bidirectional syncTasks between A <-> B
    await a.manage('syncTasks', { nodeId: b.nodeId, enabled: true })
    await b.manage('syncTasks', { nodeId: a.nodeId, enabled: true })
    await vi.waitFor(
      async () => {
        const listB = await b.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
        expect(listB.some((t) => t.id === taskA.id)).toBe(true)
      },
      { timeout: 8000 }
    )

    // Ledger exchange stays internal even after both sides opt in.
    await expect(b.call('node.call', {
      nodeId: a.nodeId, input: { op: 'taskSync', versionVector: {} }
    })).rejects.toThrow()

    // Disconnect A, then enable bidirectional syncTasks between B <-> C -> A's task relays through B to C!
    await a.close()
    await vi.waitFor(
      async () => {
        expect((await b.status()).peers.find((p) => p.nodeId === a.nodeId)?.online).toBe(false)
      },
      { timeout: 8000 }
    )
    await b.manage('syncTasks', { nodeId: c.nodeId, enabled: true })
    await c.manage('syncTasks', { nodeId: b.nodeId, enabled: true })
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
    const lines = await readFile(join(root, 'a', 'adapter-log.jsonl'), 'utf8')
    expect(lines.trim().split('\n').map(line => JSON.parse(line)).filter(turn => turn.sessionId === reserved))
      .toMatchObject([{ sessionId: reserved, userPrompt: 'hello' }])
  })
}, 45_000)
