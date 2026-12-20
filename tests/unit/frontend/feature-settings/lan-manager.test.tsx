// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  INVITE_TTL_MS,
  type HubInviteResult,
  type HubStatus,
  type NodeInviteResult,
  type NodeStatus
} from '@harbor/contracts'
import { AuthorizedBrowsersSection, HubGatewaySection, useHubStatusController } from '../../../../frontend/feature-settings/internal/LanManager.js'
import { NodePanel, NodesContext } from '../../../../frontend/app-shell/internal/Nodes.js'
import { settings } from '../../../../frontend/state-settings/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'

vi.mock('qrcode.react', () => ({
  QRCodeSVG: ({ value }: { value: string }) => <svg data-testid="mock-qr" data-value={value} />
}))

function mountContainer() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  return { container, root }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function HubHarness() {
  const controller = useHubStatusController(true)
  return (
    <HubGatewaySection
      conn={{ state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null, serverInfo: null }}
      remote={false}
      controller={controller}
    />
  )
}

function makeHubStatus(baseMs: number, overrides: Partial<HubStatus> = {}): HubStatus {
  return {
    nodeId: 'a'.repeat(64),
    publicKey: 'b'.repeat(64),
    name: 'Studio Mac',
    serverTimeMs: baseMs,
    allowLan: true,
    lanPort: 8787,
    lanUrls: ['http://192.168.1.10:8787'],
    lanWsUrl: 'ws://192.168.1.10:8787/ws',
    lanSecret: 's'.repeat(64),
    lanInviteUrl: 'http://192.168.1.10:8787/#pair=lan-1',
    lanInviteExpiresAtMs: baseMs + INVITE_TTL_MS,
    allowOfficial: true,
    officialUrl: 'wss://relay.itharbors.com/ws',
    officialWebUrl: 'https://relay.itharbors.com',
    officialOnline: true,
    officialInviteUrl: 'https://relay.itharbors.com/#pair=official-1',
    officialInviteExpiresAtMs: baseMs + INVITE_TTL_MS,
    upstreams: [
      {
        hubId: 'hub_nas',
        name: 'Home NAS',
        url: 'wss://nas.example.com/ws',
        isPublic: false,
        enabled: true,
        visibility: 'paired_only',
        online: true,
        rttMs: 12
      }
    ],
    pending: [],
    devices: [],
    ...overrides
  }
}

it('warns at actual expiry and requires confirmation before upgrading an existing browser', () => {
  const { container, root } = mountContainer()
  const runManage = vi.fn().mockResolvedValue(true)
  const now = Date.now()
  const deviceId = 'd'.repeat(64)
  const status = makeHubStatus(now, { devices: [{
    deviceId, name: 'Old Phone', hubName: 'LAN', fullTrust: false, approvedAtMs: now,
    expiresAtMs: now + 86_400_000, maxExpiresAtMs: now + 90 * 86_400_000
  }] })
  try {
    act(() => root.render(<AuthorizedBrowsersSection controller={{
      status, error: '', busy: false, runManage, refreshInvite: async () => undefined, clearActiveInvite: () => {}
    }} />))
    expect(container.querySelector('[data-testid="device-expiry-warn-badge"]')).not.toBeNull()
    const button = container.querySelectorAll('button')[1]!
    act(() => button.click())
    expect(runManage).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Old Phone')
    act(() => Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === button.textContent)!.click())
    expect(runManage).toHaveBeenCalledWith({ action: 'confirmDeviceTrust', deviceId, approvedAtMs: now, fullTrust: true })
  } finally {
    act(() => root.unmount())
  }
})

