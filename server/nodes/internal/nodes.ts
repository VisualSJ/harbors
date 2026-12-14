import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { connect, createServer, type Server, type TLSSocket } from 'node:tls'
import {
  NodeGrant,
  NodeOperation,
  NodeProgress,
  NodeSnapshot,
  type NodeAddress,
  type NodeStatus
} from '@harbor/contracts'
import { identity, fingerprint } from './identity.js'
import { discover } from './discovery.js'
import { connection, type Link } from './link.js'

interface Peer {
  nodeId: string
  grant: NodeGrant
  target?: NodeAddress
}
interface State {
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
  execute: (input: NodeOperation) => Promise<unknown>,
  changed: () => void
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
  const links = new Map<string, Link>()
  const dialing = new Set<string>()
  const sockets = new Set<TLSSocket>()
  const peer = (id: unknown) => state.peers.find((p) => p.nodeId === id)

  function save() {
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
      enabled: !!server,
      nodeId: keys?.nodeId ?? '',
      discovery: !!dns,
      port: state.port,
      hosts: hosts(),
      nearby: dns?.list() ?? [],
      peers: state.peers.map(({ nodeId, grant, target }) => ({
        nodeId,
        grant,
        online: links.has(nodeId),
        access: links.get(nodeId)?.access ?? 'none',
        address: target && target.host + ':' + target.port
      }))
    }
  }
  function attach(socket: TLSSocket, pin: string, target?: NodeAddress, token?: string, paired?: () => void) {
    sockets.add(socket)
    let owner: Peer | undefined
    const link = connection(socket, pin, {
      changed,
      hello(nodeId, message, active) {
        if (!server || nodeId === keys?.nodeId || links.has(nodeId) || (target && nodeId !== target.nodeId))
          throw Error()
        let record = peer(nodeId)
        if (!target && message.token !== undefined) {
          if (!invite || invite.expires <= Date.now() || invite.token !== message.token) throw Error()
          invite = undefined
        }
        if (target ? token : message.token !== undefined) {
          record = { nodeId, grant: 'read', target }
          state.peers = state.peers.filter((p) => p.nodeId !== nodeId).concat(record)
          save()
        } else {
          if (!record || !!record.target !== !!target) throw Error()
          if (target && target !== record.target) {
            record.target = target
            save()
          }
        }
        owner = record
        links.set(nodeId, active)
        if (!target) active.send({ type: 'hello', grant: owner.grant })
        paired?.()
        changed()
      },
      async execute(input) {
        if (
          !owner ||
          links.get(owner.nodeId) !== link ||
          owner.grant === 'none' ||
          (owner.grant !== 'write' && !['list', 'progress'].includes(input.op))
        )
          throw Error()
        return execute(input)
      },
      closed(active) {
        sockets.delete(socket)
        if (owner && links.get(owner.nodeId) === active) {
          links.delete(owner.nodeId)
          changed()
        }
      }
    })
    if (target) link.send({ type: 'hello', token, grant: token ? 'read' : peer(target.nodeId)?.grant })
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
        if (!cert || fingerprint(cert) !== nodeId || !server) return socket.destroy()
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
      if (!p.target || links.has(p.nodeId) || dialing.has(p.nodeId)) continue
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
    links.clear()
    for (const socket of sockets) socket.destroy()
  }
  async function manage(p: Record<string, unknown>) {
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
      if (p.action === 'revoke') {
        state.peers = state.peers.filter((item) => item !== record)
        links.delete(record.nodeId)
        active?.close()
      } else if (p.action === 'grant') {
        record.grant = NodeGrant.parse(p.grant)
        active?.send({ type: 'changed', grant: record.grant })
      } else throw Error('未知操作')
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
      state = saved
      unavailable = false
      if (state.enabled) await start()
    },
    close,
    connected: () => links.size > 0,
    publish() {
      for (const p of state.peers) {
        if (p.grant !== 'none') links.get(p.nodeId)?.send({ type: 'changed', grant: p.grant })
      }
    },
    async request(method: string, p: Record<string, unknown>) {
      if (unavailable) throw Error('节点配置不可用，请检查 data/nodes/state.json')
      if (method === 'node.status') return status()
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
      if (p.nodeId === keys?.nodeId) return execute(input)
      const active = links.get(p.nodeId)
      if (!active) throw Error('节点离线')
      const result = await active.call(input)
      if (input.op === 'list') return NodeSnapshot.parse(result)
      if (input.op === 'progress') return NodeProgress.parse(result)
      return true
    }
  }
}
