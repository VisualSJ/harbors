import type { ServerEvent } from '@harbor/contracts'
import { describe, expect, it } from 'vitest'
import { createTerminalControl } from '../../../../server/rpc-dispatcher/internal/terminal-control.js'

function peer(deviceId?: string) {
  const events: ServerEvent[] = []
  return {
    deviceId, events,
    sendEvent(event: ServerEvent) {
      events.push(event)
      return true
    }
  }
}

describe('terminal control per authenticated connection', () => {
  it('lets an attached fully trusted device take control from the previous writer', () => {
    const control = createTerminalControl()
    const phone = { ...peer('phone'), fullTrust: true }
    const tablet = { ...peer('tablet'), fullTrust: true }
    control.attach(phone, 'a')
    expect(control.change(phone, 'a', 'take')).toMatchObject({ value: { writable: true } })
    expect(control.change(tablet, 'a', 'take').ok).toBe(false)
    expect(control.attach(tablet, 'a').writable).toBe(false)
    expect(control.change(tablet, 'a', 'take')).toMatchObject({ value: { writable: true } })
    expect(phone.events.at(-1)).toMatchObject({ payload: { writable: false, remoteControlled: true } })
    expect(control.change(phone, 'a', 'release').ok).toBe(false)
    expect(control.canWrite(tablet, 'a')).toBe(true)
  })

  it('grants one attached phone, rejects competing tabs, and lets the computer reclaim', () => {
    const control = createTerminalControl()
    const computer = peer()
    const cli = peer()
    const phone = peer('one')
    const tab = peer('one')
    const other = peer('two')
    expect(control.canWrite(cli, 'a')).toBe(true)
    expect(control.change(phone, 'a', 'take').ok).toBe(false)
    expect(control.attach(computer, 'a').writable).toBe(true)
    const initial = control.attach(phone, 'a')
    expect(initial.writable).toBe(false)
    control.attach(other, 'b')
    expect(control.change(phone, 'a', 'take').ok).toBe(true)
    expect(control.canWrite(phone, 'a')).toBe(true)
    expect(control.canWrite(computer, 'a')).toBe(false)
    expect(control.canWrite(cli, 'a')).toBe(false)
    expect(control.canWrite(computer, 'b')).toBe(true)
    expect(control.attach(tab, 'a')).toMatchObject({ writable: false, remoteControlled: true })
    expect(control.change(tab, 'a', 'take').ok).toBe(false)
    expect(control.change(tab, 'a', 'release').ok).toBe(false)
    expect(control.change(phone, 'a', 'take').ok).toBe(true)
    expect(phone.events).toHaveLength(1)
    expect(computer.events[0]).toMatchObject({ kind: 'terminal', payload: {
      type: 'terminal.control', writable: false, remoteControlled: true, sessionId: 'a'
    } })
    expect(phone.events[0]).toMatchObject({ payload: { writable: true, remoteControlled: true } })
    expect(other.events).toHaveLength(0)
    expect(control.change(computer, 'a', 'take').ok).toBe(true)
    expect(control.canWrite(phone, 'a')).toBe(false)
    expect(control.canWrite(cli, 'a')).toBe(false)
    expect(control.attach(computer, 'a').revision).toBeGreaterThan(initial.revision)
  })

  it('returns control on release or disconnect and never transfers it to another socket', () => {
    const control = createTerminalControl()
    const computer = peer()
    const phone = peer('phone')
    control.attach(computer, 'a')
    control.attach(phone, 'a')
    control.change(phone, 'a', 'take')
    expect(control.change(phone, 'a', 'release')).toMatchObject({ value: { writable: false } })
    expect(control.canWrite(computer, 'a')).toBe(true)
    control.change(phone, 'a', 'take')
    control.detach(phone, 'a')
    expect(computer.events.at(-1)).toMatchObject({ payload: { writable: true, remoteControlled: false } })
    const replacement = peer('phone')
    expect(control.attach(replacement, 'a').writable).toBe(false)
    control.change(replacement, 'a', 'take')
    control.detach(phone, 'a')
    expect(control.canWrite(replacement, 'a')).toBe(true)
    control.clear('a')
    expect(control.canWrite(replacement, 'a')).toBe(false)
    expect(control.change(replacement, 'a', 'take').ok).toBe(false)
  })
})

it('drops terminal state only when the last viewer detaches', () => {
  const control = createTerminalControl()
  const one = peer('one')
  const two = peer('two')
  control.attach(one, 'a')
  control.attach(two, 'a')
  control.detach(one, 'a')
  expect(control.change(two, 'a', 'take').ok).toBe(true)
  control.detach(two, 'a')
  expect(control.canWrite(two, 'a')).toBe(false)
})

it('denies writes without terminalControl capability and revokes active ownership', () => {
  const control = createTerminalControl()
  const computer = peer()
  const restricted = { ...peer('phone-r'), deviceCapabilities: { terminalControl: false } }
  const writer = { ...peer('phone-w'), deviceCapabilities: { terminalControl: true } }
  control.attach(computer, 's')
  control.attach(restricted, 's')
  control.attach(writer, 's')
  expect(control.canWrite(restricted, 's')).toBe(false)
  expect(control.change(writer, 's', 'take').ok).toBe(true)
  expect(control.canWrite(writer, 's')).toBe(true)
  control.revoke(restricted)
  expect(control.canWrite(writer, 's')).toBe(true)
  control.revoke(writer)
  expect(control.canWrite(computer, 's')).toBe(true)
  expect(control.canWrite(writer, 's')).toBe(false)
})

it('keeps a single writer across local tabs, trusted takeover and disconnection', () => {
  const control = createTerminalControl()
  const a = peer()
  const b = peer()
  const phone = { ...peer('phone'), fullTrust: true }
  const writers = () => [a, b, phone].filter(viewer => control.canWrite(viewer, 'term'))
  for (const viewer of [a, b, phone]) control.attach(viewer, 'term')
  expect(writers()).toEqual([a])
  control.change(phone, 'term', 'take')
  expect(writers()).toEqual([phone])
  control.change(b, 'term', 'take')
  expect(writers()).toEqual([b])
  expect(a.events.at(-1)).toMatchObject({ payload: { writable: false, remoteControlled: false } })
  control.detach(b, 'term')
  expect(writers()).toEqual([a])
})