it('requires an explicit full-trust decision for a browser pairing', () => {
  const { container, root } = mountContainer()
  const runManage = vi.fn().mockResolvedValue(true)
  const now = Date.now()
  const status = makeHubStatus(now, { pending: [{
    requestId: 'req-1', kind: 'device', peerId: 'device', publicKey: 'key', name: 'Phone',
    hubId: 'lan', hubName: 'LAN', code: '123456', expiresAtMs: now + 60_000
  }] })
  try {
    act(() => root.render(<HubGatewaySection
      conn={{ state: 'connected', wsUrl: '', error: null, serverInfo: null }} remote={true}
      controller={{ status, error: '', busy: false, runManage, refreshInvite: async () => undefined, clearActiveInvite: () => {} }}
    />))
    const pending = container.querySelector('[data-testid="hub-pending-sas"]')!
    expect(pending.textContent).toContain('123456')
    expect(pending.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
    expect(pending.querySelectorAll('button')).toHaveLength(2)
    act(() => (pending.querySelector('[data-testid="sas-approve-standard"]') as HTMLButtonElement).click())
    expect(runManage).toHaveBeenCalledWith({ action: 'decidePairing', requestId: 'req-1', allow: true, fullTrust: true })
  } finally {
    act(() => root.unmount())
  }
})

describe('LanManager and NodePanel invite countdown, expiration, and activeInvite handling', () => {
  it('never lets stale activeInvite override updated officialInviteUrl, compensates clock skew, auto-refreshes copy when <15s, and blocks expired copy until regenerated', async () => {
    vi.useFakeTimers()
    const clientNow = 1_700_000_000_000
    vi.setSystemTime(clientNow)
    // Simulate server clock being +5 minutes ahead of browser clock
    const serverSkewMs = 5 * 60_000
    let hubChangeListener: (() => void) | undefined

    let currentStatus = makeHubStatus(clientNow + serverSkewMs)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    })

    vi.spyOn(settings, 'onHubChanged').mockImplementation((cb) => {
      hubChangeListener = cb
      return () => {
        hubChangeListener = undefined
      }
    })
    vi.spyOn(settings, 'hubStatus').mockImplementation(async () => ({
      ok: true as const,
      value: currentStatus
    }))

    let officialCounter = 1
    let upstreamCounter = 0
    const hubManageSpy = vi.spyOn(settings, 'hubManage').mockImplementation(async (params) => {
      const serverNow = Date.now() + serverSkewMs
      if (params.action === 'createInvite' && params.hubId === 'official') {
        officialCounter += 1
        const nextUrl = `https://relay.itharbors.com/#pair=official-${officialCounter}`
        const invite: HubInviteResult = {
          inviteId: `inv_official_${officialCounter}`,
          hubId: 'official',
          hubName: 'relay.itharbors.com',
          url: nextUrl,
          expiresAtMs: serverNow + INVITE_TTL_MS,
          ttlMs: INVITE_TTL_MS,
          serverTimeMs: serverNow
        }
        currentStatus = {
          ...currentStatus,
          serverTimeMs: serverNow,
          officialInviteUrl: nextUrl,
          officialInviteExpiresAtMs: invite.expiresAtMs
        }
        return { ok: true as const, value: { ...currentStatus, invite } }
      }
      if (params.action === 'createInvite' && params.hubId === 'hub_nas') {
        upstreamCounter += 1
        const nextUrl = `https://nas.example.com/#pair=nas-${upstreamCounter}`
        const invite: HubInviteResult = {
          inviteId: `inv_nas_${upstreamCounter}`,
          hubId: 'hub_nas',
          hubName: 'Home NAS',
          url: nextUrl,
          expiresAtMs: serverNow + INVITE_TTL_MS,
          ttlMs: INVITE_TTL_MS,
          serverTimeMs: serverNow
        }
        return { ok: true as const, value: { ...currentStatus, invite } }
      }
      return { ok: true as const, value: currentStatus }
    })

    const { container, root } = mountContainer()
    try {
      await act(async () => {
        root.render(<HubHarness />)
        await Promise.resolve()
      })

      const officialCard = () => container.querySelector('[data-testid="hub-official-card"]')!
      // 1. Clock-skew compensated countdown starts at 2:00 (not 7:00!)
      expect(officialCard().querySelector('[data-testid="invite-countdown"]')?.textContent).toContain('2:00')

      // 2. Click official Refresh -> updates to official-2
      const officialRefreshBtn = [...officialCard().querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Refresh') || b.textContent?.includes('刷新')
      )
      await act(async () => {
        officialRefreshBtn?.click()
        await Promise.resolve()
      })
      expect(officialCard().querySelector('code')?.textContent).toBe('https://relay.itharbors.com/#pair=official-2')

      // 3. Subsequent server push (onHubChanged) delivers official-server-push -> MUST replace official-2 (not masked by activeInvite!)
      const laterServerNow = Date.now() + serverSkewMs
      currentStatus = {
        ...currentStatus,
        serverTimeMs: laterServerNow,
        officialInviteUrl: 'https://relay.itharbors.com/#pair=official-server-push',
        officialInviteExpiresAtMs: laterServerNow + INVITE_TTL_MS
      }
      await act(async () => {
        hubChangeListener?.()
        await Promise.resolve()
      })
      expect(officialCard().querySelector('code')?.textContent).toBe('https://relay.itharbors.com/#pair=official-server-push')

      // 4. Advance to 10s remaining (< 15s threshold) -> shows Refresh & copy button; clicking refreshes & copies fresh URL
      await act(async () => {
        await vi.advanceTimersByTimeAsync(110_000)
      })
      const refreshCopyBtn = officialCard().querySelector<HTMLButtonElement>('[data-testid="invite-refresh-copy-btn"]')
      expect(refreshCopyBtn).not.toBeNull()
      await act(async () => {
        refreshCopyBtn?.click()
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenLastCalledWith('https://relay.itharbors.com/#pair=official-3')
      expect(officialCard().querySelector('code')?.textContent).toBe('https://relay.itharbors.com/#pair=official-3')
    } finally {
      act(() => root.unmount())
    }
    expect(hubManageSpy).toHaveBeenCalled()
  })

  it('transitions custom upstream & NodePanel invites to expired state at 120s, disables stale copy, and supports one-click regenerate', async () => {
    vi.useFakeTimers()
    const baseMs = 1_700_000_000_000
    vi.setSystemTime(baseMs)

    const currentStatus = makeHubStatus(baseMs)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    })

    vi.spyOn(settings, 'onHubChanged').mockImplementation(() => () => {})
    vi.spyOn(settings, 'hubStatus').mockResolvedValue({ ok: true as const, value: currentStatus })
    let nasCounter = 0
    vi.spyOn(settings, 'hubManage').mockImplementation(async (params) => {
      if (params.action === 'createInvite' && params.hubId === 'hub_nas') {
        nasCounter += 1
        const now = Date.now()
        return {
          ok: true as const,
          value: {
            ...currentStatus,
            invite: {
              inviteId: `inv_nas_${nasCounter}`,
              hubId: 'hub_nas',
              hubName: 'Home NAS',
              url: `https://nas.example.com/#pair=nas-${nasCounter}`,
              expiresAtMs: now + INVITE_TTL_MS,
              ttlMs: INVITE_TTL_MS,
              serverTimeMs: now
            }
          }
        }
      }
      return { ok: true as const, value: currentStatus }
    })

    const { container, root } = mountContainer()
    try {
      await act(async () => {
        root.render(<HubHarness />)
        await Promise.resolve()
      })

      const upstreams = container.querySelector('[data-testid="hub-upstreams-section"]')!
      const createBtn = [...upstreams.querySelectorAll('button')].find(
        (b) => b.textContent?.includes('Create web pairing code') || b.textContent?.includes('生成远程网页配对码')
      )
      await act(async () => {
        createBtn?.click()
        await Promise.resolve()
      })

      const upstreamCard = () => upstreams.querySelector('.hb-lan-address')!
      expect(upstreamCard().getAttribute('data-expired')).toBe('false')
      expect(upstreamCard().querySelector('code')?.textContent).toBe('https://nas.example.com/#pair=nas-1')

      // Advance full 120s -> expires, dims, hides CopyButton, shows Regenerate button
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000)
      })
      expect(upstreamCard().getAttribute('data-expired')).toBe('true')
      expect(upstreamCard().querySelector('.hb-copy-btn')).toBeNull()
      const regenBtn = upstreamCard().querySelector<HTMLButtonElement>('[data-testid="invite-regenerate-btn"]')
      expect(regenBtn).not.toBeNull()

      // Clicking Regenerate issues nas-2 and clears expired state
      await act(async () => {
        regenBtn?.click()
        await Promise.resolve()
      })
      expect(upstreamCard().getAttribute('data-expired')).toBe('false')
      expect(upstreamCard().querySelector('code')?.textContent).toBe('https://nas.example.com/#pair=nas-2')
    } finally {
      act(() => root.unmount())
    }

    // --- NodePanel invite countdown, <15s refresh-copy, and expiration ---
    const nodeStatus: NodeStatus = {
      pairingVersion: 2,
      enabled: true,
      discovery: false,
      nodeId: 'a'.repeat(64),
      name: 'Studio Mac',
      port: 8787,
      hosts: ['192.168.1.10'],
      nearby: [],
      peers: []
    }
    let nodeInviteSeq = 0
    vi.spyOn(sharedProtocolClient, 'call').mockImplementation(async (method) => {
      if (method === 'node.manage') {
        nodeInviteSeq += 1
        const now = Date.now()
        const result: NodeInviteResult = {
          inviteId: `inv_node_${nodeInviteSeq}`,
          hubId: 'lan',
          hubName: '本机局域网',
          url: `http://192.168.1.10:8787/#pair=node-${nodeInviteSeq}`,
          link: `http://192.168.1.10:8787/#pair=node-${nodeInviteSeq}`,
          expiresAtMs: now + INVITE_TTL_MS,
          ttlMs: INVITE_TTL_MS,
          serverTimeMs: now
        }
        return { ok: true as const, value: result as never }
      }
      return { ok: true as const, value: nodeStatus as never }
    })

    const nodeMount = mountContainer()
    try {
      act(() => {
        nodeMount.root.render(
          <NodesContext.Provider value={{ targetHost: '', status: nodeStatus, error: '', linkState: 'connected', preferred: '', changed: () => {} }}>
            <NodePanel />
          </NodesContext.Provider>
        )
      })

      // Navigate to Invite page & generate link
      const inviteNavBtn = [...nodeMount.container.querySelectorAll('button')].find(
        (b) => b.textContent?.includes('Invite') || b.textContent?.includes('邀请')
      )
      act(() => inviteNavBtn?.click())
      const generateBtn = [...nodeMount.container.querySelectorAll('button')].find(
        (b) => b.textContent?.includes('Generate') || b.textContent?.includes('生成')
      )
      await act(async () => {
        generateBtn?.click()
        await Promise.resolve()
      })

      const inviteBox = () => nodeMount.container.querySelector('.hb-node-invite')!
      expect(inviteBox().getAttribute('data-expired')).toBe('false')
      expect(inviteBox().querySelector('[data-testid="node-invite-countdown"]')?.textContent).toContain('2:00')

      // Advance to 10s left -> refresh-and-copy auto-refreshes to node-2 and writes to clipboard
      await act(async () => {
        await vi.advanceTimersByTimeAsync(110_000)
      })
      const nodeRefreshCopy = inviteBox().querySelector<HTMLButtonElement>('[data-testid="node-invite-refresh-copy-btn"]')
      expect(nodeRefreshCopy).not.toBeNull()
      await act(async () => {
        nodeRefreshCopy?.click()
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenLastCalledWith('http://192.168.1.10:8787/#pair=node-2')
      expect(inviteBox().querySelector('code')?.textContent).toBe('http://192.168.1.10:8787/#pair=node-2')

      // Advance full 120s -> expired state, copy disabled/removed, regenerate works
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000)
      })
      expect(inviteBox().getAttribute('data-expired')).toBe('true')
      expect(inviteBox().querySelector('.hb-copy-btn')).toBeNull()
      const nodeRegenBtn = inviteBox().querySelector<HTMLButtonElement>('[data-testid="node-invite-regenerate-btn"]')
      expect(nodeRegenBtn).not.toBeNull()
      await act(async () => {
        nodeRegenBtn?.click()
        await Promise.resolve()
      })
      expect(inviteBox().getAttribute('data-expired')).toBe('false')
      expect(inviteBox().querySelector('code')?.textContent).toBe('http://192.168.1.10:8787/#pair=node-3')
    } finally {
      act(() => nodeMount.root.unmount())
    }
  })
})

