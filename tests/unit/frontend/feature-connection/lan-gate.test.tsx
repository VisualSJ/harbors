// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  buildPairUrl,
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeE2eeTranscriptHash,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  HUB_CAPABILITIES,
  nodeIdFromPublicKey,
  randomHex,
  signE2eeTranscript
} from '@harbor/contracts'
import { HARBORS_OFFICIAL_SITE_URL, LanGate } from '../../../../frontend/feature-connection/index.js'
import {
  resetHubClientMemoryForTests,
  resolveHubEndpointConfig,
  saveStoredHubTarget
} from '../../../../frontend/protocol-client/index.js'

function setupHubDom(url = 'https://shared.example.test/') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const parsed = new URL(url)
  window.history.replaceState(null, '', parsed.pathname + parsed.search + parsed.hash)
  document.head.innerHTML = '<meta name="harbor-access" content="hub">'
  document.body.innerHTML = ''
  localStorage.clear()
  sessionStorage.clear()
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  return { root, container }
}

afterEach(() => {
  resetHubClientMemoryForTests()
  document.head.innerHTML = ''
  document.body.innerHTML = ''
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

it('renders the GitHub.io welcome guide window instead of a dead-end request-access form on bare Hub visits', () => {
  const { root, container } = setupHubDom('https://shared.example.test/')
  const wsSpy = vi.fn()
  vi.stubGlobal('WebSocket', wsSpy)

  try {
    act(() => {
      root.render(
        <LanGate>
          <div data-testid="workbench">Workbench</div>
        </LanGate>
      )
    })

    expect(container.querySelector('[data-testid="hub-welcome-gate"]')).not.toBeNull()
    const cta = container.querySelector<HTMLAnchorElement>('[data-testid="hub-welcome-cta"]')
    expect(cta).not.toBeNull()
    expect(cta?.getAttribute('href')).toBe(HARBORS_OFFICIAL_SITE_URL)
    expect(container.querySelector('form')).toBeNull()
    expect(container.querySelector('#hb-lan-name')).toBeNull()
    expect(wsSpy).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
  }
})

it('shows the explicit host selector when multiple paired hosts exist and lets the user choose or remove hosts', () => {
  const { root, container } = setupHubDom('https://shared.example.test/')
  const nodeA = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  const nodeB = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)

  saveStoredHubTarget({
    nodeId: nodeA,
    hubWsUrl: 'wss://shared.example.test/ws',
    pairedAtMs: 1_000,
    lastConnectedAtMs: 1_000,
    name: 'Studio Mac'
  })
  saveStoredHubTarget({
    nodeId: nodeB,
    hubWsUrl: 'wss://shared.example.test/ws',
    pairedAtMs: 2_000,
    lastConnectedAtMs: 2_000,
    name: 'Dev Server'
  })
  sessionStorage.clear()
  resetHubClientMemoryForTests()

  vi.stubGlobal(
    'WebSocket',
    class FakeWs {
      readyState = 0
      close() {
        this.readyState = 3
      }
    }
  )

  try {
    act(() => {
      root.render(
        <LanGate>
          <div data-testid="workbench">Workbench</div>
        </LanGate>
      )
    })

    const picker = container.querySelector('[data-testid="hub-host-picker-gate"]')
    expect(picker).not.toBeNull()
    expect(picker?.textContent).toContain('Studio Mac')
    expect(picker?.textContent).toContain('Dev Server')

    const cardA = container.querySelector(`[data-testid="hub-host-option-${nodeA.slice(0, 12)}"]`)
    const forgetBtnA = cardA?.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')[0]
    act(() => forgetBtnA?.click())
    const cardB = container.querySelector(`[data-testid="hub-host-option-${nodeB.slice(0, 12)}"]`)
    const forgetBtnB = cardB?.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')[0]
    act(() => forgetBtnB?.click())

    expect(container.querySelector('[data-testid="hub-welcome-gate"]')).not.toBeNull()
  } finally {
    act(() => root.unmount())
  }
})

it('selects the chosen host when clicking Connect in the host picker and enters pairing mode when visiting a #pair link', () => {
  const nodeA = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  const nodeB = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  const { root, container } = setupHubDom('https://shared.example.test/')

  saveStoredHubTarget({
    nodeId: nodeA,
    hubWsUrl: 'wss://shared.example.test/ws',
    pairedAtMs: 1_000,
    name: 'Host Alpha'
  })
  saveStoredHubTarget({
    nodeId: nodeB,
    hubWsUrl: 'wss://shared.example.test/ws',
    pairedAtMs: 2_000,
    name: 'Host Beta'
  })
  sessionStorage.clear()
  resetHubClientMemoryForTests()

  vi.stubGlobal(
    'WebSocket',
    class FakeWs {
      readyState = 0
      close() {
        this.readyState = 3
      }
    }
  )

  try {
    act(() => {
      root.render(
        <LanGate>
          <div>Workbench</div>
        </LanGate>
      )
    })

    const cardA = container.querySelector(`[data-testid="hub-host-option-${nodeA.slice(0, 12)}"]`)
    const connectBtnA = cardA?.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')[1]
    act(() => connectBtnA?.click())

    expect(resolveHubEndpointConfig()).toMatchObject({
      mode: 'connect',
      targetNodeId: nodeA,
      targetName: 'Host Alpha'
    })

    const nodeC = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
    const pairUrl = buildPairUrl({
      baseUrl: 'https://shared.example.test',
      nodeId: nodeC,
      inviteId: 'inv_1234567890',
      oneTimeSecret: randomHex(32)
    })
    act(() => {
      window.location.hash = new URL(pairUrl).hash
      window.dispatchEvent(new Event('hashchange'))
    })
    expect(resolveHubEndpointConfig()).toMatchObject({
      mode: 'pair',
      targetNodeId: nodeC,
      inviteId: 'inv_1234567890'
    })
  } finally {
    act(() => root.unmount())
  }
})

it('ignores ordinary workbench route hashchanges and does not open new sockets or disturb pairing state', () => {
  const nodeA = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  const { root } = setupHubDom('https://shared.example.test/')
  saveStoredHubTarget({
    nodeId: nodeA,
    hubWsUrl: 'wss://shared.example.test/ws',
    pairedAtMs: 1_000,
    name: 'Host Alpha'
  })

  const openedSockets: unknown[] = []
  vi.stubGlobal(
    'WebSocket',
    class FakeWs {
      readyState = 0
      constructor() {
        openedSockets.push(this)
      }
      close() {
        this.readyState = 3
      }
    }
  )

  try {
    act(() => {
      root.render(
        <LanGate>
          <div>Workbench</div>
        </LanGate>
      )
    })
    const initialCount = openedSockets.length

    act(() => {
      window.location.hash = '#/project/ws-1/session/sess-1'
      window.dispatchEvent(new Event('hashchange'))
      window.location.hash = '#/plugin/harbor.tasks'
      window.dispatchEvent(new Event('hashchange'))
    })

    expect(openedSockets.length).toBe(initialCount)
    expect(resolveHubEndpointConfig()).toMatchObject({
      mode: 'connect',
      targetNodeId: nodeA
    })
  } finally {
    act(() => root.unmount())
  }
})

it('renders a stable expired-link screen (without unpaired form, unavailable retry loop, or jumping away) when opening an expired #pair link', async () => {
  vi.useFakeTimers()
  const hostKey = generateEd25519KeyPair()
  const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
  const pairUrl = buildPairUrl({
    baseUrl: 'https://shared.example.test',
    nodeId: targetNodeId,
    inviteId: 'inv_expired_gate_1',
    oneTimeSecret: randomHex(32)
  })
  const { root, container } = setupHubDom(pairUrl)

  const openedSockets: unknown[] = []
  vi.stubGlobal(
    'WebSocket',
    class ExpiredGateWs {
      static OPEN = 1
      readyState = 1
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null

      constructor() {
        openedSockets.push(this)
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.challenge',
              nonce: randomHex(16),
              serverTimeMs: Date.now(),
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: COMPAT_PROTOCOL_VERSION,
              capabilities: [...HUB_CAPABILITIES]
            })
          })
        })
      }

      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>
        if (msg.type === 'hub.auth_client') {
          queueMicrotask(() => {
            this.readyState = 3
            this.onclose?.({ code: 4001, reason: 'invite_expired' })
          })
        }
      }

      close() {
        this.readyState = 3
      }
    }
  )

  try {
    act(() => {
      root.render(
        <LanGate>
          <div data-testid="workbench">Workbench</div>
        </LanGate>
      )
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })

    expect(container.querySelector('[data-testid="hub-pair-expired"]')).not.toBeNull()
    expect(container.querySelector('#hb-lan-name')).toBeNull()
    expect(container.querySelector('[data-testid="hub-welcome-gate"]')).toBeNull()
    expect(openedSockets).toHaveLength(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(openedSockets).toHaveLength(1)
    expect(container.querySelector('[data-testid="hub-pair-expired"]')).not.toBeNull()

    const backBtn = container.querySelector<HTMLButtonElement>('[data-testid="hub-pair-expired"] :is(button, v-button)')
    expect(backBtn).not.toBeNull()
    act(() => backBtn?.click())
    expect(container.querySelector('[data-testid="hub-welcome-gate"]')).not.toBeNull()
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
  }
})

