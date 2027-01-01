// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as connection from '../../../../frontend/state-connection/index.js'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  INVITE_TTL_MS,
  officialBrowserOrigin,
  createHarborError,
  err,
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
  const input = el.shadowRoot!.querySelector('input')!
  input.value = val
  input.dispatchEvent(new Event('input', { bubbles: true }))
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

it('warns at actual expiry, uses v-input with 1..3650 validation, and requires ConfirmDialog before revoking an authorized browser', () => {
  const { container, root } = mountContainer()
  const runManage = vi.fn().mockResolvedValue(true)
  const now = Date.now()
  const deviceId = 'd'.repeat(64)
  vi.spyOn(connection, 'getBrowserIdentityStorageInfo').mockReturnValue({
    deviceId, storage: 'webcrypto-idb', unavailable: false, migratedFromLocalStorage: false
  })
  const status = makeHubStatus(now, {
    devices: [
      {
        deviceId,
        name: 'Personal Phone',
        lastSeenAtMs: now - 1000,
        hubName: 'LAN',
        approvedAtMs: now,
        expiresAtMs: now + 86_400_000
      },
      {
        deviceId: deviceId.slice(0, 63) + 'e',
        name: 'Personal Phone',
        hubName: 'LAN',
        approvedAtMs: now,
        expiresAtMs: Number.MAX_SAFE_INTEGER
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

    const cards = container.querySelectorAll('article')
    expect(cards[0]?.textContent).toContain(new Date(now - 1000).toLocaleString())
    expect(cards[0]?.textContent).toMatch(/当前浏览器|This browser/)
    expect(cards[1]?.textContent).not.toMatch(/当前浏览器|This browser/)

    // Uses design-system <v-input inputmode="numeric"> (.hb-input) and validates 1..3650 range
    const expiryInput = container.querySelector<HTMLInputElement>('v-input[inputmode="numeric"]')!
    expect(expiryInput.classList.contains('hb-input')).toBe(true)
    act(() => setReactInput(expiryInput, '0'))
    expect(container.querySelector('[data-testid="device-expiry-error"]')).not.toBeNull()
    act(() => setReactInput(expiryInput, '3651'))
    expect(container.querySelector('[data-testid="device-expiry-error"]')).not.toBeNull()
    act(() => setReactInput(expiryInput, '30'))
    expect(container.querySelector('[data-testid="device-expiry-error"]')).toBeNull()

    // Revoking authorized browser requires ConfirmDialog confirmation
    const revokeBtn = container.querySelector<HTMLButtonElement>(
      `[data-testid="revoke-browser-${deviceId}"]`
    )!
    act(() => revokeBtn.click())
    expect(runManage).not.toHaveBeenCalled()
    const revokeDialog = document.querySelector('[role="dialog"]')!
    expect(revokeDialog.textContent).toContain('Personal Phone')
    act(() =>
      Array.from(revokeDialog.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)'))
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

it('approves SAS browser pairing directly without legacy capability flags and validates SAS expiry days with v-input', () => {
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
    expect(pending.querySelectorAll('v-checkbox')).toHaveLength(0)
    const sasInput = pending.querySelector<HTMLInputElement>('v-input[inputmode="numeric"]')!
    expect(sasInput.classList.contains('hb-input')).toBe(true)

    // Invalid expiry blocks approval and displays inline reason
    const approveBtn = pending.querySelector<HTMLButtonElement>('[data-testid="sas-approve-standard"]')!
    for (const value of ['9999', '0', '1.5', '3651', '-3', 'invalid']) {
      act(() => setReactInput(sasInput, value))
      sasInput.blur()
      expect(sasInput.value).toBe(value)
      expect(pending.querySelector('[data-testid="sas-expiry-error"]')).not.toBeNull()
      expect(approveBtn.disabled).toBe(true)
      act(() => approveBtn.click())
      expect(runManage).not.toHaveBeenCalled()
    }

    act(() => setReactInput(sasInput, ''))
    expect(pending.querySelector('[data-testid="sas-expiry-error"]')).toBeNull()
    expect(approveBtn.disabled).toBe(false)
    expect(pending.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).toHaveLength(2)

    act(() => approveBtn.click())
    expect(runManage).toHaveBeenCalledWith({
      action: 'decidePairing',
      requestId: 'req-1',
      allow: true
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
    const toggleBtn = autoMount.container.querySelector<HTMLButtonElement>('[data-autostart-card="true"] :is(button, v-button)')!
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

    act(() => container.querySelector<HTMLElement>('.hb-disclosure__trigger')!.click())
    // Editing pairWebDraft marks dirty=true; saving clears dirty and displays "Saved" feedback
    const pairInput = container.querySelector<HTMLInputElement>('[data-testid="hub-pair-web-input"]')!
    act(() => setReactInput(pairInput, 'https://app.example.com'))
    expect(states.at(-1)?.dirty).toBe(true)

    const savePairBtn = container.querySelector<HTMLButtonElement>('[data-testid="hub-pair-web-card"] :is(button, v-button)')!
    await act(async () => {
      savePairBtn.click()
      await Promise.resolve()
    })
    expect(manageSpy).toHaveBeenCalledWith({ action: 'setPairWebBaseUrl', url: 'https://app.example.com' }, '')
    expect(states.at(-1)?.dirty).toBe(false)
    expect(container.querySelector('[data-testid="pair-web-saved"]')).not.toBeNull()

    // Add Hub form shows inline validation message when 0 < secret.length < 24
    const addHubToggle = container.querySelector<HTMLButtonElement>('[data-testid="hub-upstreams-section"] :is(button, v-button)')!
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
    const confirmBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')).find(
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

      act(() => container.querySelector<HTMLElement>('.hb-disclosure__trigger')!.click())
      const officialCard = () => container.querySelector('[data-testid="hub-official-card"]')!
      expect(officialCard().textContent).toContain(currentStatus.officialWebUrl)
      expect(officialCard().querySelector('[data-testid="invite-countdown"]')?.textContent).toContain('2:00')

      const officialRefreshBtn = [...officialCard().querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')].find(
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

      act(() => container.querySelector<HTMLElement>('.hb-disclosure__trigger')!.click())
      const upstreams = container.querySelector('[data-testid="hub-upstreams-section"]')!
      const createBtn = [...upstreams.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')].find(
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
      pairingVersion: 3,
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

      const inviteNavBtn = [...nodeMount.container.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')].find(
        (b) => b.textContent?.includes('Invite') || b.textContent?.includes('邀请')
      )
      act(() => inviteNavBtn?.click())
      const generateBtn = [...nodeMount.container.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')].find(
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

it('changes only the browser IP and regenerates its open QR without changing the host invitation', async () => {
  const { AccessControl } = await import('../../../../frontend/feature-connection/internal/AccessControl.js')
  const now = Date.now()
  const lan = '192.168.1.10'
  const vpn = '100.64.0.12'
  let status = makeHubStatus(now, {
    lanInviteUrl: undefined,
    accessEnabled: { node: true, device: true },
    inviteHosts: { node: lan },
    lanInterfaces: [{ name: 'en0', address: lan }, { name: 'utun1', address: vpn }]
  })
  vi.spyOn(connectionService, 'onHubChanged').mockReturnValue(() => {})
  vi.spyOn(connectionService, 'hubStatus').mockImplementation(async () => ok(status))
  const manage = vi.spyOn(connectionService, 'hubManage').mockImplementation(async input => {
    if (input.action === 'setInviteHost') {
      status = { ...status, inviteHosts: { ...status.inviteHosts, [input.kind]: input.host ?? undefined } }
      return ok(status)
    }
    const ip = status.inviteHosts?.device ?? lan
    return ok({ ...status, invite: {
      inviteId: 'browser', hubId: 'lan', hubName: 'LAN', url: 'http://' + ip + ':8787/#pair=test',
      expiresAtMs: now + INVITE_TTL_MS, serverTimeMs: now, ttlMs: INVITE_TTL_MS
    } })
  })
  function Harness() {
    const controller = useHubStatusController(true)
    return <>
      <AccessControl controller={controller} kind="node" />
      <AccessControl controller={controller} kind="device" />
      <AccessSettingsTab conn={{ state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null, serverInfo: null }} controller={controller} />
    </>
  }
  const { root, container } = mountContainer()
  try {
    await act(async () => { root.render(<Harness />) })
    await act(async () => { container.querySelector<HTMLElement>('[data-testid="browser-pairing"] v-button')!.click() })
    const qr = () => container.querySelector('[data-testid="browser-pairing"] svg')?.outerHTML
    const link = () => container.querySelector('[data-testid="browser-pairing"] code')?.textContent
    await act(async () => { await vi.dynamicImportSettled() })
    const before = qr()
    expect(before).toBeTruthy()
    expect(link()).toContain(lan)
    await act(async () => {
      container.querySelector('[data-testid="access-device"] v-select')!.dispatchEvent(
        new CustomEvent('change', { detail: { value: vpn }, bubbles: true })
      )
    })
    expect(manage.mock.calls.map(([input]) => input.action)).toEqual(['createInvite', 'setInviteHost', 'createInvite'])
    await act(async () => { await vi.dynamicImportSettled() })
    expect(link()).toContain(vpn)
    expect(qr()).toBeTruthy()
    expect(qr()).not.toBe(before)
    expect(container.querySelector('[data-testid="access-node"] code')?.textContent).toContain(lan)
  } finally {
    act(() => root.unmount())
  }
})

it('requires local consent to enable direct access, allows turning it off and scopes failed changes to the active host', async () => {
  const { container, root } = mountContainer()
  const runManage = vi.fn().mockResolvedValue(true)
  const render = (status: Partial<HubStatus>, host = 'first', busy = false) => act(() => {
    root.render(
      <AccessSettingsTab
        conn={{ state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null, serverInfo: null }}
        host={host}
        controller={{
          status: makeHubStatus(Date.now(), status),
          busy, error: '', runManage, refreshInvite: async () => undefined, clearActiveInvite() {}
        }}
      />
    )
  })
  const card = () => container.querySelector<HTMLElement>('[data-testid="hub-official-card"]')!
  const button = () => Array.from(card().querySelectorAll<HTMLButtonElement>('v-button')).find(
    item => item.textContent?.includes('P2P')
  )
  const failure = /未能确认更改|Could not confirm the change/
  const local = { directEnabled: false, canEnableDirect: true }
  try {
    render({})
    act(() => container.querySelector<HTMLElement>('.hb-disclosure__trigger')!.click())
    for (const options of [
      {}, { ...local, allowOfficial: false }, { ...local, accessEnabled: { node: true, device: false } }
    ]) {
      render(options)
      expect(button()).toBeUndefined()
    }
    render({ directEnabled: false, canEnableDirect: false })
    expect(button()!.disabled).toBe(true)
    render(local, 'first', true)
    expect(button()!.disabled).toBe(true)
    render(local)
    expect(button()!.disabled).toBe(false)
    expect(card().textContent).toMatch(/STUN/)
    expect(card().textContent).toMatch(/mDNS/)
    expect(runManage).not.toHaveBeenCalled()
    runManage.mockResolvedValueOnce(false)
    await act(async () => { button()!.click() })
    expect(runManage).toHaveBeenCalledWith({ action: 'setDirect', enabled: true })
    expect(card().textContent).toMatch(failure)

    render({ directEnabled: true, canEnableDirect: false })
    expect(button()!.disabled).toBe(false)
    await act(async () => { button()!.click() })
    expect(runManage).toHaveBeenLastCalledWith({ action: 'setDirect', enabled: false })
    expect(card().textContent).not.toMatch(failure)

    let resolve!: (ok: boolean) => void
    runManage.mockReturnValueOnce(new Promise<boolean>(done => { resolve = done }))
    act(() => { button()!.click() })
    render(local, 'second')
    await act(async () => { resolve(false) })
    expect(card().textContent).not.toMatch(failure)
    expect(runManage).toHaveBeenCalledTimes(3)
  } finally {
    act(() => root.unmount())
  }
})

it('keeps third-party STUN opt-in local and scopes browser consent to the official host origin', async () => {
  const { container, root } = mountContainer()
  const runManage = vi.fn().mockResolvedValue(true)
  const origin = officialBrowserOrigin('a'.repeat(64))
  const reload = vi.fn()
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
  const read = vi.spyOn(connection, 'browserStunConsent')
  const save = vi.spyOn(connection, 'setBrowserStunConsent')
  const local = { directEnabled: true, canEnableDirect: true, publicStunEnabled: false }
  const hub = { ...local, canEnableDirect: false, publicStunEnabled: true, connectionPath: 'official' as const }
  const render = (status: Partial<HubStatus>, remote = false, host = '') => act(() => {
    root.render(<AccessSettingsTab remote={remote} host={host}
      conn={{ state: 'connected', wsUrl: 'wss://relay.itharbors.com/ws', error: null, serverInfo: null }}
      controller={{ status: makeHubStatus(Date.now(), status), busy: false, error: '', runManage,
        refreshInvite: async () => undefined, clearActiveInvite() {} }} />)
  })
  const button = () => Array.from(container.querySelectorAll<HTMLElement>('v-button')).find(
    item => item.textContent?.includes('STUN')
  )
  try {
    render({ ...local, publicStunEnabled: undefined })
    act(() => container.querySelector<HTMLElement>('.hb-disclosure__trigger')!.click())
    expect(button()).toBeUndefined()
    render(local, false, 'other')
    expect(button()).toBeUndefined()
    render(local, true)
    expect(button()).toBeUndefined()
    render(local)
    expect(container.textContent).toMatch(/Cloudflare.*Twilio.*Google/)
    expect(runManage).not.toHaveBeenCalled()
    await act(async () => { button()!.click() })
    expect(runManage).toHaveBeenCalledWith({ action: 'setDirect', enabled: true, publicStun: true })
    render({ ...local, publicStunEnabled: true })
    expect(button()).toBeUndefined()
    const off = Array.from(container.querySelectorAll<HTMLElement>('v-button')).find(b => b.textContent?.includes('P2P'))
    await act(async () => { off!.click() })
    expect(runManage).toHaveBeenLastCalledWith({ action: 'setDirect', enabled: false })

    render(hub, true)
    expect(button()).toBeUndefined()
    const visit = (url: string) => vi.stubGlobal('location', { origin: url, hostname: new URL(url).hostname, reload })
    visit('https://relay.itharbors.com')
    render(hub, true)
    expect(button()).toBeUndefined()
    visit(origin)
    render(hub)
    expect(button()).toBeUndefined()
    render(hub, true, 'other')
    expect(button()).toBeUndefined()
    render({ ...hub, nodeId: 'b'.repeat(64) }, true)
    expect(button()).toBeUndefined()
    render({ ...hub, connectionPath: 'custom' }, true)
    expect(button()).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    render({ ...hub, publicStunEnabled: false }, true)
    expect(button()).toBeUndefined()
    render({ ...hub, connectionPath: 'p2p' }, true)
    expect(save).not.toHaveBeenCalled()
    save.mockReturnValueOnce(false)
    act(() => button()!.click())
    expect(container.textContent).toMatch(/存储权限|storage permissions/)
    expect(reload).not.toHaveBeenCalled()
    act(() => button()!.click())
    expect(save).toHaveBeenLastCalledWith(true)
    expect(alert).toHaveBeenCalledWith(expect.stringMatching(/重新连接|reconnect/))
    expect(reload).toHaveBeenCalledTimes(1)
    expect(connection.browserStunConsent()).toBe(true)
    const otherNode = 'b'.repeat(64)
    visit(officialBrowserOrigin(otherNode))
    render({ ...hub, nodeId: otherNode }, true)
    expect(connection.browserStunConsent()).toBe(false)
    expect(button()?.textContent).toMatch(/允许此标签页|Allow third-party/)
    visit(origin)
    render({ ...hub, directEnabled: false, publicStunEnabled: false }, true)
    act(() => button()!.click())
    expect(save).toHaveBeenLastCalledWith(false)
    expect(reload).toHaveBeenCalledTimes(2)
    expect(connection.browserStunConsent()).toBe(false)
    expect(runManage).toHaveBeenCalledTimes(2)
  } finally {
    act(() => root.unmount())
  }
})

it('shows only friendly STUN provider names and categorized direct failures for the current host', () => {
  const { container, root } = mountContainer()
  const render = (host: string, browserProvider: string) => act(() => {
    root.render(<AccessSettingsTab host={host}
      conn={{ state: 'connected', wsUrl: '', error: null, serverInfo: null }}
      controller={{ status: makeHubStatus(Date.now(), { directEnabled: true, directDiagnostics: {
        attempts: 7, lastFailure: 'timeout', hostProvider: 'Twilio', browserProvider,
        fullIce: true, ipv4: true, ipv6: false, mdns: false, mdnsQuery: false, srflx: true
      } }), busy: false, error: '', runManage: vi.fn(), refreshInvite: async () => undefined, clearActiveInvite() {} }} />)
  })
  const details = () => container.querySelector('[data-testid="direct-diagnostics"]')?.textContent
  try {
    render('', 'Google')
    act(() => container.querySelector<HTMLElement>('.hb-disclosure__trigger')!.click())
    expect(details()).toMatch(/7.*Twilio.*Google.*(超时|timeout)/)
    render('', 'stun:192.0.2.1:3478')
    expect(details()).not.toContain('192.0.2.1')
    render('other', 'Google')
    expect(details()).toBeUndefined()
  } finally {
    act(() => root.unmount())
  }
})

it('flattens the selected LAN IPs and relays, with separate node and browser tickets', async () => {
  const { InviteDialog } = await import('../../../../frontend/feature-connection/internal/InviteDialog.js')
  const { root } = mountContainer()
  const now = Date.now()
  const addresses = ['192.168.1.10', '192.168.2.10', '100.64.0.12'].map(address => ({name: 'en', address}))
  const hub = makeHubStatus(now, {
    lanCandidates: addresses, lanInterfaces: [addresses[0]!, addresses[2]!],
    lanBindHosts: [addresses[0]!.address, addresses[2]!.address],
    accessEnabled: { node: true, device: true }
  })
  const manage = vi.spyOn(connectionService, 'hubManage').mockImplementation(async input => {
    if (input.action !== 'createInvite') throw Error('expected invitation')
    return ok({ ...hub, invite: {
      inviteId: 'pair', hubId: input.hubId!, hubName: 'LAN', kind: input.kind,
      url: 'http://' + input.host + '/#pair=' + input.kind,
      expiresAtMs: now + INVITE_TTL_MS, serverTimeMs: now
    } })
  })
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
  try {
    for (const kind of ['node', 'device'] as const) {
      await act(async () => root.render(<InviteDialog key={kind} target="target" hub={hub} kind={kind} close={() => {}}/>))
      await settle()
      const selector = document.querySelector('.hb-connection-invite v-select')!
      const values = (selector as unknown as {options: {value: string}[]}).options.map(option => option.value)
      expect(values).toEqual(['lan:192.168.1.10', 'lan:100.64.0.12', 'official', 'hub:hub_nas'])
      expect(document.querySelector('.hb-connection-invite code')?.textContent).toContain('192.168.1.10')
      act(() => { selector.dispatchEvent(new CustomEvent('change', {detail:{value:values[1]}})) })
      await settle()
      expect(manage).toHaveBeenLastCalledWith({action:'createInvite',kind,host:'100.64.0.12',hubId:'lan'},'target')
      expect(document.querySelector('.hb-connection-invite code')?.textContent).toContain('100.64.0.12/#pair=' + kind)
    }
  } finally {
    act(() => root.unmount())
  }
})

it('shows this browser’s current transport separately from the switches and the relay RTT', async () => {
  const { t } = await import('../../../../frontend/design-system/index.js')
  const { root, container } = mountContainer()
  const conn: connection.ConnectionSnapshot = {
    state: 'connected', wsUrl: 'wss://example.test/ws', serverInfo: null, error: null
  }
  const hub = makeHubStatus(Date.now(), {
    lanCandidates: [], directEnabled: true, officialOnline: true, officialRttMs: 1234
  })
  const controller: connection.HubStatusController = {
    busy: false, error: '', runManage: vi.fn(), refreshInvite: vi.fn(), clearActiveInvite: vi.fn()
  }
  function render(path?: HubStatus['connectionPath'], host = '', snapshot = conn, paused = false, directDiagnostics?: HubStatus['directDiagnostics']) {
    act(() => {
      connection.publishConnectionRuntime({
        conn: snapshot, reconnectPaused: paused, remote: true, connectionKey: 'session',
        localName: 'local', writableHosts: [], nodes: null, catalogItems: {}
      })
      root.render(<AccessSettingsTab unified host={host} conn={snapshot}
        controller={{ ...controller, status: { ...hub, connectionPath: path, directDiagnostics } }} onStateChange={() => {}}/>)
    })
    return container.querySelector('.hb-network-title [role="status"]')?.textContent
  }
  try {
    expect(render('official')).toContain(t('hub.official'))
    const toggle = container.querySelectorAll<HTMLElement>('.hb-network-row > v-button')[1]!
    act(() => toggle.click())
    expect(render('p2p')).toContain(t('hub.pathP2p'))
    expect(container.querySelector('.hb-network-body:not([hidden]) [data-testid="hub-official-card"]')).not.toBeNull()
    const stats = { attempts: 1, ipv4: true, ipv6: true, mdnsQuery: false, mdns: true, fullIce: false, srflx: false }
    expect(render('p2p-lan', '', conn, false, { ...stats, network: { family: 6, scope: 'lan' } }))
      .toContain(t('hub.pathLanP2p') + ' · IPv6')
    expect(render('p2p', '', conn, false, { ...stats, network: { family: 4, scope: 'public' } }))
      .toContain(t('hub.pathPublic') + ' · IPv4')
    expect(render('p2p-lan')).toContain(t('hub.pathLanP2p'))
    expect(render('p2p-lan')).not.toMatch(/1234|192\.168|example\.test/)
    expect(render('official')).toContain(t('hub.official'))
    expect(render('custom')).toContain(t('hub.pathCustom'))
    expect(render('lan')).toContain(t('hub.pathLan'))
    expect(render()).toContain(t('hub.pathUnknown'))
    expect(render('p2p', 'other')).toBeUndefined()
    expect(render('p2p', '', { ...conn, endpointKind: 'loopback' })).toContain(t('conn.local'))
    expect(render(undefined, '', { ...conn, endpointKind: 'ws' })).toContain(t('hub.pathWs'))
    const offline = { ...conn, state: 'reconnecting' as const }
    expect(render('p2p', '', offline)).toContain(t('conn.reconnecting'))
    expect(render('p2p', '', offline, true)).toContain(t('conn.pausedShort'))
    expect(controller.runManage).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    connection.resetConnectionRuntime()
  }
})

it('clears a stale route after a failed refresh and recovers on the next session event', async () => {
  const hub = makeHubStatus(Date.now(), { connectionPath: 'p2p', lanCandidates: [] })
  const refresh = vi.spyOn(connectionService, 'hubStatus')
    .mockResolvedValueOnce(ok(hub))
    .mockResolvedValueOnce(err(createHarborError('TIMEOUT', 'Status unavailable')))
    .mockResolvedValueOnce(ok({ ...hub, connectionPath: 'official' }))
  let notify!: () => void
  vi.spyOn(connectionService, 'onHubChanged').mockImplementation(cb => {
    notify = cb
    return () => {}
  })
  let controller!: connection.HubStatusController
  function Harness() {
    controller = useHubStatusController(true)
    return null
  }
  const { root } = mountContainer()
  try {
    await act(async () => { root.render(<Harness />) })
    expect(controller.status?.connectionPath).toBe('p2p')
    await act(async () => notify())
    expect(controller.status?.connectionPath).toBeUndefined()
    expect(controller.status?.nodeId).toBe(hub.nodeId)
    expect(controller.error).toBe('Status unavailable')
    await act(async () => notify())
    expect(controller.status?.connectionPath).toBe('official')
    expect(controller.error).toBe('')
    expect(refresh).toHaveBeenCalledTimes(3)
  } finally {
    act(() => root.unmount())
  }
})
