import { randomUUID } from 'node:crypto'
import type { TLSSocket } from 'node:tls'
import { NodeGrant, NodeOperation, type NodeOperation as Operation } from '@harbor/contracts'

export interface Link {
  access: NodeGrant
  send(message: unknown): void
  call(input: Operation): Promise<unknown>
  close(): void
}

export function connection(
  socket: TLSSocket,
  nodeId: string,
  handlers: {
    hello: (nodeId: string, message: Record<string, unknown>, link: Link) => void
    execute: (input: Operation) => Promise<unknown>
    changed: () => void
    closed: (link: Link) => void
  }
) {
  const pending = new Map<string, (error?: string, value?: unknown) => void>()
  const limit = 4 * 1024 * 1024
  const link: Link = {
    access: 'none',
    close: () => socket.destroy(),
    send(message) {
      const line = JSON.stringify(message) + '\n'
      if (socket.writableLength + Buffer.byteLength(line) > limit) return link.close()
      socket.write(line)
    },
    call(input) {
      const id = randomUUID()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => pending.get(id)?.('节点响应超时，请核实执行结果'), 12000)
        pending.set(id, (error, value) => {
          clearTimeout(timer)
          pending.delete(id)
          if (error) reject(Error(error))
          else resolve(value)
        })
        link.send({ type: 'request', id, input })
      })
    }
  }
  let ready = false
  let alive = true
  const heartbeat = setInterval(() => {
    if (!ready || !alive) return link.close()
    alive = false
    link.send({ type: 'ping' })
  }, 5000)
  socket.on('error', link.close)
  socket.once('close', () => {
    clearInterval(heartbeat)
    for (const finish of pending.values()) finish('连接中断，请核实执行结果')
    handlers.closed(link)
  })
  function receive(msg: Record<string, unknown>) {
    if (!ready) {
      if (msg.type !== 'hello') return link.close()
      link.access = NodeGrant.parse(msg.grant)
      handlers.hello(nodeId, msg, link)
      ready = true
      return
    }
    if (msg.type === 'ping') return link.send({ type: 'pong' })
    if (msg.type === 'pong') {
      alive = true
      return
    }
    if (msg.type === 'changed') {
      link.access = NodeGrant.parse(msg.grant)
      return handlers.changed()
    }
    if (typeof msg.id !== 'string' || msg.id.length > 64) return link.close()
    if (msg.type === 'response') {
      pending.get(msg.id)?.(msg.failed ? '节点拒绝请求，请检查权限和资源状态' : undefined, msg.value)
    } else if (msg.type === 'request') {
      const input = NodeOperation.safeParse(msg.input)
      const reject = () => link.send({ type: 'response', id: msg.id, failed: true })
      if (!input.success) return reject()
      void handlers.execute(input.data).then((value) => {
        link.send({ type: 'response', id: msg.id, value })
      }, reject)
    }
  }
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    buffer += chunk
    try {
      let end
      while (!socket.destroyed && (end = buffer.indexOf('\n')) >= 0) {
        if (end > limit) return link.close()
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        receive(JSON.parse(line))
      }
      if (buffer.length > limit) link.close()
    } catch {
      link.close()
    }
  })
  return link
}