it('keeps the denied pairing notice mounted without unmounting when the host rejects the request', async () => {
  vi.useFakeTimers()
  const hostKey = generateEd25519KeyPair()
  const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
  const pairUrl = buildPairUrl({
    baseUrl: 'https://shared.example.test',
    nodeId: targetNodeId,
    inviteId: 'inv_denied_gate_1',
    oneTimeSecret: randomHex(32)
  })
  const { root, container } = setupHubDom(pairUrl)

  vi.stubGlobal(
    'WebSocket',
    class DeniedGateWs {
      static OPEN = 1
      readyState = 1
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null
      clientId = ''

      constructor() {
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.challenge',
              nonce: randomHex(16),
              serverTimeMs: Date.now(),
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: COMPAT_PROTOCOL_VERSION,
              capabilities: [...HUB_CAPABILITIES]
            })
          })
        })
      }

      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>
        if (msg.type === 'hub.auth_client') {
          this.clientId = String(msg.clientId)
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.welcome',
                compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
                effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024,
                connectionId: 'hc_gate_deny',
                actorId: this.clientId,
                role: 'client',
                serverTimeMs: Date.now()
              })
            })
          })
          return
        }
        if (msg.type !== 'hub.relay') return
        const payload = msg.payload as Record<string, unknown>
        const channelId = String(msg.channelId)
        if (payload.kind === 'e2ee.init') {
          const respEph = generateX25519KeyPair()
          const respNonce = randomHex(32)
          const initiatorPublicKey = String(payload.initiatorPublicKey)
          const initiatorId = nodeIdFromPublicKey(initiatorPublicKey)
          const canonicalHubKey = `lan:${targetNodeId}`
          const transcriptHash = computeE2eeTranscriptHash({
            version: 2,
            initiatorId,
            initiatorPublicKey,
            initiatorEphPublicKey: String(payload.ephPublicKey),
            initiatorNonce: String(payload.nonce),
            responderNodeId: targetNodeId,
            responderPublicKey: hostKey.publicKey,
            responderEphPublicKey: respEph.publicKey,
            responderNonce: respNonce,
            initiatorKind: 'device',
            channelId,
            inviteId: typeof payload.inviteId === 'string' ? payload.inviteId : undefined,
            canonicalHubKey,
            compatTag: COMPAT_PROTOCOL_TAG,
            wireVersion: COMPAT_PROTOCOL_VERSION,
            effectiveCapabilities: [...CLIENT_CAPABILITIES]
          })
          const signature = signE2eeTranscript('responder', transcriptHash, hostKey.secretKey)
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: targetNodeId,
                toId: initiatorId,
                channelId,
                payload: {
                  kind: 'e2ee.resp',
                  responderNodeId: targetNodeId,
                  responderPublicKey: hostKey.publicKey,
                  ephPublicKey: respEph.publicKey,
                  nonce: respNonce,
                  signature,
                  transcriptVersion: 2,
                  canonicalHubKey,
                  compatTag: COMPAT_PROTOCOL_TAG,
                  protocolVersion: COMPAT_PROTOCOL_VERSION,
                  wireVersion: COMPAT_PROTOCOL_VERSION,
                  capabilities: [...CLIENT_CAPABILITIES]
                }
              })
            })
          })
        } else if (payload.kind === 'e2ee.auth') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: targetNodeId,
                toId: this.clientId,
                channelId,
                payload: { kind: 'e2ee.state', state: 'denied' }
              })
            })
          })
        }
      }

      close() {
        this.readyState = 3
      }
    }
  )

  try {
    act(() => {
      root.render(
        <LanGate>
          <div data-testid="workbench">Workbench</div>
        </LanGate>
      )
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })

    expect(container.querySelector('[data-testid="hub-pair-denied"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="hub-welcome-gate"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
  }
})

