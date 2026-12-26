import type { ServerEvent } from '@harbor/contracts'
import { describe, expect, it } from 'vitest'
import { createTerminalControl } from '../../../../server/rpc-dispatcher/internal/terminal-control.js'

function peer(deviceId?: string) {
  const events: ServerEvent[] = []
  return {
    deviceId,
    events,
    sendEvent(event: ServerEvent) {
      events.push(event)
      return true
    }
  }
}

describe('terminal control per authenticated connection', () => {
  it('lets any attached paired personal device take control from the previous writer', () => {
    const control = createTerminalControl()
    const phone = { ...peer('phone'), trusted: true }
    const tablet = { ...peer('tablet'), trusted: true }
    control.attach(phone, 'a')
    expect(control.change(phone, 'a', 'take')).toMatchObject({ value: { writable: true } })
    expect(control.change(tablet, 'a', 'take').ok).toBe(false)
    expect(control.attach(tablet, 'a').writable).toBe(false)
    expect(control.change(tablet, 'a', 'take')).toMatchObject({ value: { writable: true } })
    expect(phone.events.at(-1)).toMatchObject({ payload: { writable: false, remoteControlled: true } })
    expect(control.change(phone, 'a', 'release').ok).toBe(false)
    expect(control.canWrite(tablet, 'a')).toBe(true)
  })

  it('grants one attached phone, enforces attach-before-take and owner-only release across tabs, and lets the computer reclaim', () => {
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
    // Unattached tab cannot take control; after attaching it starts read-only and cannot release phone's lock
    expect(control.change(tab, 'a', 'take').ok).toBe(false)
    expect(control.attach(tab, 'a')).toMatchObject({ writable: false, remoteControlled: true })
    expect(control.change(tab, 'a', 'release').ok).toBe(false)
    // Repeating take on existing controller is a no-op without duplicate event
    expect(control.change(phone, 'a', 'take').ok).toBe(true)
    expect(phone.events).toHaveLength(1)
    expect(computer.events[0]).toMatchObject({
      kind: 'terminal',
      payload: {
        type: 'terminal.control',
        writable: false,
        remoteControlled: true,
        sessionId: 'a'
      }
    })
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
    // Detaching an already-detached viewer or unknown terminal is a safe no-op
    control.detach(phone, 'a')
    control.detach(phone, 'unknown-session')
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

it('denies untrusted connections, treats remote/managed connections as non-local, and revokes active ownership', () => {
  const control = createTerminalControl()
  const computer = peer()
  const untrusted = { ...peer('phone-r'), trusted: false }
  const remoteWithoutDeviceId = { ...peer(), clientKind: 'remote' }
  const managedFlag = { ...peer(), managedAgent: true }
  const managedSess = { ...peer(), managedSessionId: 'sess-1' }
  const writer = { ...peer('phone-w'), trusted: true }

  // Non-local viewers do not auto-claim ownership on attach or write unattached
  expect(control.canWrite(remoteWithoutDeviceId, 'unattached')).toBe(false)
  expect(control.canWrite(managedFlag, 'unattached')).toBe(false)
  expect(control.canWrite(managedSess, 'unattached')).toBe(false)
  expect(control.attach(remoteWithoutDeviceId, 'remote-only').writable).toBe(false)
  expect(control.attach(managedFlag, 'remote-only').writable).toBe(false)
  expect(control.attach(managedSess, 'remote-only').writable).toBe(false)

  // Untrusted connection cannot write or take/release control even after attach
  control.attach(computer, 's')
  control.attach(untrusted, 's')
  control.attach(writer, 's')
  control.attach(peer('other-owner'), 'other-term')
  expect(control.canWrite(untrusted, 's')).toBe(false)
  expect(control.change(untrusted, 's', 'take')).toMatchObject({
    ok: false,
    error: { code: 'UNAUTHORIZED' }
  })
  expect(control.change(writer, 's', 'take').ok).toBe(true)
  expect(control.canWrite(writer, 's')).toBe(true)

  // If writer's live trust flips to false mid-session, canWrite and release immediately reject
  const flipped = { ...peer('phone-flip'), trusted: true as boolean }
  control.attach(flipped, 's')
  expect(control.change(flipped, 's', 'take').ok).toBe(true)
  expect(control.canWrite(flipped, 's')).toBe(true)
  flipped.trusted = false
  expect(control.canWrite(flipped, 's')).toBe(false)
  expect(control.change(flipped, 's', 'release')).toMatchObject({
    ok: false,
    error: { code: 'UNAUTHORIZED' }
  })

  // Revoke transfers ownership back to local computer while leaving unrelated terminals intact
  control.revoke(untrusted)
  expect(control.canWrite(computer, 's')).toBe(false)
  control.revoke(flipped)
  expect(control.canWrite(computer, 's')).toBe(true)
  expect(control.canWrite(writer, 's')).toBe(false)
})

it('keeps a single writer across local tabs, trusted takeover and disconnection', () => {
  const control = createTerminalControl()
  const a = peer()
  const b = peer()
  const phone = { ...peer('phone'), trusted: true }
  const writers = () => [a, b, phone].filter((viewer) => control.canWrite(viewer, 'term'))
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
