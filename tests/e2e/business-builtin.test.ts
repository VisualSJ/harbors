import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  decodeJsonPayload,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  PROTOCOL_VERSION,
  RPC_METHOD,
  type PluginStatus,
  type RpcResponse
} from '../../contracts/index.js'
import { runWorkbench } from '../../cli/cmd-daemon/index.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'
import * as platform from '../../server/bootstrap/internal/business-runtime.js'

// Observe actual registrations without adding a debug method to the daemon.
it('disables a builtin via authenticated Unix CLI and cold boots without orchestration jobs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-builtin-'))
  const jobs: string[] = []
  const create = platform.createBusinessRuntime
  const observer = vi.spyOn(platform, 'createBusinessRuntime').mockImplementation(definitions =>
    create(definitions.map(def => ({
      ...def,
      activate(scope) {
        def.activate({
          ...scope,
          job(name, tick) {
            if (def.id === 'bot') jobs.push(name)
            scope.job(name, tick)
          }
        })
      }
    })))
  )
  const start = () =>
    startHarborDaemon({ harborHome: home, wsHost: '127.0.0.1', wsPort: 0, nodeLoopbackOnly: true })
  const cli = async (...args: string[]) => {
    const result = await promisify(execFile)(process.execPath, [
      'cli/dist/index.js',
      'daemon',
      'modules',
      ...args,
      '--home',
      home
    ])
    return (JSON.parse(result.stdout) as PluginStatus[]).find(row => row.id === 'bot')!
  }
  vi.stubEnv('HARBOR_WEB_PORT', '0')
  let daemon: HarborDaemonHandle | undefined
  try {
    daemon = await start()
    const original = await cli('status')
    expect(original).toMatchObject({ revision: 'builtin', business: { enabled: true, execution: 1 } })
    expect(jobs).toEqual(['reports'])
    const disabled = await cli('disable', 'bot')
    expect(disabled).toMatchObject({ revision: 'builtin', business: { enabled: false, execution: null } })
    expect(await cli('disable', 'bot')).toEqual(disabled)
    await daemon.shutdown()
    daemon = undefined
    jobs.length = 0
    daemon = await start()
    expect(await cli('status')).toEqual(disabled)
    expect(jobs).toEqual([])
    await writeFile(join(home, 'index.html'), '<head><script src="/assets/app.js"></script></head>')
    let link = ''
    const result = await runWorkbench(
      { harborHome: home, flags: {}, json: false, positionals: [] },
      async url => {
        link = url
      },
      pathToFileURL(home + '/')
    )
    expect(result.exitCode).toBe(0)
    const token = /name="harbor-local" content="([^"]+)"/.exec(await (await fetch(link)).text())?.[1]
    if (!token) throw Error('No local workbench grant')
    const origin = new URL(link).origin
    // Retired HTTP /api/plugins dynamic hot-patch route returns 404
    expect((await fetch(new URL('/api/plugins', link), { headers: { Authorization: 'Bearer ' + token } })).status).toBe(404)

    // Confirmed local browser workbench reads daemon.plugins status directly over the /ws bridge
    const wsUrl = new URL('/ws', link)
    wsUrl.protocol = 'ws:'
    const socket = new WebSocket(wsUrl, { headers: { Origin: origin } })
    try {
      await once(socket, 'open')
      const decoder = new FrameDecoder()
      const exchange = async (method: string, params: object) => {
        const frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id: method, method, params })
        if (!frame.ok) throw Error(frame.error.message)
        const nextReply = new Promise<RpcResponse>((resolve, reject) => {
          const onMsg = (buf: Buffer) => {
            const frames = decoder.push(buf)
            if (!frames.ok) return reject(new Error(frames.error.message))
            for (const f of frames.value) {
              if (f.kind !== FRAME_KIND.CTRL_RPC_RES) continue
              const decoded = decodeJsonPayload<RpcResponse>(f.payload)
              if (decoded.ok && decoded.value.id === method) {
                socket.off('message', onMsg)
                resolve(decoded.value)
              }
            }
          }
          socket.on('message', onMsg)
        })
        socket.send(frame.value)
        return nextReply
      }
      const hello = await exchange(RPC_METHOD.HELLO, {
        compatTag: 'harbor.compat.v1',
        protocolVersion: PROTOCOL_VERSION,
        token,
        clientKind: 'frontend',
        capabilities: ['workbench-management-v1']
      })
      expect(hello.result).toMatchObject({ authenticated: true })
      const statusReply = await exchange(RPC_METHOD.DAEMON_PLUGINS, {
        action: 'status',
        businessVersion: 1
      })
      const rows = statusReply.result as PluginStatus[]
      expect(rows.find(row => row.id === 'bot')).toEqual(disabled)
      // Retired install action is rejected by WorkbenchReleaseRequest schema
      const invalidInstall = await exchange(RPC_METHOD.DAEMON_PLUGINS, {
        action: 'install',
        archive: '{}'
      })
      expect(invalidInstall.error?.code).toBe('INVALID_ARGUMENT')
    } finally {
      socket.terminate()
    }
    expect(await cli('status')).toEqual(disabled)
    expect(jobs).toEqual([])
  } finally {
    observer.mockRestore()
    vi.unstubAllEnvs()
    await daemon?.shutdown()
    await rm(home, { recursive: true, force: true })
  }
}, 30000)
