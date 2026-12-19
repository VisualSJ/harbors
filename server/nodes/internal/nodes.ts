import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { connect, createServer, type Server, type TLSSocket } from 'node:tls'
import {
  hostKey,
  type ServerEvent,
  NodeDelegateResult,
  NodeGrant,
  NodeOperation,
  NodeProgress,
  NodeSnapshot,
  TaskSyncDeltaSchema,
  type NodeAddress,
  type NodeStatus
} from '@harbor/contracts'
import { identity, fingerprint } from './identity.js'
import { discover } from './discovery.js'
import { connection, type Link } from './link.js'

interface Peer {
  nodeId: string
  grant: NodeGrant
  name?: string
  alias?: string
  paused?: boolean
  allowWorkbench?: boolean
  syncTasks?: boolean
  target?: NodeAddress
}
interface Browser {
  readonly deviceId?: string
  readonly multiHost?: boolean
  id: string
  sendEvent(event: ServerEvent): boolean
  sendPtyData(sessionId: string, seq: number, fgPgid: number, data: Uint8Array): boolean
}
interface Channel {
  call(input: Extract<NodeOperation, { op: 'workbench' }>): Promise<unknown>
  close(): void
}
interface State {
  defaultHost?: string
  name?: string
  enabled: boolean
  discovery: boolean
  port: number
  peers: Peer[]
}
const hostPattern = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/
const prefix = 'harbors://pair/'
const ttl = 300000

