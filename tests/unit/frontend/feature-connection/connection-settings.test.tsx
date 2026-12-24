// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  INVITE_TTL_MS,
  ok,
  type DaemonAutostartResult,
  type HubInviteResult,
  type HubStatus,
  type NodeInviteResult,
  type NodeStatus
} from '@harbor/contracts'
import {
  AccessSettingsTab,
  AuthorizedBrowsersSection,
  DaemonAutostartSection,
  DevicesSettingsTab,
  NodePanel,
  PendingSasSection
} from '../../../../frontend/feature-connection/index.js'
import {
  NodesContext,
  connectionService,
  useHubStatusController
} from '../../../../frontend/state-connection/index.js'

vi.mock('qrcode.react', () => ({
  QRCodeSVG: ({ value }: { value: string }) => <svg data-testid="mock-qr" data-value={value} />
}))

function mountContainer() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  return { container, root }
}

function setReactInput(el: HTMLInputElement, val: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(el, val)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function HubHarness({
  onStateChange
}: {
  readonly onStateChange?: (dirty: boolean, busy: boolean) => void
}) {
  const controller = useHubStatusController(true)
  return (
    <AccessSettingsTab
      conn={{ state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null, serverInfo: null }}
      remote={false}
      controller={controller}
      onStateChange={onStateChange}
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

it('warns at actual expiry, uses design-system Input with 1..3650 validation, and requires ConfirmDialog before revoking or upgrading an authorized browser', () => {
  const { container, root } = mountContainer()
  const runManage = vi.fn().mockResolvedValue(true)
  const now = Date.now()
  const deviceId = 'd'.repeat(64)
  const status = makeHubStatus(now, {
    devices: [
      {
        deviceId,
        name: 'Old Phone',
        hubName: 'LAN',
        fullTrust: false,
        approvedAtMs: now,
        expiresAtMs: now + 86_400_000,
        maxExpiresAtMs: now + 90 * 86_400_000
      }
    ]
  })
  try {
    act(() =>
      root.render(
        <AuthorizedBrowsersSection
          controller={{
            status,
            error: '',
            busy: false,
            runManage,
            refreshInvite: async () => undefined,
            clearActiveInvite: () => {}
          }}
        />
      )
    )
    expect(container.querySelector('[data-testid="device-expiry-warn-badge"]')).not.toBeNull()

    // Uses design-system <Input type="number"> (.hb-input) and validates 1..3650 range
    const expiryInput = container.querySelector<HTMLInputElement>('input[type="number"]')!
    expect(expiryInput.classList.contains('hb-input')).toBe(true)
    act(() => setReactInput(expiryInput, '0'))
    expect(container.querySelector('[data-testid="device-expiry-error"]')).not.toBeNull()
    act(() => setReactInput(expiryInput, '3651'))
    expect(container.querySelector('[data-testid="device-expiry-error"]')).not.toBeNull()
    act(() => setReactInput(expiryInput, '30'))
    expect(container.querySelector('[data-testid="device-expiry-error"]')).toBeNull()

    // Upgrading legacy browser requires ConfirmDialog
    const trustBtn = container.querySelectorAll('button')[1]!
    act(() => trustBtn.click())
    expect(runManage).not.toHaveBeenCalled()
    const trustDialog = document.querySelector('[role="dialog"]')!
    expect(trustDialog.textContent).toContain('Old Phone')
    act(() =>
      Array.from(trustDialog.querySelectorAll('button'))
        .find((b) => b.textContent === trustBtn.textContent)!
        .click()
    )
    expect(runManage).toHaveBeenCalledWith({
      action: 'confirmDeviceTrust',
      deviceId,
      approvedAtMs: now,
      fullTrust: true
    })

    // Revoking authorized browser also requires ConfirmDialog confirmation
    runManage.mockClear()
    const revokeBtn = container.querySelector<HTMLButtonElement>(
      `[data-testid="revoke-browser-${deviceId}"]`
    )!
    act(() => revokeBtn.click())
    expect(runManage).not.toHaveBeenCalled()
    const revokeDialog = document.querySelector('[role="dialog"]')!
    expect(revokeDialog.textContent).toContain('Old Phone')
    act(() =>
      Array.from(revokeDialog.querySelectorAll('button'))
        .find((b) => b.textContent === revokeBtn.textContent)!
        .click()
    )
    expect(runManage).toHaveBeenCalledWith({
      action: 'revokeDevice',
      deviceId
    })
  } finally {
    act(() => root.unmount())
  }
})

it('requires an explicit full-trust decision for a browser pairing and validates SAS expiry days with design-system Input', () => {
  const { container, root } = mountContainer()
  const runManage = vi.fn().mockResolvedValue(true)
  const now = Date.now()
  const status = makeHubStatus(now, {
    pending: [
      {
        requestId: 'req-1',
        kind: 'device',
        peerId: 'device',
        publicKey: 'key',
        name: 'Phone',
        hubId: 'lan',
        hubName: 'LAN',
        code: '123456',
        expiresAtMs: now + 60_000
      }
    ]
  })
  try {
    act(() =>
      root.render(
        <PendingSasSection
          controller={{
            status,
            error: '',
            busy: false,
            runManage,
            refreshInvite: async () => undefined,
            clearActiveInvite: () => {}
          }}
        />
      )
    )
    const pending = container.querySelector('[data-testid="hub-pending-sas"]')!
    expect(pending.textContent).toContain('123456')
    expect(pending.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
    const sasInput = pending.querySelector<HTMLInputElement>('input[type="number"]')!
    expect(sasInput.classList.contains('hb-input')).toBe(true)

    // Invalid expiry blocks approval and displays inline reason
    const approveBtn = pending.querySelector<HTMLButtonElement>('[data-testid="sas-approve-standard"]')!
    act(() => setReactInput(sasInput, '9999'))
    expect(pending.querySelector('[data-testid="sas-expiry-error"]')).not.toBeNull()
    expect(approveBtn.disabled).toBe(true)

    act(() => setReactInput(sasInput, ''))
    expect(pending.querySelector('[data-testid="sas-expiry-error"]')).toBeNull()
    expect(approveBtn.disabled).toBe(false)
    expect(pending.querySelectorAll('button')).toHaveLength(2)

    act(() => approveBtn.click())
    expect(runManage).toHaveBeenCalledWith({
      action: 'decidePairing',
      requestId: 'req-1',
      allow: true,
      fullTrust: true
    })
  } finally {
    act(() => root.unmount())
  }
})

it('guards toggleAutostart against target host switching races, tracks pairWebBaseUrl dirty/saved state, validates Hub secret length, and confirms external Hub removal', async () => {
  // 1. DaemonAutostartSection race protection when switching host mid-flight
  let resolveHostAToggle!: (res: ReturnType<typeof ok<DaemonAutostartResult>>) => void
  vi.spyOn(connectionService, 'autostart').mockImplementation(async (action, host) => {
    if (action === 'status') {
      return ok({
        supported: true,
        enabled: host === 'host-b',
        state: host === 'host-b' ? 'enabled' : 'disabled',
        platform: 'darwin'
      })
    }
    if (host === 'host-a') {
      return new Promise((resolve) => {
        resolveHostAToggle = resolve
      })
    }
    return ok({ supported: true, enabled: false, state: 'disabled', platform: 'darwin' })
  })

  const conn = { state: 'connected' as const, wsUrl: 'ws://127.0.0.1:4311/ws', error: null, serverInfo: null }
  const autoMount = mountContainer()
  try {
    await act(async () => {
      autoMount.root.render(<DaemonAutostartSection conn={conn} host="host-a" />)
      await Promise.resolve()
    })
    const toggleBtn = autoMount.container.querySelector<HTMLButtonElement>('[data-autostart-card="true"] button')!
    act(() => toggleBtn.click())
    expect(typeof resolveHostAToggle).toBe('function')

    // Switch target host to host-b before host-a's toggle resolves
    await act(async () => {
      autoMount.root.render(<DaemonAutostartSection conn={conn} host="host-b" />)
      await Promise.resolve()
    })
    expect(autoMount.container.querySelector('[data-testid="autostart-state-badge"]')?.textContent).toMatch(/Enabled|已开启|已启用/)

    // Stale host-a response resolves with disabled/error -> MUST NOT overwrite host-b!
    await act(async () => {
      resolveHostAToggle(ok({ supported: true, enabled: false, state: 'error', lastError: 'stale-a', platform: 'darwin' }))
      await Promise.resolve()
    })
    expect(autoMount.container.textContent).not.toContain('stale-a')
    expect(autoMount.container.querySelector('[data-testid="autostart-state-badge"]')?.textContent).toMatch(/Enabled|已开启|已启用/)
  } finally {
    act(() => autoMount.root.unmount())
  }

  // 2. AccessSettingsTab: pairWebBaseUrl dirty/saved feedback, Hub secret < 24 error, and removeUpstream ConfirmDialog
  const now = Date.now()
  let currentStatus = makeHubStatus(now)
  vi.spyOn(connectionService, 'onHubChanged').mockReturnValue(() => {})
  vi.spyOn(connectionService, 'hubStatus').mockImplementation(async () => ok(currentStatus))
  const manageSpy = vi.spyOn(connectionService, 'hubManage').mockImplementation(async (params) => {
    if (params.action === 'setPairWebBaseUrl') {
      currentStatus = { ...currentStatus, pairWebBaseUrl: params.url ?? undefined }
    }
    return ok(currentStatus)
  })

  const states: Array<{ dirty: boolean; busy: boolean }> = []
  const { container, root } = mountContainer()
  try {
    await act(async () => {
      root.render(<HubHarness onStateChange={(dirty, busy) => states.push({ dirty, busy })} />)
      await Promise.resolve()
    })

    // Editing pairWebDraft marks dirty=true; saving clears dirty and displays "Saved" feedback
    const pairInput = container.querySelector<HTMLInputElement>('[data-testid="hub-pair-web-input"]')!
    act(() => setReactInput(pairInput, 'https://app.example.com'))
    expect(states.at(-1)?.dirty).toBe(true)

    const savePairBtn = container.querySelector<HTMLButtonElement>('[data-testid="hub-pair-web-card"] button')!
    await act(async () => {
      savePairBtn.click()
      await Promise.resolve()
    })
    expect(manageSpy).toHaveBeenCalledWith({ action: 'setPairWebBaseUrl', url: 'https://app.example.com' }, '')
    expect(states.at(-1)?.dirty).toBe(false)
    expect(container.querySelector('[data-testid="pair-web-saved"]')).not.toBeNull()

    // Add Hub form shows inline validation message when 0 < secret.length < 24
    const addHubToggle = container.querySelector<HTMLButtonElement>('[data-testid="hub-upstreams-section"] button')!
    act(() => addHubToggle.click())
    const secretInput = container.querySelector<HTMLInputElement>('#hb-new-hub-secret')!
    act(() => setReactInput(secretInput, 'short-secret'))
    expect(container.querySelector('[data-testid="hub-secret-length-error"]')).not.toBeNull()
    act(() => setReactInput(secretInput, 's'.repeat(24)))
    expect(container.querySelector('[data-testid="hub-secret-length-error"]')).toBeNull()

    // Removing external Hub requires ConfirmDialog confirmation
    manageSpy.mockClear()
    const removeHubBtn = container.querySelector<HTMLButtonElement>('[data-testid="hub-upstream-remove-hub_nas"]')!
    act(() => removeHubBtn.click())
    expect(manageSpy).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Home NAS')
    const confirmBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent === removeHubBtn.textContent
    )!
    await act(async () => {
      confirmBtn.click()
      await Promise.resolve()
    })
    expect(manageSpy).toHaveBeenCalledWith({ action: 'removeUpstream', hubId: 'hub_nas' }, '')
  } finally {
    act(() => root.unmount())
  }

  // 3. DevicesSettingsTab mounts both PendingSasSection and AuthorizedBrowsersSection
  const devMount = mountContainer()
  try {
    act(() =>
      devMount.root.render(
        <DevicesSettingsTab
          controller={{
            status: makeHubStatus(now, {
              pending: [
                {
                  requestId: 'req-2',
                  kind: 'device',
                  peerId: 'p2',
                  publicKey: 'k2',
                  name: 'iPad',
                  hubId: 'lan',
                  hubName: 'LAN',
                  code: '654321',
                  expiresAtMs: now + 60_000
                }
              ]
            }),
            error: '',
            busy: false,
            runManage: async () => true,
            refreshInvite: async () => undefined,
            clearActiveInvite: () => {}
          }}
        />
      )
    )
    expect(devMount.container.querySelector('[data-testid="hub-pending-sas"]')).not.toBeNull()
    expect(devMount.container.querySelector('[data-testid="hub-authorized-browsers"]')).not.toBeNull()
  } finally {
    act(() => devMount.root.unmount())
  }
})

describe('Invite countdown, expiration, and activeInvite handling across AccessSettingsTab and NodePanel', () => {
  it('never lets stale activeInvite override updated officialInviteUrl, compensates clock skew, auto-refreshes copy when <15s, and blocks expired copy until regenerated', async () => {
    vi.useFakeTimers()
    const clientNow = 1_700_000_000_000
    vi.setSystemTime(clientNow)
    const serverSkewMs = 5 * 60_000
    let hubChangeListener: (() => void) | undefined

    let currentStatus = makeHubStatus(clientNow + serverSkewMs)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    })

    vi.spyOn(connectionService, 'autostart').mockResolvedValue(
      ok({ supported: false, enabled: false, state: 'disabled', platform: 'darwin' })
    )
    vi.spyOn(connectionService, 'onHubChanged').mockImplementation((cb) => {
      hubChangeListener = cb
      return () => {
        hubChangeListener = undefined
      }
    })
    vi.spyOn(connectionService, 'hubStatus').mockImplementation(async () => ({
      ok: true as const,
      value: currentStatus
    }))

    let officialCounter = 1
    let upstreamCounter = 0
    const hubManageSpy = vi.spyOn(connectionService, 'hubManage').mockImplementation(async (params) => {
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
      expect(officialCard().querySelector('[data-testid="invite-countdown"]')?.textContent).toContain('2:00')

      const officialRefreshBtn = [...officialCard().querySelectorAll('button')].find(
        (b) => b.textContent?.includes('Refresh') || b.textContent?.includes('刷新')
      )
      await act(async () => {
        officialRefreshBtn?.click()
        await Promise.resolve()
      })
      expect(officialCard().querySelector('code')?.textContent).toBe('https://relay.itharbors.com/#pair=official-2')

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
      expect(officialCard().querySelector('code')?.textContent).toBe(
        'https://relay.itharbors.com/#pair=official-server-push'
      )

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

    vi.spyOn(connectionService, 'autostart').mockResolvedValue(
      ok({ supported: false, enabled: false, state: 'disabled', platform: 'darwin' })
    )
    vi.spyOn(connectionService, 'onHubChanged').mockImplementation(() => () => {})
    vi.spyOn(connectionService, 'hubStatus').mockResolvedValue({ ok: true as const, value: currentStatus })
    let nasCounter = 0
    vi.spyOn(connectionService, 'hubManage').mockImplementation(async (params) => {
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

      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000)
      })
      expect(upstreamCard().getAttribute('data-expired')).toBe('true')
      expect(upstreamCard().querySelector('.hb-copy-btn')).toBeNull()
      const regenBtn = upstreamCard().querySelector<HTMLButtonElement>('[data-testid="invite-regenerate-btn"]')
      expect(regenBtn).not.toBeNull()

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
    vi.spyOn(connectionService, 'nodeManage').mockImplementation(async () => {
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
      return { ok: true as const, value: result }
    })

    const nodeMount = mountContainer()
    try {
      act(() => {
        nodeMount.root.render(
          <NodesContext.Provider
            value={{
              targetHost: '',
              status: nodeStatus,
              error: '',
              linkState: 'connected',
              preferred: '',
              changed: () => {}
            }}
          >
            <NodePanel />
          </NodesContext.Provider>
        )
      })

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

it.each(['lan', 'official'] as const)(
  'keeps the explicit %s invite until another device rotates it',
  async (hubId) => {
    const now = Date.now()
    let status = makeHubStatus(now, { lanInviteUrl: undefined, officialInviteUrl: undefined })
    let notify: (() => void) | undefined
    vi.spyOn(connectionService, 'onHubChanged').mockImplementation((cb) => {
      notify = cb
      return () => {
        notify = undefined
      }
    })
    vi.spyOn(connectionService, 'hubStatus').mockImplementation(async () => ({
      ok: true,
      value: status
    }))
    const invite = {
      inviteId: 'first',
      hubId,
      hubName: hubId,
      url: 'https://example.com/#pair=first',
      expiresAtMs: now + INVITE_TTL_MS,
      ttlMs: INVITE_TTL_MS,
      serverTimeMs: now
    }
    vi.spyOn(connectionService, 'hubManage').mockImplementation(async () => {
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
      await act(async () => {
        root.render(<Harness />)
      })
      await act(async () => {
        await controller.runManage({ action: 'createInvite', hubId, kind: 'device' })
      })
      expect(controller.activeInvite?.url).toBe(invite.url)
      await act(async () => {
        notify?.()
      })
      expect(controller.activeInvite?.url).toBe(invite.url)
      status = { ...status, [hubId + 'InviteExpiresAtMs']: invite.expiresAtMs + 1000 }
      await act(async () => {
        notify?.()
      })
      expect(controller.activeInvite).toBeUndefined()
    } finally {
      act(() => root.unmount())
    }
  }
)
