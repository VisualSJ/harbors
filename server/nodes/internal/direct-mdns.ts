import { createSocket } from 'node:dgram'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { isIPv4 } from 'node:net'

const GROUP = '224.0.0.251'
const PORT = 5353
const LIFETIME = 6000

function numeric(ip: string) {
  return ip.split('.').reduce((value, part) => (value << 8) | Number(part), 0)
}

const physical = /^(?:en\d+|eth\d+|en[opsx][a-z0-9]+|wl[a-z0-9]+|Wi-Fi|Ethernet)(?: \d+)?$/i

// werift may probe every interface, including tunnels. Fail back to passive
// ICE when STUN could send checks over more than one physical network.
export function singleIceNetwork(interfaces = networkInterfaces()) {
  const links = new Set<string>()
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || /^(fe[89ab][a-f0-9]:|169\.254\.)/i.test(entry.address)) continue
      if (!physical.test(name)) return false
      links.add(name)
    }
  }
  return links.size === 1
}

// Only answer on a single unambiguous physical LAN. Exclude tunnels,
// virtual bridges, loopback, public and link-local addresses.
export function localIceEndpoint(sdp: string, interfaces = networkInterfaces()) {
  const eligible: { address: string; mask: number; port: number }[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!physical.test(name)) continue
    for (const info of entries ?? []) {
      if (!eligibleAddress(info)) continue
      for (const line of sdp.split(/\r?\n/)) {
        const match = /^a=candidate:\S+ 1 udp \d+ (\S+) (\d{1,5}) typ host(?: |$)/i.exec(line)
        if (match?.[1] !== info.address) continue
        const port = Number(match[2])
        if (port >= 1024 && port <= 65535)
          eligible.push({ address: info.address, mask: numeric(info.netmask), port })
      }
    }
  }
  return eligible.length === 1 ? eligible[0] : undefined
}

function eligibleAddress(info: NetworkInterfaceInfo) {
  return (
    info.family === 'IPv4' &&
    !info.internal &&
    isIPv4(info.address) &&
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(info.address) &&
    isIPv4(info.netmask) &&
    numeric(info.netmask) >>> 16 === 65535
  )
}

// A deliberately narrow mDNS subset. No general DNS parser, hostname
// lookup, unsolicited announcement, interface enumeration on the wire or
// response to compressed/foreign questions.
export function localAnswer(name: string, address: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}\.local$/.test(name))
    throw Error('Invalid alias')
  const wire = Buffer.from('\x24' + name.slice(0, 36) + '\x05local\x00', 'ascii')
  const answer = Buffer.concat([
    Buffer.from([0, 0, 132, 0, 0, 0, 0, 1, 0, 0, 0, 0]),
    wire,
    Buffer.from([0, 1, 128, 1, 0, 0, 0, 5, 0, 4, ...address.split('.').map(Number)])
  ])
  return (query: Buffer) => {
    const end = 12 + wire.length
    if (
      query.length < end + 4 ||
      query.length > 1500 ||
      query.readUInt32BE(0) !== 0 ||
      !query.readUInt16BE(4) ||
      !query.subarray(12, end).equals(wire)
    )
      return
    const type = query.readUInt16BE(end)
    if ((type === 1 || type === 255) && (query.readUInt16BE(end + 2) & 0x7fff) === 1) return answer
  }
}

export function listenLocal(sdp: string, name: string, current: () => boolean) {
  const endpoint = localIceEndpoint(sdp)
  if (!endpoint || !current()) return
  const { address, mask, port } = endpoint
  const answer = localAnswer(name, address)
  const socket = createSocket({ type: 'udp4', reuseAddr: true })
  let closed = false
  let remaining = 3
  let next = 0
  const timer = setTimeout(close, LIFETIME)
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    try {
      socket.close()
    } catch {
      /* Not bound. */
    }
  }
  socket.on('error', close)
  socket.on('message', (query, source) => {
    if (
      closed ||
      source.port !== PORT ||
      (numeric(source.address) & mask) !== (numeric(address) & mask) ||
      !remaining ||
      Date.now() < next
    )
      return
    const response = answer(query)
    if (!response) return
    try {
      if (!current()) return close()
      remaining--
      next = Date.now() + 250
      socket.send(response, PORT, GROUP, (error) => {
        if (error) close()
      })
    } catch {
      close()
    }
  })
  try {
    socket.bind(PORT, '0.0.0.0', () => {
      try {
        if (closed || !current()) return close()
        socket.addMembership(GROUP, address)
        socket.setMulticastInterface(address)
        socket.setMulticastTTL(1)
      } catch {
        close()
      }
    })
  } catch {
    close()
    return
  }
  return {
    close,
    sawQuery: () => remaining < 3,
    candidate: 'a=candidate:5 1 udp 2130706431 ' + name + ' ' + port + ' typ host',
    matchesPair(local: string | null, localPort: number | null, remote: string | null) {
      return local === address && localPort === port && !!remote && isIPv4(remote) &&
        (numeric(remote) & mask) === (numeric(address) & mask)
    }
  }
}
