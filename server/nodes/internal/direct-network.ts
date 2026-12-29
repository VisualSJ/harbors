import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

// Only the selected pair matters. Never infer locality from other advertised addresses.
export function selectedNetwork(
  local: string | null, remote: string | null, type: string | null,
  ipv4Lan: boolean, interfaces = networkInterfaces()
): { family: 4 | 6; scope: 'lan' | 'public' | 'unknown' } | undefined {
  if (!local || !remote) return
  const family = isIP(local)
  if (family !== isIP(remote)) return
  if (family === 4) {
    if (ipv4Lan) return { family, scope: 'lan' }
    const internal = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/
    return { family, scope: internal.test(remote) ? 'unknown' : 'public' }
  }
  if (family !== 6) return
  const unknown = { family, scope: 'unknown' } as const
  if (type !== 'host' || !/^[23]/.test(local) || !/^[23]/.test(remote)) return unknown
  const exact = new BlockList()
  exact.addAddress(local, 'ipv6')
  const matches = Object.entries(interfaces).flatMap(([name, entries]) =>
    (entries ?? []).filter(i => i.family === 'IPv6' && !i.internal && exact.check(i.address, 'ipv6'))
      .map(i => ({ name, cidr: i.cidr })))
  const link = matches[0]
  if (matches.length !== 1 || !link?.cidr || !/^(?:en\d+|eth\d+|en[opsx][a-z0-9]+|wl[a-z0-9]+|Wi-Fi|Ethernet)(?: \d+)?$/i.test(link.name)) return unknown
  const prefix = Number(link.cidr.split('/')[1])
  if (!Number.isInteger(prefix) || prefix < 64 || prefix > 127) return unknown
  const subnet = new BlockList()
  subnet.addSubnet(local, prefix, 'ipv6')
  return { family, scope: subnet.check(remote, 'ipv6') ? 'lan' : 'public' }
}