export function createNodes(
  dataDir: string,
  loopback: boolean,
  execute: (input: NodeOperation, caller?: { readonly nodeId: string; readonly name?: string }) => Promise<unknown>,
  changed: (host?: string, topic?: 'tasks' | 'settings' | 'catalog') => void,
  openWorkbench: (nodeId: string, send: (data: unknown) => void, viaPhone: boolean) => Channel,
  getLocalTaskCount?: () => number
) {
  const dir = join(dataDir, 'nodes')
  const path = join(dir, 'state.json')
  let state: State = { enabled: false, discovery: false, port: 0, peers: [] }
  let unavailable = false
  let keys: ReturnType<typeof identity> | undefined
  let server: Server | undefined
  let dns: ReturnType<typeof discover> | undefined
  let invite: { token: string; expires: number } | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  // Keep only the offline identities this phone connection already saw while authorized.
  const visiblePeers = new Map<string, Set<string>>()
  const browsers = new Map<string, Map<string, Browser>>()
  const links = new Map<string, Link>()
  const clockDrifts = new Map<string, number>()
  const dialing = new Set<string>()
  const sockets = new Set<TLSSocket>()
  const peer = (id: unknown) => state.peers.find((p) => p.nodeId === id)

  const deviceName = () =>
    state.name ||
    hostname()
      .replace(/\.local$/, '')
      .slice(0, 48)
  function permissions(p?: Peer) {
    const allow = p?.allowWorkbench === true
    return {
      name: deviceName(),
      pairingVersion: 2,
      grant: 'none',
      workbench: allow,
      syncTasks: allow && p?.syncTasks === true
    }
  }
  function save() {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(path + '.tmp', JSON.stringify(state), { mode: 0o600 })
    renameSync(path + '.tmp', path)
    changed()
  }
  function hosts() {
    if (loopback) return ['127.0.0.1']
    return Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .filter((i) => i.family === 'IPv4' && !i.internal)
      .map((i) => i.address)
      .filter((ip) =>
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)
      )
  }
  function status(): NodeStatus {
    return {
      pairingVersion: 2,
      defaultHost: state.defaultHost,
      name: deviceName(),
      enabled: !!server,
      nodeId: keys?.nodeId ?? '',
      discovery: !!dns,
      port: state.port,
      ...(getLocalTaskCount ? { localTaskCount: getLocalTaskCount() } : {}),
      hosts: hosts(),
      nearby: dns?.list() ?? [],
      peers: state.peers.map(({ nodeId, target, name, alias, paused, allowWorkbench, syncTasks }) => ({
        name,
        alias,
        paused: !!paused,
        allowWorkbench: allowWorkbench === true,
        workbench: links.get(nodeId)?.workbench === true,
        syncTasks: allowWorkbench === true && syncTasks === true,
        peerSyncTasks: links.get(nodeId)?.syncTasks === true,
        ...(clockDrifts.get(nodeId) ? { syncClockDriftMs: clockDrifts.get(nodeId) } : {}),
        supportsControl: links.get(nodeId)?.supportsControl === true,
        nodeId,
        online: links.has(nodeId),
        address: target && target.host + ':' + target.port
      }))
    }
  }
  function attach(socket: TLSSocket, pin: string, target?: NodeAddress, token?: string, paired?: () => void) {
    sockets.add(socket)
    let owner: Peer | undefined
    const channels = new Map<string, Channel>()
    const link = connection(socket, pin, {
      changed(topic) {
        if (owner && links.get(owner.nodeId) === link && !link.workbench) browsers.delete(owner.nodeId)
        if (owner && links.get(owner.nodeId) === link && link.name && link.name !== owner.name) {
          owner.name = link.name
          return save()
        }
        changed(owner?.nodeId, topic)
      },
      release(id) {
        for (const [key, channel] of channels)
          if (!id || id === key) {
            channels.delete(key)
            channel.close()
          }
      },
      stream(id, data) {
        if (!owner || links.get(owner.nodeId) !== link || !data || typeof data !== 'object') return
        const browser = browsers.get(owner.nodeId)?.get(id)
        if (!browser) return
        const host = owner.nodeId
        const packet = data as { kind: string; sessionId: string; data: string; seq: number; fgPgid: number }
        if (packet.kind === 'pty') {
          if (
            typeof packet.sessionId === 'string' &&
            typeof packet.data === 'string' &&
            Number.isSafeInteger(packet.seq) &&
            Number.isInteger(packet.fgPgid)
          )
            browser.sendPtyData(
              hostKey(host, packet.sessionId),
              packet.seq,
              packet.fgPgid,
              Buffer.from(packet.data, 'base64')
            )
          return
        }
        const event = data as ServerEvent
        if (event.kind === 'quota') {
          if (!event.payload || event.payload.type !== 'quota.updated' || !event.payload.snapshot) return
          browser.sendEvent({
            kind: 'quota',
            payload: { ...event.payload, hostId: host }
          })
          return
        }
        if (event.kind !== 'agent' && event.kind !== 'agent.historyGap' && event.kind !== 'terminal') return
        if (!event.payload || typeof event.payload.sessionId !== 'string' || !event.payload.sessionId) return
        const sessionId = hostKey(host, event.payload.sessionId)
        if (event.kind === 'agent') {
          if (typeof event.payload.workspaceId !== 'string' || !event.payload.event) return
          browser.sendEvent({
            kind: event.kind,
            payload: { ...event.payload, sessionId, workspaceId: hostKey(host, event.payload.workspaceId) }
          })
        } else if (event.kind === 'terminal')
          browser.sendEvent({ kind: event.kind, payload: { ...event.payload, sessionId } })
        else browser.sendEvent({ kind: event.kind, payload: { ...event.payload, sessionId } })
      },
      hello(nodeId, message, active) {
        if (!server || nodeId === keys?.nodeId || links.has(nodeId) || (target && nodeId !== target.nodeId))
          throw Error()
        let record = peer(nodeId)
        if ((token || message.token !== undefined) && !active.supportsControl) throw Error()
        if (!target && message.token !== undefined) {
          if (!invite || invite.expires <= Date.now() || invite.token !== message.token) throw Error()
          invite = undefined
        }
        if (target ? token : message.token !== undefined) {
          record = { nodeId, grant: 'none', target }
          state.peers = state.peers.filter((p) => p.nodeId !== nodeId).concat(record)
          save()
        } else {
          if (!record || record.paused || !!record.target !== !!target) throw Error()
          if (target && target !== record.target) {
            record.target = target
            save()
          }
        }
        if (active.name && active.name !== record.name) {
          record.name = active.name
          save()
        }
        owner = record
        links.set(nodeId, active)
        if (!target) active.send({ type: 'hello', ...permissions(owner) })
        paired?.()
        changed()
      },
      async execute(input) {
        if (!owner || links.get(owner.nodeId) !== link || !link.supportsControl || !owner.allowWorkbench)
          throw Error('未授权工作台控制')
        if (input.op === 'taskSync' && !(owner.syncTasks === true && link.syncTasks === true))
          throw Error('未开启任务账本共享')
        if (input.op === 'workbench') {
          if (input.method === 'device.rename') {
            if (input.viaPhone) throw Error('仅限已授权的电脑')
            await manage({ action: 'rename', name: input.params?.name })
            return { result: true }
          }
          const { channel: id } = input
          if (!id) throw Error()
          let channel = channels.get(id)
          if (!channel) {
            if (channels.size >= 64) throw Error()
            channel = openWorkbench(
              owner.nodeId,
              (data) => {
                if (
                  owner &&
                  permissions(owner).workbench &&
                  links.get(owner.nodeId) === link &&
                  channels.get(id) === channel
                )
                  link.send({ type: 'stream', channel: id, data })
              },
              input.viaPhone === true
            )
            channels.set(id, channel)
          }
          const result = await channel.call(input)
          if (channels.get(id) !== channel || links.get(owner.nodeId) !== link) throw Error('连接已断开')
          return result
        }
        const result = await execute(input, { nodeId: owner.nodeId, name: owner.alias || owner.name })
        if (!owner.allowWorkbench || links.get(owner.nodeId) !== link) throw Error('连接已断开')
        return result
      },
      closed(active) {
        sockets.delete(socket)
        if (owner && links.get(owner.nodeId) === active) {
          browsers.delete(owner.nodeId)
          links.delete(owner.nodeId)
          changed()
        }
      }
    })
    if (target) link.send({ type: 'hello', token, ...permissions(token ? undefined : peer(target.nodeId)) })
  }
  function dial(target: NodeAddress, token?: string) {
    const { nodeId, host, port } = target
    if (
      !keys ||
      !server ||
      links.has(nodeId) ||
      dialing.has(nodeId) ||
      nodeId === keys.nodeId ||
      (loopback && host !== '127.0.0.1')
    )
      throw Error('节点已连接、正在连接或地址无效')
    dialing.add(nodeId)
    const credentials = keys
    return new Promise<void>((resolve, reject) => {
      // Both endpoints pin the TLS leaf certificate. No application bytes before the pin matches.
      const socket = connect({ ...credentials, host, port, minVersion: 'TLSv1.3', rejectUnauthorized: false })
      sockets.add(socket)
      const timeout = setTimeout(() => socket.destroy(), 6000)
      const done = () => {
        clearTimeout(timeout)
        dialing.delete(nodeId)
      }
      socket.once('error', () => socket.destroy())
      socket.once('close', () => {
        sockets.delete(socket)
        if (!settled) {
          done()
          reject(Error('连接失败，请核对节点身份、地址和邀请有效期'))
        }
      })
      let settled = false
      socket.once('secureConnect', () => {
        const cert = socket.getPeerX509Certificate()
        if (!cert || fingerprint(cert) !== nodeId || !server || (!token && !peer(nodeId)))
          return socket.destroy()
        attach(socket, nodeId, target, token, () => {
          settled = true
          done()
          resolve()
        })
      })
    })
  }
  async function reconnect() {
    for (const p of state.peers) {
      if (p.paused || !p.target || links.has(p.nodeId) || dialing.has(p.nodeId)) continue
      const target = p.target
      void dial(target).catch(() => {
        const nearby = dns
          ?.list()
          .find((a) => a.nodeId === p.nodeId && (a.host !== target.host || a.port !== target.port))
        if (nearby && peer(p.nodeId) === p && !links.has(p.nodeId) && !dialing.has(p.nodeId))
          void dial(nearby).catch(() => {})
      })
    }
  }
  function discovery() {
    dns?.close()
    dns = state.discovery && keys ? discover(keys.nodeId, state.port, loopback, hosts, changed) : undefined
  }
  async function start() {
    if (server) return
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    keys = identity(dir)
    const listener = createServer(
      {
        ...keys,
        minVersion: 'TLSv1.3',
        requestCert: true,
        rejectUnauthorized: false,
        handshakeTimeout: 5000
      },
      (socket) => {
        const cert = socket.getPeerX509Certificate()
        if (server !== listener || !cert) return socket.destroy()
        attach(socket, fingerprint(cert))
      }
    )
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(state.port, loopback ? '127.0.0.1' : '0.0.0.0', () => resolve())
    })
    const addr = listener.address()
    if (!addr || typeof addr === 'string') throw Error('监听失败')
    server = listener
    state.port = addr.port
    state.enabled = true
    save()
    discovery()
    timer = setInterval(reconnect, 3000)
    await reconnect()
  }
  function close() {
    clearInterval(timer)
    invite = undefined
    dns?.close()
    dns = undefined
    server?.close()
    server = undefined
    browsers.clear()
    links.clear()
    for (const socket of sockets) socket.destroy()
  }
  async function manage(p: Record<string, unknown>) {
    if (p.action === 'defaultHost') {
      if (typeof p.nodeId !== 'string' || (p.nodeId && !links.get(p.nodeId)?.workbench))
        throw Error('主机未连接')
      state.defaultHost = p.nodeId
      save()
      return status()
    }
    if (p.action === 'rename') {
      if (
        typeof p.name !== 'string' ||
        !p.name.trim() ||
        p.name.trim().length > 48 ||
        /[\p{Cc}\p{Cf}]/u.test(p.name)
      )
        throw Error('请输入 1 至 48 个字符的设备名称')
      state.name = p.name.trim()
      save()
      for (const [id, link] of links) link.send({ type: 'changed', ...permissions(peer(id)) })
      return status()
    }
    if (p.action === 'enable') {
      await start()
      return status()
    }
    if (!server || !keys) throw Error('请先开启节点互联')
    if (p.action === 'disable') {
      close()
      state.enabled = false
    } else if (p.action === 'discover') {
      state.discovery = p.enabled === true
      discovery()
    } else if (p.action === 'invite') {
      const host = p.host
      if (typeof host !== 'string' || !hostPattern.test(host)) throw Error('请输入 IP 或主机名')
      invite = { token: randomBytes(32).toString('hex'), expires: Date.now() + ttl }
      return prefix + [keys.nodeId, host, state.port, invite.token].join('/')
    } else if (p.action === 'pair') {
      if (typeof p.link !== 'string' || !p.link.startsWith(prefix) || p.link.length > 512)
        throw Error('邀请无效')
      const [nodeId, host, rawPort, token, extra] = p.link.slice(prefix.length).split('/')
      const port = Number(rawPort)
      if (
        !nodeId ||
        !/^[a-f0-9]{64}$/.test(nodeId) ||
        !host ||
        !hostPattern.test(host) ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        extra !== undefined ||
        !token ||
        !/^[a-f0-9]{64}$/.test(token)
      )
        throw Error('邀请无效')
      const nearby = dns?.list().find((a) => a.nodeId === p.nearby)
      if (p.nearby !== undefined && (!nearby || nearby.nodeId !== nodeId)) throw Error('附近节点身份不匹配')
      await dial(nearby ?? { nodeId, host, port }, token)
      return status()
    } else {
      const record = peer(p.nodeId)
      if (!record) throw Error('未知节点')
      const active = links.get(record.nodeId)
      if (p.action === 'pause' && typeof p.paused === 'boolean') {
        record.paused = p.paused
        if (record.paused) {
          links.delete(record.nodeId)
          browsers.delete(record.nodeId)
          active?.close()
        } else void reconnect()
      } else if (p.action === 'authorize' || p.action === 'deauthorize') {
        const allow = p.action === 'authorize'
        if (allow && (!active?.supportsControl || record.paused)) throw Error('请确认两台设备均已更新并在线')
        // Persist the decision before disclosing any resources to the peer.
        const previous = { ...record }
        record.grant = allow ? 'write' : 'none'
        record.allowWorkbench = allow
        if (!allow) record.syncTasks = false
        try {
          save()
        } catch (error) {
          Object.assign(record, previous)
          throw error
        }
        if (!allow) {
          clockDrifts.delete(record.nodeId)
          active?.release()
        }
        active?.send({ type: 'changed', ...permissions(record) })
      } else if (p.action === 'syncTasks' && typeof p.enabled === 'boolean') {
        const enable = p.enabled
        if (enable && (!record.allowWorkbench || !active?.supportsControl || record.paused)) {
          throw Error('请先开启工作台互控并确保两台设备均在线')
        }
        const previous = { ...record }
        record.syncTasks = enable
        try {
          save()
        } catch (error) {
          Object.assign(record, previous)
          throw error
        }
        if (!enable) clockDrifts.delete(record.nodeId)
        active?.send({ type: 'changed', topic: 'tasks', ...permissions(record) })
        console.info('[nodes]', record.nodeId.slice(0, 12), 'syncTasks', enable)
        return status()
      } else if (p.action === 'revoke') {
        browsers.delete(record.nodeId)
        clockDrifts.delete(record.nodeId)
        if (state.defaultHost === record.nodeId) state.defaultHost = ''
        state.peers = state.peers.filter((item) => item !== record)
        links.delete(record.nodeId)
        active?.close()
      } else throw Error('未知操作')
      if (['authorize', 'deauthorize', 'revoke', 'pause'].includes(p.action as string)) {
        console.info('[nodes]', record.nodeId.slice(0, 12), p.action, p.paused ?? '')
      }
      if (p.action === 'authorize' || p.action === 'deauthorize') return status()
    }
    save()
    return status()
  }
  let managing = false
  return {
    async restore() {
      if (!existsSync(path)) return
      // A damaged optional node store must not prevent local work or be overwritten.
      unavailable = true
      const saved: State = JSON.parse(readFileSync(path, 'utf8'))
      if (
        !Array.isArray(saved.peers) ||
        typeof saved.enabled !== 'boolean' ||
        !saved.peers.every((p) => typeof p.nodeId === 'string' && NodeGrant.safeParse(p.grant).success)
      )
        throw Error('节点配置损坏')
      // Legacy read/write and shared-project grants never imply command execution.
      saved.peers = saved.peers.map(({ nodeId, name, alias, target, paused, grant, allowWorkbench, syncTasks }) => {
        const allowed = grant === 'write' && allowWorkbench === true
        return {
          nodeId,
          name,
          alias,
          target,
          paused,
          grant: allowed ? 'write' : 'none',
          allowWorkbench: allowed,
          syncTasks: allowed && syncTasks === true
        }
      })
      state = saved
      unavailable = false
      if (state.enabled) await start()
    },
    close,
    nodeId: () => keys?.nodeId ?? '',
    connected: () => links.size > 0,
    isLedgerPeer: (nodeId: string) => {
      const p = peer(nodeId)
      const active = links.get(nodeId)
      return Boolean(p && !p.paused && p.allowWorkbench && p.syncTasks && active?.workbench && active?.syncTasks)
    },
    ledgerPeers: () =>
      state.peers
        .filter((p) => {
          const active = links.get(p.nodeId)
          return !p.paused && p.allowWorkbench && p.syncTasks && active?.workbench && active?.syncTasks
        })
        .map((p) => ({ nodeId: p.nodeId, name: p.alias || p.name || p.nodeId.slice(0, 8) })),
    setClockDrift: (nodeId: string, driftMs?: number) => {
      if (driftMs && driftMs > 0) clockDrifts.set(nodeId, driftMs)
      else clockDrifts.delete(nodeId)
    },
    clockDrifts: () =>
      [...clockDrifts.entries()].map(([peerNodeId, driftMs]) => ({ peerNodeId, driftMs })),
    disableTaskSyncPeer(nodeId: string) {
      const record = peer(nodeId)
      if (!record || !record.syncTasks) return
      record.syncTasks = false
      clockDrifts.delete(nodeId)
      save()
      links.get(nodeId)?.send({ type: 'changed', topic: 'tasks', ...permissions(record) })
    },
    nodeStatus: () => (unavailable ? undefined : status()),
    async callPeer(nodeId: string, rawInput: NodeOperation) {
      if (unavailable || !server) throw Error('节点不可用')
      const input = NodeOperation.parse(rawInput)
      if (nodeId === keys?.nodeId) {
        return execute(input, { nodeId, name: state.name })
      }
      const active = links.get(nodeId)
      if (!active) throw Error('节点离线')
      if (!active.workbench) throw Error('请在对方设备上确认连接')
      if (input.op === 'taskSync' && !(peer(nodeId)?.syncTasks === true && active.syncTasks === true)) {
        throw Error('未开启任务账本共享')
      }
      const result = await active.call(input)
      if (links.get(nodeId) !== active || !active.workbench) throw Error('访问权限已变化')
      if (input.op === 'list') return NodeSnapshot.parse(result)
      if (input.op === 'progress') return NodeProgress.parse(result)
      if (input.op === 'delegate') return NodeDelegateResult.parse(result)
      if (input.op === 'taskSync') return TaskSyncDeltaSchema.parse(result)
      return result
    },
    publish(topic: 'tasks' | 'settings' | 'catalog') {
      for (const p of state.peers) {
        if (!p.allowWorkbench) continue
        if (topic === 'tasks' && !(p.syncTasks && links.get(p.nodeId)?.syncTasks)) continue
        links.get(p.nodeId)?.send({ type: 'changed', topic, ...permissions(p) })
      }
    },
    disconnect(id: string) {
      visiblePeers.delete(id)
      for (const [nodeId, clients] of browsers)
        if (clients.delete(id)) links.get(nodeId)?.send({ type: 'release', channel: id })
    },
    async request(method: string, p: Record<string, unknown>, conn: Browser) {
      if (unavailable) throw Error('节点配置不可用，请检查 data/nodes/state.json')
      if (conn.deviceId && (!conn.multiHost || method === 'node.manage')) throw Error('仅限本机')
      if (method === 'node.status') {
        const current = status()
        if (!conn.deviceId) return current
        const seen = visiblePeers.get(conn.id)
        const peers = current.peers.filter(p => !p.paused && (p.workbench || (!p.online && seen?.has(p.nodeId))))
        visiblePeers.set(conn.id, new Set(peers.map(p => p.nodeId)))
        return {
          ...current,
          hosts: [],
          nearby: [],
          port: 0,
          discovery: false,
          peers: peers
            .map(({ nodeId, name, online, supportsControl, workbench }) => ({
              nodeId,
              name,
              online,
              supportsControl,
              workbench
            }))
        }
      }
      if (method === 'node.manage') {
        if (managing) throw Error('正在管理节点')
        managing = true
        try {
          return await manage(p)
        } finally {
          managing = false
        }
      }
      if (method !== 'node.call' || !server || typeof p.nodeId !== 'string') throw Error('节点不可用')
      const input = NodeOperation.parse(p.input)
      if (
        conn.deviceId &&
        (input.op !== 'workbench' || input.method === 'device.rename' || p.nodeId === keys?.nodeId)
      )
        throw Error('仅允许访问远程工作台')
      if (p.nodeId === keys?.nodeId) return execute(input)
      const active = links.get(p.nodeId)
      if (!active) throw Error('节点离线')
      if (!active.workbench) throw Error('请在对方设备上确认连接')
      if (input.op === 'workbench') {
        let clients = browsers.get(p.nodeId)
        if (!clients) browsers.set(p.nodeId, (clients = new Map()))
        clients.set(conn.id, conn)
        const result = await active.call({
          ...input,
          channel: conn.id,
          viaPhone: conn.deviceId ? true : undefined
        })
        if (links.get(p.nodeId) !== active || !active.workbench) throw Error('访问权限已变化')
        return result
      }
      const result = await active.call(input)
      if (links.get(p.nodeId) !== active || !active.workbench) throw Error('访问权限已变化')
      if (input.op === 'list') return NodeSnapshot.parse(result)
      if (input.op === 'progress') return NodeProgress.parse(result)
      if (input.op === 'delegate') return NodeDelegateResult.parse(result)
      return true
    }
  }
}
