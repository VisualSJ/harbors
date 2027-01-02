import { installTestAgent } from '../fixtures/install-test-agent.js'
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startHarborDaemon } from '../../server/index.js'
import { nativeEsmImport } from '../helpers/native-esm-import.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { FRAME_KIND, decodePtyDataPayload, decodeJsonPayload, hostKey, onHostId } from '../../contracts/index.js'
import type { NodeSnapshot, NodeStatus, NodeProgress, BotRecord, TaskRecord } from '../../contracts/index.js'
import { plugin, writeTrustedSingleFilePlugin } from './task-fixture.js'

async function boot(harborHome: string) {
  const dir = join(harborHome, 'config', 'agents')
  await mkdir(dir, { recursive: true })
  await writeTrustedSingleFilePlugin(dir, 'fixture.mjs', plugin.replace("'missing goal'",
    "userPrompt.includes('worker job')?'[image](./sample.png)':'missing goal'"))
  await installTestAgent(harborHome, 'codex')
  const daemon = await startHarborDaemon({
    harborHome,
    wsHost: '127.0.0.1',
    wsPort: 0,
    nodeLoopbackOnly: true,
    pluginImportModule: nativeEsmImport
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
    invite: async () => {
      const res = await call<string | { readonly url: string; readonly expiresAtMs: number; readonly ttlMs: number }>('node.manage', { action: 'invite', host: '127.0.0.1' })
      if (typeof res === 'string') return res
      expect(res.ttlMs).toBe(120_000)
      expect(res.expiresAtMs).toBeGreaterThan(Date.now())
      return res.url
    },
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
    await expect(b.manage('pair', { link: link.replace(A, '0'.repeat(64)), confirmNewHub: true })).rejects.toThrow()
    const pairPromise1 = b.manage('pair', { link, confirmNewHub: true })
    await vi.waitFor(async () => {
      const hs = await a.call<{ pending: { requestId: string; kind: string }[] }>('hub.status', {})
      const req = hs.pending.find((p) => p.kind === 'node')
      expect(req).toBeTruthy()
      await a.call('hub.manage', { action: 'decidePairing', requestId: req!.requestId, allow: true })
    })
    await pairPromise1
    await expect(b.manage('pair', { link, confirmNewHub: true })).rejects.toThrow()
    expect((await b.status()).peers[0]?.name).toBe('Studio')
    await a.manage('rename', { name: 'New Studio' })
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.name).toBe('New Studio'))
    await a.send(A, create('A'))
    await b.send(B, create('B'))
    const remote = (method: string, params = {}) => b.send(A, { op: 'workbench', method, params })
    // Removed legacy node.manage actions fail closed
    await expect(a.manage('grant', { nodeId: B, grant: 'write' })).rejects.toThrow()
    await expect(a.manage('shareWorkspaces', { nodeId: B, enabled: true })).rejects.toThrow()
    await expect(a.manage('workbench', { nodeId: B, enabled: true })).rejects.toThrow()
    await expect(a.manage('authorize', { nodeId: B, grant: 'write' })).rejects.toThrow()
    await expect(a.manage('deauthorize', { nodeId: B })).rejects.toThrow()
    await expect(a.manage('confirmFullTrust', { nodeId: B })).rejects.toThrow()
    // SAS pairing immediately pairs both hosts as personal hosts (workbench=true)
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.workbench).toBe(true))
    await vi.waitFor(async () => expect((await a.status()).peers[0]?.workbench).toBe(true))
    await remote('device.rename', { name: 'Mini' })
    expect((await a.status()).name).toBe('Mini')
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.name).toBe('Mini'))
    expect((await b.manage('defaultHost', { nodeId: A })).defaultHost).toBe(A)
    expect((await b.list(A)).tasks).toContainEqual(expect.objectContaining({ id: expect.any(String), title: 'A' }))
    await b.send(A, create('from B'))
    await expect(b.send(A, { op: 'list', nodeId: B })).rejects.toThrow()
    await expect(b.send(A, { op: 'daemon.shutdown' })).rejects.toThrow()
    expect((await a.list(B)).tasks).toContainEqual(expect.objectContaining({ title: 'B' }))
    await expect(remote('settings.read')).resolves.toMatchObject({ result: { modelOptions: expect.any(Array) } })
    await expect(remote('agent.models')).rejects.toThrow()
    for (const method of [
      'node.call',
      'plugin.install',
      'lan.status',
      'daemon.token'
    ])
      await expect(remote(method)).rejects.toThrow()
    await expect(remote('node.manage')).resolves.toHaveProperty('error')
    await expect(remote('daemon.shutdown')).rejects.toThrow()
    await expect(remote('task.list')).resolves.toMatchObject({
      result: expect.arrayContaining([expect.objectContaining({ title: 'A' }), expect.objectContaining({ title: 'from B' })])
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
      remote('settings.save', { scope: 'agent', id: 'task-fixture', values: { safetyMode: 'bypass' }, version: 0 })
    ).resolves.toMatchObject({ result: { scope: 'agent', id: 'task-fixture', version: 1, values: { safetyMode: 'bypass' } } })
    await expect(
      remote('settings.save', { scope: 'bot', id: bot.botId, values: { safetyMode: 'auto' }, version: 0 })
    ).resolves.toMatchObject({ result: { id: bot.botId, version: 1, values: { safetyMode: 'auto' } } })
    await expect(
      remote('bot.update', { botId: bot.botId, name: 'Owner', purpose: 'Remote updated', safetyMode: 'bypass' })
    ).resolves.toMatchObject({ result: { botId: bot.botId, purpose: 'Remote updated' } })
    await expect(remote('settings.read')).resolves.toMatchObject({
      result: {
        rows: expect.arrayContaining([
          expect.objectContaining({ scope: 'agent', id: 'task-fixture', values: { safetyMode: 'bypass' } }),
          expect.objectContaining({ scope: 'bot', id: bot.botId, values: { safetyMode: 'bypass' } })
        ])
      }
    })
    // Reset defaults to inherit/factory before exercising the non-configurable task-fixture session below
    await remote('settings.save', { scope: 'agent', id: 'task-fixture', values: {}, version: 1 })
    await remote('bot.update', { botId: bot.botId, name: 'Owner', purpose: '', safetyMode: 'inherit' })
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
    const { result: configSession } = (await remote('agent.create', {
      workspaceId,
      agentKind: 'codex',
      lazy: true
    })) as { result: { sessionId: string } }
    await expect(
      remote('agent.setConfig', { sessionId: configSession.sessionId, configId: 'mode', value: 'bypass' })
    ).resolves.toMatchObject({ result: { sessionId: configSession.sessionId } })
    await expect(
      remote('agent.commands', { sessionId: configSession.sessionId, workspaceId, agentKind: 'claude' })
    ).resolves.toMatchObject({
      result: { commands: expect.arrayContaining([expect.objectContaining({ name: 'compact', trigger: '/' })]) }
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
    await expect(remote('terminal.control', { sessionId: terminalId, action: 'take' })).resolves.toHaveProperty('result')
    await remote('pty.write', {
      sessionId: terminalId,
      data: Buffer.from("printf '%s_%s\\n' NODES OK_9472\n").toString('base64')
    })
    await expect.poll(() => chunks.join(''), { timeout: 5000 }).toContain('NODES_OK_9472')
    stop()
    await remote('terminal.detach', { sessionId: terminalId })
    await remote('session.stop', { sessionId: terminalId })
    const firstTask = (await b.list(A)).tasks.find(t => t.title === 'A')!
    await expect(
      remote('task.change', { action: 'comment', id: firstTask.id, version: firstTask.version, note: 'on A' })
    ).resolves.toMatchObject({ result: { id: firstTask.id, title: 'A' } })
    expect((await a.list(B)).tasks).toContainEqual(expect.objectContaining({ title: 'B' }))
    const scoped = {
      op: 'task',
      command: { action: 'create', fields: { title: 'scoped' } }
    }
    expect((await b.list(A)).workspaces).toEqual([{ workspaceId, name: 'test' }])
    await b.send(A, scoped)
    expect((await b.list(A)).tasks.find(t => t.title === 'scoped')).not.toHaveProperty('project')
    expect((await a.list(B)).workspaces).toEqual([])
    await writeFile(join(repoPath,'sample.png'), Buffer.from('89504e470d0a1a0a','hex'))
    await expect(
      remote('workspace.files', { workspaceId, query: 'sample' })
    ).resolves.toMatchObject({
      result: { entries: [{ path: 'sample.png', kind: 'file' }] }
    })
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
    await b.send(A, { op: 'task', command: { id: firstTask.id, action: 'archive' } })
    expect((await b.list(A)).tasks.find((t) => t.id === firstTask.id)?.archived).toBe(true)
    const { result: blank } = (await remote('bot.create', { name: 'Blank', agentKind: 'task-fixture' })) as {
      result: BotRecord
    }
    const { result: { sessionId: blankId } } = (await remote('bot.createSession', {
      botId: blank.botId
    })) as { result: { sessionId: string } }
    const original = await a.call<TaskRecord>('task.change', {
      action: 'create',
      fields: { title: 'Completed work', acceptance: 'Show evidence' }
    })
    const started = await a.call<TaskRecord>('task.change', {
      action: 'start',
      id: original.id,
      version: original.version
    })
    const completed = await a.call<TaskRecord>('task.change', {
      action: 'complete',
      id: original.id,
      version: started.version
    })
    expect(completed.status).toBe('done')
    const state = await readFile(join(a.daemon.paths.dataDir, 'nodes/state.json'), 'utf8')
    expect(state).not.toContain(link.split('/').at(-1))
    await a.close()
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.online).toBe(false))
    await b.send(B, create('offline'))
    a = await boot(join(root, 'a'))
    expect((await a.status()).nodeId).toBe(A)
    await vi.waitFor(
      async () => {
        const peer = (await b.status()).peers[0]
        expect(peer?.online).toBe(true)
        expect(peer?.workbench).toBe(true)
      },
      { timeout: 8000 }
    )
    expect((await b.list(A)).tasks.map((t) => t.title)).toEqual(expect.arrayContaining(['A', 'from B']))
    await vi.waitFor(async () => {
      expect((await a.list(B)).tasks.map(t => t.title).sort()).toEqual(['A', 'B', 'Completed work', 'from B', 'offline', 'scoped'])
    }, { timeout: 8000 })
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
    const reopen = { action: 'reopen', id: completed.id, version: completed.version }
    await expect(remote('task.change', { ...reopen, version: 999 })).resolves.toHaveProperty('error')
    await expect(remote('task.change', reopen)).resolves.toMatchObject({
      result: { status: 'todo' }
    })
    const resumed = (await remote('agent.create', {
      workspaceId,
      agentKind: 'task-fixture',
      createdBySessionId: blankId,
      initialPrompt: 'worker job'
    })) as { result: { sessionId: string } }
    await expect(
      remote('worker.dispatches', { sessionId: resumed.result.sessionId })
    ).resolves.toMatchObject({
      result: [{ parentSessionId: blankId }]
    })
    const origin = (await a.call<{ sessionId: string }>('bot.createSession', { botId: blank.botId }))
      .sessionId
    await expect(
      remote('agent.sendTurn', {
        sessionId: origin,
        content: 'Why left?'
      })
    ).resolves.toMatchObject({ result: { sent: true } })
    await expect(b.send(A, { op: 'progress', sessionId: origin })).resolves.toMatchObject({
      prompt: expect.stringContaining('Why left?')
    })
    expect((await a.status()).peers[0]?.allowWorkbench).toBe(true)
    await expect(remote('hub.status')).resolves.toMatchObject({ result: { nodeId: A } })
    await expect(remote('node.status')).resolves.toMatchObject({ result: { nodeId: A } })
    await expect(remote('node.manage', { action: 'rename', name: 'Trusted Remote' })).resolves.toMatchObject({ result: { name: 'Trusted Remote' } })
    await expect(remote('node.call')).rejects.toThrow()
    await a.manage('pause', { nodeId: B, paused: true })
    expect((await a.status()).peers[0]?.paused).toBe(true)
    await expect(remote('workspace.list')).rejects.toThrow()
    await expect(b.send(A, create('denied'))).rejects.toThrow()
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.online).toBe(false))
    await expect(b.list(A)).rejects.toThrow()
    await a.manage('revoke', { nodeId: B })
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.online).toBe(false))
    await expect(b.manage('pair', { link })).rejects.toThrow()
    expect((await a.status()).peers).toHaveLength(0)
  } finally {
    await Promise.all([a.close(), b.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

it('keeps paired_only stealth by default on shared Hubs and pairs discoverable hosts via 6-digit SAS verification', async () => {
  const { createHubServer } = await import('../../hub/index.js')
  const sharedHub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    secret: 'shared-hub-secret-99887766',
    staticDir: null
  })
  const root = await mkdtemp(join(tmpdir(), 'hb-d-'))
  const a = await boot(join(root, 'a'))
  const b = await boot(join(root, 'b'))
  try {
    await a.manage('rename', { name: 'AlphaHost' })
    await b.manage('rename', { name: 'BetaHost' })
    const A = (await a.status()).nodeId
    const B = (await b.status()).nodeId

    // Both connect to the shared Hub in default paired_only stealth mode -> neither sees the other!
    const addA = await a.call<{ upstreams: Array<{ hubId: string }> }>('hub.manage', {
      action: 'addUpstream',
      name: 'SharedHub',
      url: sharedHub.wsUrl,
      secret: 'shared-hub-secret-99887766',
      visibility: 'paired_only'
    })
    await b.call('hub.manage', {
      action: 'addUpstream',
      name: 'SharedHub',
      url: sharedHub.wsUrl,
      secret: 'shared-hub-secret-99887766',
      visibility: 'paired_only'
    })
    expect((await b.status()).discoverable).toEqual([])

    // Alpha switches visibility on SharedHub to discoverable -> Beta discovers Alpha without gaining control!
    const hubIdOnA = addA.upstreams[0]!.hubId
    await a.call('hub.manage', {
      action: 'updateUpstream',
      hubId: hubIdOnA,
      visibility: 'discoverable'
    })
    await vi.waitFor(
      async () => expect((await b.status()).discoverable?.map((n) => n.nodeId)).toContain(A),
      { timeout: 6000 }
    )
    await expect(b.list(A)).rejects.toThrow()

    // Beta requests collaboration with discoverable Alpha -> enters 6-digit SAS pending queue on Alpha!
    const requestPromise = b.manage('requestPeer', { nodeId: A })
    let sasRequestId = ''
    await vi.waitFor(async () => {
      const hs = await a.call<{ pending: Array<{ requestId: string; kind: string; peerId: string; code: string }> }>(
        'hub.status',
        {}
      )
      expect(hs.pending).toHaveLength(1)
      expect(hs.pending[0]).toMatchObject({
        kind: 'node',
        peerId: B,
        code: expect.stringMatching(/^\d{6}$/)
      })
      sasRequestId = hs.pending[0]!.requestId
    })

    // Alpha approves the 6-digit SAS request -> mutual personal host workbench access is active!
    await a.call('hub.manage', {
      action: 'decidePairing',
      requestId: sasRequestId,
      allow: true
    })
    await requestPromise
    await vi.waitFor(async () => expect((await b.list(A)).tasks).toEqual([]))
  } finally {
    await Promise.all([a.close(), b.close(), sharedHub.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 25000)

it('keeps pause separate from revocation and purges historical unconfirmed peers on restart without silent promotion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hb-upgrade-'))
  let a = await boot(join(root, 'a'))
  const b = await boot(join(root, 'b'))
  try {
    const A = (await a.manage('enable')).nodeId
    await b.manage('enable')
    const link2 = await a.invite()
    const pairPromise2 = b.manage('pair', { link: link2, confirmNewHub: true })
    await vi.waitFor(async () => {
      const hs = await a.call<{ pending: { requestId: string; kind: string }[] }>('hub.status', {})
      const req = hs.pending.find((p) => p.kind === 'node')
      expect(req).toBeTruthy()
      await a.call('hub.manage', { action: 'decidePairing', requestId: req!.requestId, allow: true })
    })
    await pairPromise2
    await vi.waitFor(async () => expect((await b.list(A)).bots).toEqual([]))

    // Pause temporarily drops link without revoking pairing, and resume restores workbench
    await b.manage('pause', { nodeId: A, paused: true })
    await expect(b.list(A)).rejects.toThrow()
    await vi.waitFor(async () => expect((await a.status()).peers[0]?.online).toBe(false))
    await b.manage('pause', { nodeId: A, paused: false })
    await vi.waitFor(
      async () => expect((await b.status()).peers[0]).toMatchObject({ online: true, workbench: true }),
      { timeout: 6000 }
    )
    expect((await b.list(A)).bots).toEqual([])

    // Historical state.json record with fullTrust=false MUST be purged on restart, never silently promoted!
    const path = join(a.daemon.paths.dataDir, 'nodes/state.json')
    await a.close()
    const state = JSON.parse(await readFile(path, 'utf8'))
    Object.assign(state.peers[0], {
      fullTrust: false,
      grant: 'write',
      shareWorkspaces: true,
      allowWorkbench: false,
      alias: 'controller'
    })
    await writeFile(path, JSON.stringify(state))
    a = await boot(join(root, 'a'))
    expect((await a.status()).peers).toEqual([])
    await expect(b.list(A)).rejects.toThrow()
  } finally {
    await Promise.all([a.close(), b.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

it('pairs personal hosts directly during SAS pairing and preserves trust across restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hb-personal-pair-'))
  let a = await boot(join(root, 'a'))
  let b = await boot(join(root, 'b'))
  try {
    const A = (await a.manage('enable')).nodeId
    const B = (await b.manage('enable')).nodeId
    const link = await a.invite()
    const pairing = b.manage('pair', { link, confirmNewHub: true })
    await vi.waitFor(async () => {
      const status = await a.call<{ pending: { requestId: string; kind: string }[] }>('hub.status')
      const request = status.pending.find((p) => p.kind === 'node')
      expect(request).toBeTruthy()
      await a.call('hub.manage', { action: 'decidePairing', requestId: request!.requestId, allow: true })
    })
    await pairing
    expect((await a.status()).peers.find((p) => p.nodeId === B)?.allowWorkbench).toBe(true)
    expect((await b.status()).peers.find((p) => p.nodeId === A)?.allowWorkbench).toBe(true)
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.workbench).toBe(true))
    await expect(b.send(A, { op: 'workbench', method: 'hub.status', params: {} })).resolves.toMatchObject({ result: { nodeId: A } })
    await expect(b.send(A, { op: 'workbench', method: 'daemon.plugins', params: { action: 'status' } }))
      .resolves.toMatchObject({ result: expect.arrayContaining([expect.objectContaining({ id: 'bot' })]) })
    await expect(b.send(A, { op: 'workbench', method: 'diagnostics.read', params: { limit: 5 } }))
      .resolves.toMatchObject({ result: { records: expect.any(Array) } })
    await expect(b.send(A, { op: 'workbench', method: 'agent.plugins', params: { action: 'list' } })).resolves.toMatchObject({ result: { canManageLocal: true } })
    await expect(b.send(A, { op: 'workbench', method: 'daemon.autostart', params: { action: 'status' } })).resolves.toMatchObject({ result: { supported: expect.any(Boolean) } })
    await expect(b.send(A, { op: 'workbench', method: 'diagnostics.read', params: {} })).resolves.toMatchObject({ result: { runtime: expect.any(Object) } })
    const targetBot = await a.call<BotRecord>('bot.create', { name: 'Personal task target', agentKind: 'task-fixture', safetyMode: 'plan' })
    const task = await b.call<TaskRecord>('task.change', { action: 'create', fields: {
      title: 'Personal cross-host task', assigneeBotId: hostKey(A, targetBot.botId)
    } })
    await b.call('task.change', { action: 'start', id: task.id, version: task.version })
    await vi.waitFor(async () => {
      const current = (await b.call<TaskRecord[]>('task.list')).find((entry) => entry.id === task.id)
      expect(current?.launchError).toBeUndefined()
      expect(current?.sessionIds?.length).toBeGreaterThan(0)
      const session = await a.call<{ launch?: { safetyMode?: string } }>('session.get', { sessionId: onHostId(A, current!.sessionIds![0]!) })
      expect(session.launch?.safetyMode).toBe('plan')
    }, { timeout: 8000 })
    // Simulate the previous on-disk format, which had no local ID pin.
    const nodeDir = join(a.daemon.paths.dataDir, 'nodes')
    await a.close()
    await rm(join(nodeDir, 'identity-id.json'))
    a = await boot(join(root, 'a'))
    expect((await a.status()).nodeId).toBe(A)
    expect(JSON.parse(await readFile(join(nodeDir, 'identity-id.json'), 'utf8'))).toBe(A)
    expect((await a.status()).peers).toHaveLength(1)
    expect((await a.status()).peers.find((p) => p.nodeId === B)?.allowWorkbench).toBe(true)
    await vi.waitFor(async () => expect((await b.status()).peers.find((p) => p.nodeId === A)).toMatchObject({ online: true, workbench: true }), { timeout: 8000 })
    const peerDir = join(b.daemon.paths.dataDir, 'nodes')
    await b.close()
    await vi.waitFor(async () => expect((await a.status()).peers[0]?.online).toBe(false))
    await rm(join(peerDir, 'identity-id.json'))
    b = await boot(join(root, 'b'))
    expect((await b.status()).nodeId).toBe(B)
    expect((await b.status()).peers).toHaveLength(1)
    await vi.waitFor(async () => expect((await b.status()).peers[0]?.online).toBe(true), { timeout: 8000 })
    await expect(b.send(A, { op: 'workbench', method: 'hub.status', params: {} }))
      .resolves.toMatchObject({ result: { nodeId: A } })
    await a.manage('revoke', { nodeId: B })
    await expect(b.send(A, { op: 'workbench', method: 'hub.status', params: {} })).rejects.toThrow()
  } finally {
    await Promise.all([a.close(), b.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

it('confirms an edited schedule once on its originating host through a paired workbench', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hb-ap-'))
  const harborHome = join(root, 'a')
  const a = await boot(harborHome)
  const b = await boot(join(root, 'b'))
  try {
    const host = (await a.manage('enable')).nodeId
    await b.manage('enable')
    const pairing = b.manage('pair', { link: await a.invite(), confirmNewHub: true })
    await vi.waitFor(async () => {
      const { pending } = await a.call<{ pending: { requestId: string; kind: string }[] }>('hub.status', {})
      const req = pending.find(p => p.kind === 'node')
      expect(req).toBeTruthy()
      await a.call('hub.manage', { action: 'decidePairing', requestId: req!.requestId, allow: true })
    })
    await pairing
    const bot = await a.call<BotRecord>('bot.create', { name: 'Owner', agentKind: 'task-fixture' })
    const { sessionId } = await a.call<{ sessionId: string }>('bot.createSession', { botId: bot.botId })
    const agent = await connectRpcClient({ harborHome, autoStart: false, managedSessionId: sessionId })
    if (!agent.ok) throw Error(agent.error.message)
    try {
      const requestId = 'f46f45e8-2892-4b71-bf79-f939f8de912a'
      const command = { action: 'create', fields: { title: 'Before', acceptance: 'A' },
        recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '06:00', timeZone: 'Asia/Shanghai' } }
      const request = { action: 'request', requestId, command }
      const remote = (params: object) => b.send(host, { op: 'workbench', method: 'task.approval', params })
      expect(await agent.value.call('task.approval', request)).toMatchObject({ ok: true, value: { status: 'pending' } })
      expect(await remote({ action: 'list', sessionId })).toMatchObject({ result: [{ requestId }] })
      const decision = { action: 'decide', requestId, decision: 'allow' }
      expect(await remote({ ...decision, changes: { assigneeBotId: bot.botId } })).toHaveProperty('error')
      expect(await a.call('task.list')).toEqual([])
      const changes = { title: 'After', timeOfDay: '07:00', acceptance: 'A\nB' }
      const result = await remote({ ...decision, changes }) as { result: unknown }
      expect(result).toMatchObject({ result: { status: 'applied', command: { fields: { title: 'After' } } } })
      expect(await remote(decision)).toMatchObject({ result: result.result })
      expect(await agent.value.call('task.approval', request)).toMatchObject({ ok: true, value: { status: 'applied' } })
      expect(await a.call('task.list')).toMatchObject([{ title: 'After', acceptance: changes.acceptance,
        schedule: { recurrence: { timeOfDay: '07:00' } } }])
      await vi.waitFor(async () => expect(await b.call('task.list')).toMatchObject([{ title: 'After' }]))
    } finally {
      await agent.value.close()
    }
  } finally {
    await Promise.all([a.close(), b.close()])
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
