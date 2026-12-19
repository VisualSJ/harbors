import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { connectRpcClient, type HarborRpcClient } from '../../cli/rpc-client/index.js'
import {
  FRAME_KIND, FrameDecoder, PROTOCOL_VERSION, RPC_METHOD, createTrace, decodeJsonPayload, encodeJsonFrame,
  type NodeStatus, type LanAccess, type LanStatus, type Result, type RpcResponse, type ServerEvent, type WorkspaceInfo
} from '../../contracts/index.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'

// Use the server's ws dependency so certificate trust is scoped to this client.
const Socket = createRequire(new URL('../../server/package.json', import.meta.url))('ws') as new (
  url: string, options: { ca: Buffer; origin: string; headers: { Cookie: string } }
) => EventEmitter & { send(data: Uint8Array): void }
const host = '127.0.0.1'

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

function browser(url: string, ca: Buffer) {
  const { origin, hostname } = new URL(url)
  expect(hostname).toBe(host)
  function access(action: 'status' | 'request', Cookie = '') {
    return new Promise<{ status: LanAccess; cookie: string }>((resolve, reject) => {
      const req = request(origin + '/api/access', {
        method: 'POST', ca, agent: false, headers: { Origin: origin, 'Content-Type': 'application/json', Cookie }
      }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.once('end', () => {
          if (res.statusCode !== 200) return reject(new Error('Access HTTP ' + res.statusCode))
          const issued = res.headers['set-cookie']?.find(value => !value.includes('Max-Age=0'))
          resolve({ status: JSON.parse(text), cookie: issued?.split(';')[0] ?? '' })
        })
      })
      req.once('error', reject)
      req.end(JSON.stringify({ action, name: 'Phone' }))
    })
  }

  async function connect(Cookie: string) {
    const socket = new Socket(origin.replace('https:', 'wss:') + '/ws', { ca, origin, headers: { Cookie } })
    await once(socket, 'open')
    const decoder = new FrameDecoder()
    const replies = new EventEmitter()
    const events: ServerEvent[] = []
    socket.on('message', (data: Buffer) => {
      for (const frame of unwrap(decoder.push(data))) {
        if (frame.kind === FRAME_KIND.CTRL_EVENT) events.push(unwrap(decodeJsonPayload<ServerEvent>(frame.payload)))
        if (frame.kind === FRAME_KIND.CTRL_RPC_RES) {
          const reply = unwrap(decodeJsonPayload<RpcResponse>(frame.payload))
          replies.emit(reply.id, reply)
        }
      }
    })
    let seq = 0
    async function call(method: string, params?: unknown): Promise<RpcResponse> {
      const id = String(++seq)
      const reply = once(replies, id, { signal: AbortSignal.timeout(3000) })
      socket.send(unwrap(encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id, method, params })))
      return (await reply)[0]
    }
    const hello = await call(RPC_METHOD.HELLO, {
      protocolVersion: PROTOCOL_VERSION, token: 'paired-browser', clientKind: 'cli'
    })
    expect(hello.result).toMatchObject({ authenticated: true, chatAttachments: true, clientKind: 'remote', deviceId: expect.any(String) })
    for (const field of ['canManageLan', 'socketPath', 'wsUrl']) expect(hello.result).not.toHaveProperty(field)
    return { socket, call, events, hello: hello.result }
  }
  return { access, connect }
}

