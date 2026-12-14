import mdns from 'multicast-dns'
import type { NodeAddress } from '@harbor/contracts'

const service = '_harbors._tcp.local'
const instance = (id: string) => 'Harbors-' + id.slice(0, 16) + '.' + service

export function discover(
  nodeId: string,
  port: number,
  loopback: boolean,
  hosts: () => string[],
  changed: () => void
) {
  const dns = mdns(
    loopback ? { interface: '127.0.0.1', bind: '0.0.0.0', ip: '239.255.42.91', port: 53539 } : {}
  )
  const entries = new Map<string, { address: NodeAddress; expires: number }>()
  const name = instance(nodeId)
  const target = 'harbors-' + nodeId.slice(0, 16) + '.local'
  let available = true
  dns.on('error', () => {
    available = false
    entries.clear()
    changed()
  })
  function announce(ttl: number) {
    if (!available) return
    dns.respond({
      answers: [
        { type: 'PTR', name: service, data: name, ttl },
        { type: 'SRV', name, data: { port, target, priority: 0, weight: 0 }, ttl },
        { type: 'TXT', name, data: [Buffer.from('id=' + nodeId)], ttl },
        ...hosts().map((data) => ({ type: 'A' as const, name: target, data, ttl }))
      ]
    })
  }
  dns.on('query', (packet) => {
    if (packet.questions.some((q) => [service, name, target].includes(q.name))) announce(45)
  })
  dns.on('response', (packet, source) => {
    const records = [...packet.answers, ...packet.additionals]
    for (const record of packet.answers) {
      if (record.type !== 'PTR' || record.name !== service) continue
      const txt = records.find((r) => r.type === 'TXT' && r.name === record.data)
      const srv = records.find((r) => r.type === 'SRV' && r.name === record.data)
      if (txt?.type !== 'TXT' || srv?.type !== 'SRV' || !srv.data.port || !Array.isArray(txt.data)) continue
      const id = /^id=([a-f0-9]{64})$/.exec(String(txt.data[0]))?.[1]
      if (!id || id === nodeId || instance(id) !== record.data) continue
      if (!record.ttl) {
        if (entries.delete(id)) changed()
        continue
      }
      const old = entries.get(id)?.address
      if (!old && entries.size >= 128) continue
      // Only try the sender's address. DNS answers never establish trust.
      const address = { nodeId: id, host: source.address, port: srv.data.port }
      entries.set(id, { address, expires: Date.now() + 45000 })
      if (old?.host !== address.host || old.port !== address.port) changed()
    }
  })
  function refresh() {
    if (!available) return
    for (const [id, entry] of entries) {
      if (entry.expires <= Date.now()) {
        entries.delete(id)
        changed()
      }
    }
    dns.query(service, 'PTR')
  }
  dns.on('ready', () => {
    announce(45)
    refresh()
  })
  const timer = setInterval(refresh, 15000)
  return {
    list: () => [...entries.values()].map((e) => e.address),
    close() {
      clearInterval(timer)
      announce(0)
      dns.destroy()
    }
  }
}
