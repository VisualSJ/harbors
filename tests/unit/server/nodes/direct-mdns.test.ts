import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { directLocalName } from '@harbor/contracts'
import {
  listenLocal,
  localAnswer,
  localIceEndpoint,
  singleIceNetwork
} from '../../../../server/nodes/internal/direct-mdns.js'
import { createSocket } from 'node:dgram'
import type { NetworkInterfaceInfo } from 'node:os'

const address = '192.168.42.9'
const alias = directLocalName('b'.repeat(32))
const sdp = 'a=candidate:abc 1 udp 1234 ' + address + ' 56789 typ host generation 0'
const info: NetworkInterfaceInfo = {
  family: 'IPv4',
  address,
  internal: false,
  mac: '',
  netmask: '255.255.255.0',
  cidr: null
}

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  networkInterfaces: () => ({ en0: [info] })
}))
vi.mock('node:dgram', () => ({ createSocket: vi.fn() }))
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

function question(name = alias) {
  return Buffer.concat([
    Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 36]),
    Buffer.from(name.slice(0, 36) + '\x05local\0'),
    Buffer.from([0, 1, 0, 1])
  ])
}

it('requires one matching LAN interface and an actual UDP host candidate', () => {
  expect(localIceEndpoint(sdp)?.port).toBe(56789)
  for (const other of ['utun0', 'docker0', 'lo0', 'bridge0', 'wg0', 'tailscale0']) {
    expect(localIceEndpoint(sdp, { [other]: [info] })).toBeUndefined()
  }
  expect(localIceEndpoint(sdp, { en0: [info], en1: [info] })).toBeUndefined()
  expect(localIceEndpoint(sdp.replace('udp', 'tcp'))).toBeUndefined()
  expect(localIceEndpoint(sdp.replace('host', 'srflx'))).toBeUndefined()
  for (const ip of ['169.254.10.1', '127.0.0.1', '8.8.8.8', '100.64.1.1']) {
    expect(localIceEndpoint(sdp.replace(address, ip), { en0: [{ ...info, address: ip }] })).toBeUndefined()
  }
})

it('responds only to the exact transient name and A/ANY queries', () => {
  const answer = localAnswer(alias, address)
  const reply = answer(question())!
  expect(reply.subarray(-4)).toEqual(Buffer.from([192, 168, 42, 9]))
  expect(reply.readUInt32BE(reply.length - 10)).toBe(5)
  expect(answer(reply)).toBeUndefined()
  expect(answer(question(directLocalName('c'.repeat(32))))).toBeUndefined()
  expect(answer(question().subarray(0, 20))).toBeUndefined()
  const query = question()
  query.writeUInt16BE(28, query.length - 4)
  expect(answer(query)).toBeUndefined()
  query.writeUInt16BE(255, query.length - 4)
  expect(answer(query)).toBeDefined()
  expect(() => localAnswer('fixed.local', address)).toThrow()
})

it('does not announce, limits replies to the subnet and expires or closes on cancellation', () => {
  vi.useFakeTimers()
  const socket = Object.assign(new EventEmitter(), {
    bind: (_port: number, _ip: string, ready: () => void) => ready(),
    addMembership: vi.fn(),
    setMulticastInterface: vi.fn(),
    setMulticastTTL: vi.fn(),
    send: vi.fn(),
    close: vi.fn()
  })
  vi.mocked(createSocket).mockReturnValue(socket as unknown as ReturnType<typeof createSocket>)
  let live = false
  expect(listenLocal(sdp, alias, () => live)).toBeUndefined()
  expect(createSocket).not.toHaveBeenCalled()
  live = true
  const listener = listenLocal(sdp, alias, () => live)!
  expect(listener.candidate).not.toContain(address)
  expect(listener.matchesPair(address, 56789, '192.168.42.21')).toBe(true)
  expect(listener.matchesPair('192.168.42.8', 56789, '192.168.42.21')).toBe(false)
  expect(listener.matchesPair(address, 12345, '192.168.42.21')).toBe(false)
  for (const remote of [null, 'hidden.local', '192.168.20.10', '203.0.113.1']) {
    expect(listener.matchesPair(address, 56789, remote)).toBe(false)
  }
  expect(socket.setMulticastInterface).toHaveBeenCalledWith(address)
  expect(socket.setMulticastTTL).toHaveBeenCalledWith(1)
  const send = (ip = address) => socket.emit('message', question(), { address: ip, port: 5353 })
  send('192.168.20.10')
  expect(socket.send).not.toHaveBeenCalled()
  for (let i = 0; i < 6; i++) {
    send()
    vi.advanceTimersByTime(300)
  }
  expect(listener.sawQuery()).toBe(true)
  expect(socket.send).toHaveBeenCalledTimes(3)
  vi.advanceTimersByTime(6000)
  listener.close()
  expect(socket.close).toHaveBeenCalledTimes(1)
  listenLocal(sdp, alias, () => live)
  live = false
  send()
  expect(socket.close).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('skips active host probing with multiple links, VPN or unknown network provenance', () => {
  expect(singleIceNetwork({ en0: [info] })).toBe(true)
  expect(singleIceNetwork({ en0: [info], utun2: [info] })).toBe(false)
  expect(singleIceNetwork({ en0: [info], en1: [info] })).toBe(false)
  expect(singleIceNetwork({ wg0: [info] })).toBe(false)
  expect(singleIceNetwork({})).toBe(false)
})

it('ignores inactive interfaces, unavailable interface data and invalid endpoint ports', () => {
  expect(singleIceNetwork()).toBe(true)
  expect(
    singleIceNetwork({
      en0: undefined,
      en1: [{ ...info, internal: true }],
      utun2: [{ ...info, address: '169.254.1.2' }]
    })
  ).toBe(false)
  expect(localIceEndpoint(sdp, { en0: undefined })).toBeUndefined()
  for (const port of ['53', '65536']) expect(localIceEndpoint(sdp.replace('56789', port))).toBeUndefined()
})

it('closes the responder exactly once across bind, membership, send and cancellation failures', () => {
  vi.useFakeTimers()
  for (const failure of ['bind', 'cancel', 'membership', 'send', 'callback', 'success']) {
    let active = true
    const socket = Object.assign(new EventEmitter(), {
      bind: (_port: number, _ip: string, ready: () => void) => {
        if (failure === 'bind') throw Error('unavailable')
        if (failure === 'cancel') active = false
        ready()
      },
      addMembership: vi.fn(() => {
        if (failure === 'membership') throw Error('unsupported')
      }),
      setMulticastInterface: vi.fn(),
      setMulticastTTL: vi.fn(),
      send: vi.fn((_data: Buffer, _port: number, _ip: string, done: (error?: Error) => void) => {
        if (failure === 'send') throw Error('closed')
        done(failure === 'callback' ? Error('disconnected') : undefined)
      }),
      close: vi.fn(() => {
        if (failure === 'bind') throw Error('not bound')
      })
    })
    vi.mocked(createSocket).mockReturnValue(socket as unknown as ReturnType<typeof createSocket>)
    const listener = listenLocal(sdp, alias, () => active)
    if (failure === 'bind') expect(listener).toBeUndefined()
    const from = { address, port: 5353 }
    socket.emit('message', question(directLocalName('a'.repeat(32))), from)
    expect(socket.send).not.toHaveBeenCalled()
    socket.emit('message', question(), from)
    expect(socket.send).toHaveBeenCalledTimes(['send', 'callback', 'success'].includes(failure) ? 1 : 0)
    expect(socket.close).toHaveBeenCalledTimes(failure === 'success' ? 0 : 1)
    listener?.close()
    expect(socket.close).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  }
})
