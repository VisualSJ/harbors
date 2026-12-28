import { expect, it } from 'vitest'
import { createHarborError, OFFICIAL_HUB_URL, OFFICIAL_HUB_WEB_URL } from '@harbor/contracts'
import { managementView, remoteView } from '../../../../server/rpc-dispatcher/internal/management-view.js'

it('keeps private connection details local and strips them from nested remote diagnostics', () => {
  const status = {
    directEnabled: true,
    lanInterfaces: [{ address: '192.168.2.1' }],
    lanUrls: ['http://10.0.2.15:4311'],
    warnings: ['internal.local', 'fd00::2', '10.10.3.4', 'wss://other', 'offline'],
    other: { port: 1234, ip: '192.168.2.5', nearby: ['peer'], hosts: ['local'], count: 1, cursor: null }
  }
  const reply = { id: 'status', result: status }
  expect(managementView(reply, false)).toEqual({
    id: 'status',
    result: {
      directEnabled: true,
      canEnableDirect: false,
      lanUrls: [],
      warnings: ['', '', '', '', 'offline'],
      other: { port: 0, nearby: [], hosts: [], count: 1, cursor: null }
    }
  })
  expect(managementView(reply, true)).toEqual({ id: 'status', result: { ...status, canEnableDirect: true } })
  expect(status.other.port).toBe(1234)
  const error = { id: 'failed', error: createHarborError('UNAVAILABLE', 'offline 10.0.2.15') }
  expect(managementView(error, true)).toEqual(error)
  expect(managementView(error, false)).toMatchObject({
    error: { code: 'UNAVAILABLE', message: 'Management request failed' }
  })
  for (const result of [null, 'offline', { enabled: true }])
    expect(managementView({ id: 'other', result }, false)).toEqual({ id: 'other', result })
})

it('allows official host and pairing links only in the designated management fields', () => {
  const domain = 'https://' + 'a'.repeat(52) + '.relay.itharbors.com'
  const url = domain + '/#pair=' + '0'.repeat(64) + '.inv_' + 'e'.repeat(24) + '.' + '1'.repeat(64)
  const official = { officialUrl: OFFICIAL_HUB_URL, officialWebUrl: OFFICIAL_HUB_WEB_URL }
  expect(remoteView(official)).toEqual(official)
  expect(remoteView({ url, link: url, officialWebUrl: domain })).toEqual({
    url,
    link: url,
    officialWebUrl: domain
  })
  for (const value of ['https://example.invalid', domain + '.invalid', url + '?q=x', 1]) {
    expect(remoteView({ url: value, link: value, officialWebUrl: value, officialUrl: value })).toEqual({
      url: '',
      link: '',
      officialWebUrl: '',
      officialUrl: ''
    })
  }
})