it('lets an already-paired device open an old #pair link and seamlessly enter the workbench without re-pairing', async () => {
  vi.useFakeTimers()
  const hostKey = generateEd25519KeyPair()
  const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
  const stalePairUrl = buildPairUrl({
    baseUrl: 'https://shared.example.test',
    nodeId: targetNodeId,
    inviteId: 'inv_old_already_paired',
    oneTimeSecret: randomHex(32)
  })
  const { root, container } = setupHubDom(stalePairUrl)
  saveStoredHubTarget({
    nodeId: targetNodeId,
    hubWsUrl: 'wss://shared.example.test/ws',
    pairedAtMs: 1_000,
    name: 'Studio Mac'
  })

  vi.stubGlobal(
    'WebSocket',
    class PairedAutoEnterWs {
      static OPEN = 1
      readyState = 1
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null
      clientId = ''

      constructor() {
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.challenge',
              nonce: randomHex(16),
              serverTimeMs: Date.now(),
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: COMPAT_PROTOCOL_VERSION,
              capabilities: [...HUB_CAPABILITIES]
            })
          })
        })
      }

      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>
        if (msg.type === 'hub.auth_client') {
          this.clientId = String(msg.clientId)
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.welcome',
                compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
                effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024,
                connectionId: 'hc_paired_gate',
                actorId: this.clientId,
                role: 'client',
                serverTimeMs: Date.now()
              })
            })
          })
          return
        }
        if (msg.type !== 'hub.relay') return
        const payload = msg.payload as Record<string, unknown>
        const channelId = String(msg.channelId)
        if (payload.kind === 'e2ee.init') {
          const respEph = generateX25519KeyPair()
          const respNonce = randomHex(32)
          const initiatorPublicKey = String(payload.initiatorPublicKey)
          const initiatorId = nodeIdFromPublicKey(initiatorPublicKey)
          const canonicalHubKey = `lan:${targetNodeId}`
          const transcriptHash = computeE2eeTranscriptHash({
            version: 2,
            initiatorId,
            initiatorPublicKey,
            initiatorEphPublicKey: String(payload.ephPublicKey),
            initiatorNonce: String(payload.nonce),
            responderNodeId: targetNodeId,
            responderPublicKey: hostKey.publicKey,
            responderEphPublicKey: respEph.publicKey,
            responderNonce: respNonce,
            initiatorKind: 'device',
            channelId,
            inviteId: typeof payload.inviteId === 'string' ? payload.inviteId : undefined,
            canonicalHubKey,
            compatTag: COMPAT_PROTOCOL_TAG,
            wireVersion: COMPAT_PROTOCOL_VERSION,
            effectiveCapabilities: [...CLIENT_CAPABILITIES]
          })
          const signature = signE2eeTranscript('responder', transcriptHash, hostKey.secretKey)
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: targetNodeId,
                toId: initiatorId,
                channelId,
                payload: {
                  kind: 'e2ee.resp',
                  responderNodeId: targetNodeId,
                  responderName: 'Studio Mac',
                  responderPublicKey: hostKey.publicKey,
                  ephPublicKey: respEph.publicKey,
                  nonce: respNonce,
                  signature,
                  transcriptVersion: 2,
                  canonicalHubKey,
                  compatTag: COMPAT_PROTOCOL_TAG,
                  protocolVersion: COMPAT_PROTOCOL_VERSION,
                  wireVersion: COMPAT_PROTOCOL_VERSION,
                  capabilities: [...CLIENT_CAPABILITIES]
                }
              })
            })
          })
        } else if (payload.kind === 'e2ee.auth') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'hub.relay',
                fromId: targetNodeId,
                toId: this.clientId,
                payload: { kind: 'e2ee.state', state: 'authorized' },
                channelId
              })
            })
          })
        }
      }

      close() {
        this.readyState = 3
      }
    }
  )

  try {
    act(() => {
      root.render(
        <LanGate>
          <div data-testid="workbench">Workbench</div>
        </LanGate>
      )
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })

    expect(container.querySelector('[data-testid="workbench"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="hub-pair-expired"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
  }
})

