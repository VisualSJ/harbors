import { expect, it } from 'vitest'
import { connected, connectionLabel } from '../internal/Nodes.js'

const peer = { nodeId: 'host', online: true, supportsControl: true, workbench: false }
it('only aggregates hosts which explicitly granted this console control', () => {
  expect(connected(peer)).toBe(false)
  expect(connected({ ...peer, allowWorkbench: true })).toBe(false)
  const allowed = { ...peer, workbench: true }
  expect(connected(allowed)).toBe(true)
  expect(connected({ ...allowed, online: false })).toBe(false)
  expect(connected({ ...allowed, paused: true })).toBe(false)
  expect(connected({ ...allowed, supportsControl: false })).toBe(false)
})

it('distinguishes who should confirm a pairing and when the peer needs an update', () => {
  expect(connectionLabel(peer)).toBe('待本机确认')
  expect(connectionLabel({ ...peer, address: 'example:100' })).toBe('待对方确认')
  expect(connectionLabel({ ...peer, supportsControl: false })).toBe('需更新')
  expect(connectionLabel({ ...peer, workbench: true })).toBe('已连接')
})