it.each(['lan', 'official'] as const)('keeps the explicit %s invite until another device rotates it', async (hubId) => {
  const now = Date.now()
  let status = makeHubStatus(now, { lanInviteUrl: undefined, officialInviteUrl: undefined })
  let notify: (() => void) | undefined
  vi.spyOn(settings, 'onHubChanged').mockImplementation((cb) => {
    notify = cb
    return () => { notify = undefined }
  })
  vi.spyOn(settings, 'hubStatus').mockImplementation(async () => ({ ok: true, value: status }))
  const invite = {
    inviteId: 'first', hubId, hubName: hubId, url: 'https://example.com/#pair=first',
    expiresAtMs: now + INVITE_TTL_MS, ttlMs: INVITE_TTL_MS, serverTimeMs: now
  }
  vi.spyOn(settings, 'hubManage').mockImplementation(async () => {
    // The daemon emits hub.changed before returning the only copy of the URL.
    notify?.()
    return { ok: true, value: { ...status, invite } }
  })
  let controller!: ReturnType<typeof useHubStatusController>
  function Harness() {
    controller = useHubStatusController(true)
    return null
  }
  const { root } = mountContainer()
  try {
    await act(async () => { root.render(<Harness />) })
    await act(async () => { await controller.runManage({ action: 'createInvite', hubId, kind: 'device' }) })
    expect(controller.activeInvite?.url).toBe(invite.url)
    await act(async () => { notify?.() })
    expect(controller.activeInvite?.url).toBe(invite.url)
    status = { ...status, [hubId + 'InviteExpiresAtMs']: invite.expiresAtMs + 1000 }
    await act(async () => { notify?.() })
    expect(controller.activeInvite).toBeUndefined()
  } finally {
    act(() => root.unmount())
  }
})
