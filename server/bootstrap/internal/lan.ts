import { networkInterfaces } from 'node:os'
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workbenchBuilds, RPC_METHOD, createHarborError, err, ok, type LanStatus, type Result } from '@harbor/contracts'
import { createDeviceRegistry, prepareLanCertificate } from '../../auth/index.js'
import { startLanGateway, type LanGateway, type WsTransportHandler } from '../../transport-ws/index.js'

interface Options {
  readonly dataDir: string
  readonly bootId: string
  readonly handler: WsTransportHandler
  readonly attachments?: import('@harbor/core').ChatAttachmentStore
  readonly workspaceRoots: () => readonly string[]
  readonly changed: () => void
  readonly loopbackOnly?: boolean
  readonly distDir?: string
}

function privateHosts() {
  return [...new Set(Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .filter(i => i.family === 'IPv4' && !i.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(i.address))
    .map(i => i.address))]
}

function productionApp() {
  const configured = process.env.HARBOR_FRONTEND_DIST?.trim()
  const candidates = configured ? [resolve(configured)] : workbenchBuilds(import.meta.url).map(url => fileURLToPath(url))
  const dist = candidates.find(p => existsSync(join(p, 'index.html')))
  if (!dist) throw new Error('Missing frontend/dist. Run pnpm build:frontend first.')
  return dist
}

export function createLanService(options: Options) {
  const hosts = () => options.loopbackOnly ? ['127.0.0.1'] : privateHosts()
  let active: { gateway: LanGateway; fingerprint: string; certificatePath?: string } | undefined
  const preference = join(options.dataDir,'phone-listener.json')
  let restoreError: string | undefined
  let stopped = false
  let registry: ReturnType<typeof createDeviceRegistry> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  function devices() {
    if (!registry) {
      registry = createDeviceRegistry(join(options.dataDir, 'devices.db'), options.changed,
        id => active?.gateway.disconnect(id))
    }
    return registry
  }
  function status(): LanStatus {
    return {
      restoreError, enabled: !!active, hosts: hosts(), url: active?.gateway.url,
      fingerprint: active?.fingerprint, certificatePath: active?.certificatePath,
      devices: devices().list(), pending: devices().pending()
    }
  }
  async function disable() {
    const old = active
    active = undefined
    clearInterval(timer)
    registry?.cancelAll()
    await old?.gateway.close(stopped)
    registry?.cancelAll()
    if (old && !stopped) options.changed()
  }

  async function manage(method: string, params: Record<string, unknown>): Promise<Result<LanStatus>> {
    if (stopped) return err(createHarborError('UNAVAILABLE', 'Daemon is stopping'))
    try {
      switch (method) {
        case RPC_METHOD.LAN_ENABLE: {
          const host = params.host
          if (typeof host !== 'string' || !hosts().includes(host)) {
            return err(createHarborError('INVALID_ARGUMENT', 'Select a current private network address'))
          }
          if (active) return err(createHarborError('CONFLICT', 'Disable the current listener before changing address'))
          const distDir = options.distDir ?? productionApp()
          const { cert, key, fingerprint, certificatePath } = await prepareLanCertificate(
            join(options.dataDir, 'lan-certificates'), host)
          if (stopped) return err(createHarborError('UNAVAILABLE', 'Daemon is stopping'))
          const gateway = await startLanGateway({
            host, port: options.loopbackOnly ? 0 : 4310, cert, key, distDir, bootId: options.bootId,
            attachments: options.attachments, handler: options.handler, workspaceRoots: options.workspaceRoots, devices: devices()
          })
          try {
            writeFileSync(preference+'.tmp', JSON.stringify({host}), {mode:0o600})
            renameSync(preference+'.tmp',preference)
          } catch(error) {
            await gateway.close()
            throw error
          }
          restoreError = undefined
          active = { gateway, fingerprint, certificatePath }
          timer = setInterval(() => {
            // A storage error must not crash the local daemon or keep remote access open.
            try { registry?.sweep() } catch { void disable() }
          }, 1000)
          timer.unref()
          options.changed()
          break
        }
        case RPC_METHOD.LAN_MULTI_HOST:
          if (typeof params.deviceId !== 'string' || typeof params.enabled !== 'boolean' ||
              !devices().setMultiHost(params.deviceId, params.enabled))
            return err(createHarborError('NOT_FOUND','Unknown device'))
          active?.gateway.disconnect(params.deviceId, true)
          break
        case RPC_METHOD.LAN_DISABLE:
          rmSync(preference,{force:true})
          restoreError = undefined
          await disable()
          break
        case RPC_METHOD.LAN_DECIDE:
          if (!active || typeof params.requestId !== 'string' || typeof params.allow !== 'boolean' ||
              !devices().decide(params.requestId, params.allow, params.multiHost === true)) {
            return err(createHarborError('CONFLICT', 'Pairing request is no longer pending'))
          }
          break
        case RPC_METHOD.LAN_REVOKE:
          if (typeof params.deviceId !== 'string' || !devices().revoke(params.deviceId)) {
            return err(createHarborError('NOT_FOUND', 'Unknown device'))
          }
          break
        case RPC_METHOD.LAN_STATUS: break
        default: return err(createHarborError('NOT_FOUND', 'Unknown LAN operation'))
      }
      return ok(status())
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === 'EADDRINUSE')
        return err(createHarborError('CONFLICT', '所选地址的 4310 端口已被占用，请释放端口后重试'))
      return err(createHarborError('UNAVAILABLE', cause instanceof Error ? cause.message : 'LAN access unavailable'))
    }
  }

  // Order local requests even if certificate generation and listener close overlap.
  let queue = Promise.resolve()
  return {
    async restore() {
      if (!existsSync(preference)) return
      try {
        const {host} = JSON.parse(readFileSync(preference,'utf8'))
        if (!hosts().includes(host)) throw Error('原局域网地址已不可用，请重新选择电脑 IP')
        const result = await manage(RPC_METHOD.LAN_ENABLE,{host})
        if (!result.ok) restoreError = result.error.message
      } catch (error) {
        restoreError = error instanceof Error ? error.message : '无法恢复手机访问'
      }
    },
    request(method: string, params: Record<string, unknown>) {
      const result = queue.then(() => manage(method, params))
      queue = result.then(() => undefined, () => undefined)
      return result
    },
    async close() {
      stopped = true
      await queue
      await disable()
      registry?.close()
    }
  }
}