it('restricts LAN management and device events to the host while sharing workspace events over WSS', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-ln-'))
  const frontendDistDir = join(harborHome, 'dist')
  const repoPath = join(harborHome, 'work')
  let daemon: HarborDaemonHandle | undefined
  let local: HarborRpcClient | undefined
  vi.stubEnv('HARBOR_LAN_CERT', undefined)
  vi.stubEnv('HARBOR_LAN_KEY', undefined)
  async function boot() {
    daemon = await startHarborDaemon({
      harborHome, wsHost: host, wsPort: 0, nodeLoopbackOnly: true, lanLoopbackOnly: true, frontendDistDir
    })
    local = unwrap(await connectRpcClient({
      harborHome, socketPath: daemon.metadata.socketPath, token: daemon.token, autoStart: false
    }))
    return local
  }
  try {
    await mkdir(repoPath)
    await mkdir(join(frontendDistDir, 'assets'), { recursive: true })
    await writeFile(join(frontendDistDir, 'index.html'), '<head><script src="/assets/app.js"></script></head>')
    await writeFile(join(frontendDistDir, 'assets', 'app.js'), 'void 0')
    const cli = await boot()
    const changes: ServerEvent[] = []
    cli.onFrame(frame => {
      if (frame.kind === FRAME_KIND.CTRL_EVENT) changes.push(unwrap(decodeJsonPayload<ServerEvent>(frame.payload)))
    })
    const status = async () => unwrap(await cli.call<LanStatus>(RPC_METHOD.LAN_STATUS))
    expect(await status()).toMatchObject({ enabled: false, devices: [], pending: [], hosts: [host] })
    expect(await cli.call(RPC_METHOD.LAN_ENABLE, { host: 'invalid' })).toMatchObject({
      ok: false, error: { code: 'INVALID_ARGUMENT' }
    })
    expect((await status()).enabled).toBe(false)
    const enabled = unwrap(await cli.call<LanStatus>(RPC_METHOD.LAN_ENABLE, { host }))
    const ca = await readFile(enabled.certificatePath!)
    const first = browser(enabled.url!, ca)
    changes.length = 0
    const ticket = await first.access('request')
    const pending = (await status()).pending[0]!
    expect(changes).toEqual([{ kind: 'lan', payload: { type: 'lan.changed' } }])
    expect(pending).toMatchObject({ name: 'Phone', code: ticket.status.code, ip: host })
    unwrap(await cli.call(RPC_METHOD.LAN_DECIDE, { requestId: pending.requestId, allow: true }))
    const device = await first.access('status', ticket.cookie)
    expect(device.status.state).toBe('authorized')
    const remote = await first.connect(device.cookie)
    const { deviceId } = (await status()).devices[0]!

    changes.length = 0
    await first.access('request')
    const { requestId } = (await status()).pending[0]!
    expect(changes).toEqual([{ kind: 'lan', payload: { type: 'lan.changed' } }])
    for (const method of [
      RPC_METHOD.NODE_STATUS, RPC_METHOD.NODE_MANAGE, RPC_METHOD.NODE_CALL,
      RPC_METHOD.LAN_STATUS, RPC_METHOD.LAN_ENABLE, RPC_METHOD.LAN_DISABLE, RPC_METHOD.LAN_DECIDE,
      RPC_METHOD.LAN_REVOKE, RPC_METHOD.LAN_MULTI_HOST, RPC_METHOD.WORKSPACE_DIRECTORIES, RPC_METHOD.DIAGNOSTICS_READ, RPC_METHOD.DAEMON_STATUS, RPC_METHOD.DAEMON_SHUTDOWN, RPC_METHOD.AGENT_HOOK
    ]) {
      const response = await remote.call(method, { host, deviceId, requestId, allow: true })
      expect(response.error?.code, method).toBe('UNAUTHORIZED')
    }
    expect((await status()).pending).toHaveLength(1)
    unwrap(await cli.call(RPC_METHOD.LAN_DECIDE, { requestId, allow: false }))
    const fullTicket = await first.access('request')
    const fullRequest = (await status()).pending[0]!
    unwrap(await cli.call(RPC_METHOD.LAN_DECIDE, { requestId: fullRequest.requestId, allow: true, multiHost: true }))
    const fullDevice = await first.access('status', fullTicket.cookie)
    const fullPhone = await first.connect(fullDevice.cookie)
    expect(fullPhone.hello).toMatchObject({ multiHost: true })
    expect((await fullPhone.call('node.status')).error).toBeUndefined()
    const fullId = (await status()).devices.find(d => d.deviceId !== deviceId)!.deviceId
    const revokedPhone = once(fullPhone.socket, 'close')
    unwrap(await cli.call(RPC_METHOD.LAN_REVOKE, { deviceId: fullId }))
    await revokedPhone
    changes.length = 0
    const parent = createTrace()
    const workspace = unwrap(await cli.call<WorkspaceInfo>(RPC_METHOD.WORKSPACE_REGISTER, { repoPath }, undefined, { parent }))
    // The list reply follows all earlier broadcasts on the same ordered socket.
    expect((await remote.call(RPC_METHOD.WORKSPACE_LIST)).result).toEqual([workspace])
    const fact = {
      kind: 'workspace', payload: { type: 'workspace.created', workspace },
      trace: expect.objectContaining({ traceId: parent.traceId })
    }
    expect(changes).toContainEqual(expect.objectContaining(fact))
    expect(remote.events).toEqual([expect.objectContaining(fact)])
    expect((await remote.call(RPC_METHOD.DIAGNOSTICS_READ, {})).error?.code).toBe('UNAUTHORIZED')
    const botReply = await remote.call(RPC_METHOD.BOT_CREATE, { name: 'MobileBot', agentKind: 'codex' })
    expect(botReply.error).toBeUndefined()
    const phoneBotId = (botReply.result as { botId: string }).botId
    expect((await remote.call(RPC_METHOD.MEMORY, { bot: phoneBotId, action: 'read' })).error).toBeUndefined()

    const disconnected = once(remote.socket, 'close')
    unwrap(await cli.call(RPC_METHOD.LAN_DISABLE))
    expect((await disconnected)[0]).toBe(4004)
    await expect(first.access('status').then(response => response.status)).rejects.toThrow('ECONNREFUSED')
    expect(await status()).toMatchObject({ enabled: false, devices: [{ deviceId }] })
    await cli.close()
    await daemon!.shutdown()

    const restarted = await boot()
    expect(unwrap(await restarted.call<LanStatus>(RPC_METHOD.LAN_STATUS))).toMatchObject({
      enabled: false, pending: [], devices: [{ deviceId }]
    })
    const reopened = unwrap(await restarted.call<LanStatus>(RPC_METHOD.LAN_ENABLE, { host }))
    const second = browser(reopened.url!, ca)
    expect((await second.access('status', device.cookie)).status.state).toBe('authorized')
    const resumed = await second.connect(device.cookie)
    expect((await resumed.call(RPC_METHOD.WORKSPACE_LIST)).result).toEqual([workspace])
    expect((await resumed.call('node.status')).error?.code).toBe('UNAUTHORIZED')
    const changed = once(resumed.socket, 'close')
    unwrap(await restarted.call(RPC_METHOD.LAN_MULTI_HOST, { deviceId, enabled: true }))
    expect((await changed)[0]).toBe(1012)
    const phone = await second.connect(device.cookie)
    expect(phone.hello).toMatchObject({ multiHost: true })
    expect((await phone.call('node.manage', {action:'enable'})).error?.code).toBe('UNAUTHORIZED')
    expect((await phone.call('lan.multiHost', {deviceId, enabled:false})).error?.code).toBe('UNAUTHORIZED')
    const home = join(harborHome, 'peer')
    const peer = await startHarborDaemon({harborHome: home, wsHost: host, wsPort: 0, nodeLoopbackOnly: true})
    try {
      const pc = unwrap(await connectRpcClient({harborHome: home, autoStart:false}))
      try {
        const here = unwrap(await restarted.call<NodeStatus>('node.manage', {action:'enable'}))
        const {nodeId} = unwrap(await pc.call<NodeStatus>('node.manage', {action:'enable'}))
        const link = unwrap(await pc.call<string>('node.manage', {action:'invite', host}))
        unwrap(await restarted.call('node.manage', {action:'pair', link}))
        const call = (method:string, params={}) =>
          phone.call('node.call', {nodeId, input:{op:'workbench', method, params}})
        expect((await call('task.list')).error).toBeDefined()
        unwrap(await pc.call('node.manage', {action:'authorize', nodeId:here.nodeId}))
        await vi.waitFor(async () => expect((await phone.call('node.status')).result).toMatchObject({
          hosts:[], nearby:[], peers:[{nodeId,workbench:true}]
        }))
        expect((await call('task.list')).result).toMatchObject({result:[]})
        expect((await call('device.rename', {name:'Denied'})).error).toBeDefined()
        expect((await call('task.change',{action:'create', fields:{title:'Phone task'}})).result)
          .toMatchObject({result:{id:expect.any(String), title:'Phone task'}})
        expect(unwrap(await pc.call('task.list'))).toMatchObject([{title:'Phone task'}])
        expect((await phone.call('task.list')).result).toEqual([])
      } finally {
        await pc.close()
      }
    } finally {
      await peer.shutdown()
    }
    const closed = once(phone.socket, 'close')
    await restarted.close()
    await daemon!.shutdown()
    expect((await closed)[0]).toBe(1012)
    const restored = await boot()
    const current = unwrap(await restored.call<LanStatus>(RPC_METHOD.LAN_STATUS))
    expect(current).toMatchObject({enabled:true, devices:[{deviceId, multiHost:true}]})
    const reconnected = await browser(current.url!, ca).connect(device.cookie)
    const restricted = once(reconnected.socket, 'close')
    unwrap(await restored.call(RPC_METHOD.LAN_MULTI_HOST, { deviceId, enabled:false }))
    expect((await restricted)[0]).toBe(1012)
    const limited = await browser(current.url!, ca).connect(device.cookie)
    expect((await limited.call('node.status')).error?.code).toBe('UNAUTHORIZED')
  } finally {
    await local?.close()
    await daemon?.shutdown()
    vi.unstubAllEnvs()
    await rm(harborHome, { recursive: true, force: true })
  }
}, 30_000)
