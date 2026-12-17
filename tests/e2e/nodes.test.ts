import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startHarborDaemon } from '../../server/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { FRAME_KIND, decodePtyDataPayload, decodeJsonPayload } from '../../contracts/index.js'
import type { NodeSnapshot, NodeStatus, NodeProgress, BotRecord, TaskRecord } from '../../contracts/index.js'
import { plugin } from './task-fixture.js'

async function boot(harborHome: string) {
  const dir = join(harborHome, 'config', 'agents')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'fixture.mjs'), plugin.replace("'missing goal'",
    "userPrompt.includes('worker job')?'[image](./sample.png)':'missing goal'"))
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
    await a.manage('rename', { name: 'Studio' })
    await expect(a.manage('rename', { name: '  ' })).rejects.toThrow()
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
    expect((await b.status()).peers[0]?.name).toBe('Studio')
    await a.manage('rename', { name: 'New Studio' })
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.name).toBe('New Studio'))
    await a.send(A, create('A'))
    await b.send(B, create('B'))
    const remote = (method: string, params = {}) => b.send(A, { op: 'workbench', method, params })
    await expect(b.list(A)).rejects.toThrow()
    await expect(a.list(B)).rejects.toThrow()
    await expect(b.send(A, create('denied'))).rejects.toThrow()
    await expect(remote('session.list')).rejects.toThrow()
    await expect(remote('device.rename', { name: 'Denied' })).rejects.toThrow()
    await expect(a.manage('grant', { nodeId: B, grant: 'write' })).rejects.toThrow()
    await expect(a.manage('shareWorkspaces', { nodeId: B, enabled: true })).rejects.toThrow()
    await expect(a.manage('workbench', { nodeId: B, enabled: true })).rejects.toThrow()
    await a.manage('authorize', { nodeId: B })
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.workbench).toBe(true))
    await remote('device.rename', { name: 'Mini' })
    expect((await a.status()).name).toBe('Mini')
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.name).toBe('Mini'))
    expect((await b.manage('defaultHost', { nodeId: A })).defaultHost).toBe(A)
    expect((await b.list(A)).tasks).toMatchObject([{ id: 1, title: 'A' }])
    await b.send(A, create('from B'))
    await expect(a.send(B, create('denied'))).rejects.toThrow()
    await expect(a.list(B)).rejects.toThrow()
    await expect(b.send(A, { op: 'list', nodeId: B })).rejects.toThrow()
    await expect(b.send(A, { op: 'daemon.shutdown' })).rejects.toThrow()
    await b.manage('authorize', { nodeId: A })
    await vi.waitFor(async () => expect((await a.status()).peers[0]?.workbench).toBe(true))
    expect((await a.list(B)).tasks).toMatchObject([{ id: 1, title: 'B' }])
    await expect(remote('agent.models')).resolves.toMatchObject({ result: expect.any(Array) })
    for (const method of [
      'node.manage',
      'node.call',
      'settings.save',
      'plugin.install',
      'lan.status',
      'daemon.token'
    ])
      await expect(remote(method)).rejects.toThrow()
    await expect(remote('daemon.shutdown')).rejects.toThrow()
    await expect(remote('task.list')).resolves.toMatchObject({
      result: [{ title: 'A' }, { title: 'from B' }]
    })
    const events: unknown[] = []
    const off = b.rpc.onFrame((frame) => {
      if (frame.kind !== FRAME_KIND.CTRL_EVENT) return
      const value = decodeJsonPayload<{ kind: string }>(frame.payload)
      if (value.ok && ['node', 'agent'].includes(value.value.kind)) events.push(value.value)
    })
    const { result: bot } = (await remote('bot.create', { name: 'Owner', agentKind: 'task-fixture' })) as {
      result: BotRecord
    }
    expect(bot.name).toBe('Owner')
    expect(bot).not.toHaveProperty('mainSessionId')
    const {result:{sessionId}} = await remote('bot.createSession',{botId:bot.botId}) as {result:{sessionId:string}}
    const snapshot = await b.list(A)
    expect(snapshot.bots[0]).not.toHaveProperty('homePath')
    expect(snapshot.sessions[0]).not.toHaveProperty('cwd')
    await expect(
      remote('settings.save', { scope: 'global', id: '', values: {}, version: 0 })
    ).rejects.toThrow()
    await expect(
      remote('settings.save', { scope: 'bot', id: bot.botId, values: {}, version: 1 })
    ).resolves.toMatchObject({ result: { id: bot.botId, version: 2 } })
    await expect(remote('settings.read')).resolves.toMatchObject({
      result: { rows: expect.arrayContaining([expect.objectContaining({ scope: 'bot', id: bot.botId })]) }
    })
    await expect(remote('bot.getMemory', { botId: bot.botId })).resolves.toMatchObject({
      result: { botId: bot.botId }
    })
    const part = { sessionId, id: 'upload', name: 'note.txt', mimeType: 'text/plain' }
    await remote('attachment.upload', { ...part, offset: 0, data: 'YWJj' })
    const uploaded = (await remote('attachment.upload', {
      ...part,
      offset: 3,
      data: 'ZA==',
      final: true
    })) as { result: { id: string } }
    await expect(
      remote('attachment.read', { sessionId, id: uploaded.result.id, offset: 0 })
    ).resolves.toMatchObject({ result: { data: 'YWJjZA==' } })
    await expect(
      remote('attachment.read', { sessionId: 'other', id: uploaded.result.id, offset: 0 })
    ).rejects.toThrow()
    await expect(remote('agent.subscribe', { sessionId, paged: true })).resolves.toMatchObject({
      result: { sessionId }
    })
    await b.send(A, { op: 'send', sessionId, text: 'hello' })
    const progress = await b.call<NodeProgress>('node.call', {
      nodeId: A,
      input: { op: 'progress', sessionId }
    })
    expect(progress).toMatchObject({ prompt: 'hello', reply: 'missing goal' })
    await vi.waitFor(
      () => expect(events).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ type: 'node.changed' }) })),
      { timeout: 3000 }
    )
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'agent',
          payload: expect.objectContaining({ sessionId: '@' + A + '/' + sessionId })
        })
      )
    )
    off()
    const repoPath = join(root, 'work')
    await mkdir(repoPath)
    const {
      result: { workspaceId }
    } = (await remote('workspace.register', {
      repoPath,
      name: 'test'
    })) as { result: { workspaceId: string } }
    await expect(remote('workspace.list')).resolves.toMatchObject({
      result: expect.arrayContaining([expect.objectContaining({ workspaceId })])
    })
    const opened = (await remote('terminal.create', {
      workspaceId,
      cols: 80,
      rows: 24,
      command: '/bin/sh'
    })) as { result: { session: { sessionId: string } } }
    const terminalId = opened.result.session.sessionId
    const chunks: string[] = []
    const stop = b.rpc.onFrame((frame) => {
      if (frame.kind !== FRAME_KIND.PTY_DATA) return
      const decoded = decodePtyDataPayload(frame.payload)
      if (decoded.ok && decoded.value.sessionId === '@' + A + '/' + terminalId)
        chunks.push(new TextDecoder().decode(decoded.value.data))
    })
    await expect(
      remote('terminal.attach', { sessionId: terminalId, cols: 80, rows: 24 })
    ).resolves.toHaveProperty('result')
    await remote('pty.write', {
      sessionId: terminalId,
      data: Buffer.from("printf '%s_%s\\n' NODES OK_9472\n").toString('base64')
    })
    await expect.poll(() => chunks.join(''), { timeout: 5000 }).toContain('NODES_OK_9472')
    stop()
    await remote('terminal.detach', { sessionId: terminalId })
    await remote('session.stop', { sessionId: terminalId })
    const firstTask = (await b.list(A)).tasks[0]!
    await expect(
      remote('task.change', { action: 'comment', id: 1, version: firstTask.version, note: 'on A' })
    ).resolves.toMatchObject({ result: { id: 1, title: 'A' } })
    expect((await a.list(B)).tasks[0]?.title).toBe('B')
    const scoped = {
      op: 'task',
      command: { action: 'create', fields: { title: 'scoped' } }
    }
    expect((await b.list(A)).workspaces).toEqual([{ workspaceId, name: 'test' }])
    await b.send(A, scoped)
    expect((await b.list(A)).tasks.at(-1)).not.toHaveProperty('project')
    expect((await a.list(B)).workspaces).toEqual([])
    await writeFile(join(repoPath,'sample.png'), Buffer.from('89504e470d0a1a0a','hex'))
    const { result: worker } = (await remote('agent.create', {
      workspaceId,
      agentKind: 'task-fixture',
      createdBySessionId: sessionId,
      initialPrompt: 'worker job'
    })) as { result: { sessionId: string } }
    expect((await b.list(A)).sessions).toContainEqual(
      expect.objectContaining({
        sessionId: worker.sessionId,
        workspaceId,
        worker: true,
        writable: false
      })
    )
    await expect(remote('worker.dispatches', { sessionId: worker.sessionId })).resolves.toMatchObject({
      result: expect.any(Array)
    })
    expect(await b.send(A, { op: 'progress', sessionId: worker.sessionId })).toMatchObject({
      prompt: expect.stringContaining('worker job')
    })
    const resource = {sessionId:worker.sessionId,turnId:'turn-1',path:'./sample.png',offset:0}
    await expect(remote('resource.read',resource)).resolves.toMatchObject({
      result:{mime:'image/png',size:8,data:Buffer.from('89504e470d0a1a0a','hex').toString('base64')}
    })
    await expect(remote('resource.read',{...resource,path:'./unreferenced.txt'})).resolves.toHaveProperty('error')
    await expect(b.send(A, { op: 'send', sessionId: worker.sessionId, text: 'no' })).rejects.toThrow()
    await b.send(A, { op: 'task', command: { id: 1, action: 'archive' } })
    expect((await b.list(A)).tasks.find((t) => t.id === 1)?.archived).toBe(true)
    const { result: blank } = (await remote('bot.create', { name: 'Blank', agentKind: 'task-fixture' })) as {
      result: BotRecord
    }
    const {result:{sessionId:blankId}} = await remote('bot.createSession',{botId:blank.botId}) as {result:{sessionId:string}}
    const original = await a.call<TaskRecord>('task.change', {
      action: 'track', session: blankId, fields: {title: 'Completed work', bot: blank.botId}
    })
    const submitted = await a.call<TaskRecord>('task.change', {
      action:'submit', id:original.id, session:blankId, author:blank.botId, note:JSON.stringify({summary:'Delivered'})
    })
    const completed = await a.call<TaskRecord>('task.change', {action:'accept',id:original.id,version:submitted.version})
    const proposed = await a.call<{ suggestion: { id: string } }>('task.context', {
      action: 'suggest', session: sessionId, author: bot.botId, title: 'Investigate', acceptance: 'Show evidence'
    })
    const accept = { action: 'confirm', session: sessionId, proposalId: proposed.suggestion.id }
    await expect(a.call('task.context', accept)).rejects.toThrow()
    await expect(remote('task.context', { ...accept, session: blankId })).resolves.toHaveProperty('error')
    await expect(remote('task.context', { ...accept, author: bot.botId })).resolves.toHaveProperty('error')
    await expect(remote('task.context', { action: 'proposal', session: sessionId })).resolves.toMatchObject({
      result: { suggestion: { title: 'Investigate' } }
    })
    const replies = await Promise.all([remote('task.context', accept), remote('task.context', accept)])
    expect(replies).toEqual(expect.arrayContaining([
      expect.objectContaining({ result: { createdId: expect.any(Number) } }),
      expect.objectContaining({ error: expect.any(Object) })
    ]))
    const proposedTasks = (await a.call<TaskRecord[]>('task.list'))
      .filter(t => t.title === 'Investigate')
    expect(proposedTasks).toMatchObject([{ status: 'todo', bot: bot.botId, acceptance: 'Show evidence', runs: [] }])
    const state = await readFile(join(a.daemon.paths.dataDir, 'nodes/state.json'), 'utf8')
    expect(state).not.toContain(link.split('/').at(-1))
    await a.close()
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.online).toBe(false))
    await b.send(B, create('offline'))
    a = await boot(join(root, 'a'))
    expect((await a.status()).nodeId).toBe(A)
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.workbench).toBe(true), { timeout: 8000 })
    expect((await b.list(A)).tasks.map((t) => t.title)).toEqual(expect.arrayContaining(['A', 'from B']))
    expect((await a.list(B)).tasks).toHaveLength(2)
    expect((await a.status()).name).toBe('Mini')
    await expect(remote('session.get', { sessionId: blankId })).resolves.toMatchObject({
      result: { status: 'dormant', capabilities: expect.arrayContaining(['send']) }
    })
    await expect(remote('session.get', { sessionId })).resolves.toMatchObject({
      result: { status: 'exited' }
    })
    await expect(
      remote('agent.sendTurn', { sessionId: blankId, content: 'first turn' })
    ).resolves.not.toHaveProperty('error')
    await expect(b.send(A, { op: 'progress', sessionId: blankId })).resolves.toMatchObject({
      prompt: 'first turn'
    })
    await expect(remote('task.context',{action:'read',session:blankId})).resolves.toMatchObject({
      result:{previous:{id:completed.id,firstReply:false}}
    })
    const reopen = { action:'reopen', id:completed.id, version:completed.version, session:blankId }
    await expect(remote('task.change',{...reopen,session:sessionId})).resolves.toHaveProperty('error')
    await expect(remote('task.change',reopen)).resolves.toMatchObject({
      result:{phase:'tracking', linked:[blankId]}
    })
    const resumed = await remote('agent.create', {
      workspaceId, agentKind:'task-fixture', createdBySessionId:blankId, initialPrompt:'worker job'
    }) as {result:{sessionId:string}}
    await expect(remote('worker.dispatches',{sessionId:resumed.result.sessionId})).resolves.toMatchObject({
      result:[{taskId:completed.id, parentSessionId:blankId}]
    })
    const origin = (await a.call<{sessionId:string}>('bot.createSession',{botId:blank.botId})).sessionId
    const tracked = await a.call<TaskRecord>('task.change', {
      action: 'track', session: origin, fields: { title: 'Decision test', bot: blank.botId }
    })
    const q = await a.call<TaskRecord>('task.change', {
      id: tracked.id, action: 'update', event: 'question', session: origin, author: blank.botId,
      note: 'Choose', choices: [{ question: 'Where?', options: ['Left', 'Right'] }]
    })
    const ask = { action: 'ask', id: q.id, version: q.version, note: 'Why left?' }
    await expect(a.call('task.change', ask)).rejects.toThrow()
    await expect(remote('task.change', ask)).resolves.toMatchObject({ result: { phase: 'processing' } })
    await expect(remote('task.change', ask)).resolves.toHaveProperty('error')
    await expect(b.send(A, { op: 'progress', sessionId: origin })).resolves.toMatchObject({ prompt: ask.note })
    let version = q.version
    await vi.waitFor(async () => {
      const row = (await a.call<TaskRecord[]>('task.list')).find(t => t.id === q.id)!
      expect(row.phase).toBe('discussing')
      version = row.version
    }, { timeout: 5000 })
    await expect(remote('task.change', { action: 'answer', id: q.id, version, selections: ['Middle'] }))
      .resolves.toMatchObject({ result: { history: expect.arrayContaining([
        expect.objectContaining({ action: 'answer', note: 'Where? → Middle' })
      ]) } })
    await a.manage('deauthorize', { nodeId: B })
    await expect(remote('workspace.list')).rejects.toThrow()
    await expect(b.send(A, create('denied'))).rejects.toThrow()
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.workbench).toBe(false))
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
    await expect(b.list(A)).rejects.toThrow()
    await a.manage('authorize', { nodeId: (await b.status()).nodeId })
    await vi.waitFor(async () => expect((await b.list(A)).tasks).toEqual([]))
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

