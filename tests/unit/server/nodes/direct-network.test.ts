import { expect, it } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import { selectedNetwork } from '../../../../server/nodes/internal/direct-network.js'

it('classifies only the selected physical IPv6 subnet and keeps ambiguous pairs unknown', () => {
  const local = '2001:db8:42:1::3'
  const info: NetworkInterfaceInfo = {
    address: local, family: 'IPv6', internal: false, netmask: 'ffff:ffff:ffff:ffff::',
    scopeid: 0, mac: '', cidr: local + '/64'
  }
  const remote = '2001:db8:42:1::a'
  expect(selectedNetwork('2001:db8:42:1:0:0:0:3', remote, 'host', false, { en0: [info] }))
    .toEqual({ family: 6, scope: 'lan' })
  expect(selectedNetwork(local, '2001:db8:42:2::3', 'host', false, { en0: [info] })?.scope).toBe('public')
  for (const links of [{ utun1: [info] }, { en0: [info], en1: [info] }, { en0: [{ ...info, cidr: null }] }])
    expect(selectedNetwork(local, remote, 'host', false, links)?.scope).toBe('unknown')
  expect(selectedNetwork(local, remote, 'srflx', false, { en0: [info] })?.scope).toBe('unknown')
  expect(selectedNetwork(local, null, 'host', false)).toBeUndefined()
  expect(selectedNetwork('192.168.1.2', '192.168.1.4', 'host', true)).toEqual({ family: 4, scope: 'lan' })
  expect(selectedNetwork('192.168.1.2', '8.8.8.8', 'host', false)?.scope).toBe('public')
})

it('avoids inferring public routing from unusable or private addresses', () => {
  expect(selectedNetwork('10.0.0.2', '10.0.0.3', 'host', false)?.scope).toBe('unknown')
  expect(selectedNetwork('10.0.0.2', '::1', 'host', false)).toBeUndefined()
  expect(selectedNetwork('x', 'y', 'host', false)).toBeUndefined()
  expect(selectedNetwork('fd00::1', 'fd00::2', 'host', false)?.scope).toBe('unknown')
  expect(selectedNetwork('240e::1', 'fd00::2', 'host', false)?.scope).toBe('unknown')
  const info: NetworkInterfaceInfo = {
    address: '240e::1', family: 'IPv6', internal: false, netmask: 'ffff:ffff:ffff:ffff::',
    scopeid: 0, mac: '', cidr: null
  }
  for (const prefix of ['48', '128', 'bad']) {
    expect(selectedNetwork('240e::1', '240e::2', 'host', false, {
      absent: undefined, en0: [{ ...info, cidr: info.address + '/' + prefix }]
    })?.scope).toBe('unknown')
  }
})