it.each(['paused', 'protocol'])('keeps a single remove action without implying revocation on %s', async mode => {
  const { root, container } = setupHubDom()
  const { connectionService } = await import('../../../../frontend/state-connection/index.js')
  vi.stubGlobal('isSecureContext', true)
  saveStoredHubTarget({ nodeId: 'e'.repeat(64), hubWsUrl: 'wss://' + location.host + '/ws', pairedAtMs: 1 })
  const watch = vi.spyOn(connectionService, 'watchAccess').mockImplementation(update => {
    update(mode === 'paused' ? { paused: true, failed: true } :
      { failed: true, versionMismatch: true, access: { state: 'authorized' } })
    return { dispose: vi.fn(), wake: vi.fn(), sleep: vi.fn(), request: vi.fn(), resume: vi.fn() }
  })
  try {
    await act(async () => root.render(<LanGate><div>workbench</div></LanGate>))
    expect(container.textContent).not.toMatch(/授权已失效|no longer has access/)
    const remove = [...container.querySelectorAll('v-button')].filter(el => /移除|Remove/.test(el.textContent ?? ''))
    expect(remove).toHaveLength(1)
    act(() => (remove[0] as HTMLElement).click())
    expect(resolveHubEndpointConfig().targetNodeId).toBeNull()
  } finally { act(() => root.unmount()); watch.mockRestore() }
})