it('requires explicit approval after legacy sharing and keeps pause separate from revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hb-upgrade-'))
  let a = await boot(join(root, 'a'))
  const b = await boot(join(root, 'b'))
  try {
    const A = (await a.manage('enable')).nodeId
    const B = (await b.manage('enable')).nodeId
    await b.manage('pair', { link: await a.invite() })
    const path = join(a.daemon.paths.dataDir, 'nodes/state.json')
    await a.close()
    const state = JSON.parse(await readFile(path, 'utf8'))
    Object.assign(state.peers[0], {
      grant: 'write',
      shareWorkspaces: true,
      allowWorkbench: false,
      alias: 'controller'
    })
    await writeFile(path, JSON.stringify(state))
    a = await boot(join(root, 'a'))
    await vi.waitFor(
      async () =>
        expect((await a.status()).peers[0]).toMatchObject({
          online: true,
          alias: 'controller',
          allowWorkbench: false,
          workbench: false
        }),
      { timeout: 8000 }
    )
    await expect(b.list(A)).rejects.toThrow()
    await a.manage('authorize', { nodeId: B })
    await vi.waitFor(async () => expect((await b.list(A)).bots).toEqual([]))
    await b.manage('pause', { nodeId: A, paused: true })
    await expect(b.list(A)).rejects.toThrow()
    await vi.waitFor(async () => expect((await a.status()).peers[0]?.online).toBe(false))
    await a.manage('deauthorize', { nodeId: B })
    await b.manage('pause', { nodeId: A, paused: false })
    await vi.waitFor(
      async () => expect((await b.status()).peers[0]).toMatchObject({ online: true, workbench: false }),
      { timeout: 6000 }
    )
    await expect(b.list(A)).rejects.toThrow()
  } finally {
    await Promise.all([a.close(), b.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 20000)
