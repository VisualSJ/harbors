// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { buildPairUrl, generateEd25519KeyPair, nodeIdFromPublicKey, randomHex } from '@harbor/contracts'
import { HARBORS_OFFICIAL_SITE_URL, LanGate } from '../../../../frontend/app-shell/internal/LanGate.js'
import {
  resetHubClientMemoryForTests,
  resolveHubEndpointConfig,
  saveStoredHubTarget
} from '../../../../frontend/protocol-client/index.js'

function setupHubDom(url = 'https://relay.itharbors.com/') {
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
  const { root, container } = setupHubDom('https://relay.itharbors.com/')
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
    // Must not render any request-access form input, QR code, or open a useless WebSocket
    expect(container.querySelector('form')).toBeNull()
    expect(container.querySelector('#hb-lan-name')).toBeNull()
    expect(wsSpy).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
  }
})

it('shows the explicit host selector when multiple paired hosts exist and lets the user choose or remove hosts', () => {
  const { root, container } = setupHubDom('https://relay.itharbors.com/')
  const nodeA = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  const nodeB = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)

  saveStoredHubTarget({
    nodeId: nodeA,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
    pairedAtMs: 1_000,
    lastConnectedAtMs: 1_000,
    name: 'Studio Mac'
  })
  saveStoredHubTarget({
    nodeId: nodeB,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
    pairedAtMs: 2_000,
    lastConnectedAtMs: 2_000,
    name: 'Dev Server'
  })
  // Simulate opening a fresh tab where no host has been picked in sessionStorage yet
  sessionStorage.clear()
  resetHubClientMemoryForTests()

  // Stub WebSocket so clicking Connect doesn't reach out to network during unit test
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

    // Removing both hosts transitions cleanly back to the GitHub.io welcome window
    const cardA = container.querySelector(`[data-testid="hub-host-option-${nodeA.slice(0, 12)}"]`)
    const forgetBtnA = cardA?.querySelectorAll('button')[0]
    act(() => forgetBtnA?.click())
    const cardB = container.querySelector(`[data-testid="hub-host-option-${nodeB.slice(0, 12)}"]`)
    const forgetBtnB = cardB?.querySelectorAll('button')[0]
    act(() => forgetBtnB?.click())

    expect(container.querySelector('[data-testid="hub-welcome-gate"]')).not.toBeNull()
  } finally {
    act(() => root.unmount())
  }
})

it('selects the chosen host when clicking Connect in the host picker and enters pairing mode when visiting a #pair link', () => {
  const nodeA = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  const nodeB = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  const { root, container } = setupHubDom('https://relay.itharbors.com/')

  saveStoredHubTarget({
    nodeId: nodeA,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
    pairedAtMs: 1_000,
    name: 'Host Alpha'
  })
  saveStoredHubTarget({
    nodeId: nodeB,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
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
    const connectBtnA = cardA?.querySelectorAll('button')[1]
    act(() => connectBtnA?.click())

    expect(resolveHubEndpointConfig()).toMatchObject({
      mode: 'connect',
      targetNodeId: nodeA,
      targetName: 'Host Alpha'
    })

    // Navigating to a fresh #pair link immediately targets the invited node in 'pair' mode
    const nodeC = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
    const pairUrl = buildPairUrl({
      baseUrl: 'https://relay.itharbors.com',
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
  const { root } = setupHubDom('https://relay.itharbors.com/')
  saveStoredHubTarget({
    nodeId: nodeA,
    hubWsUrl: 'wss://relay.itharbors.com/ws',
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
