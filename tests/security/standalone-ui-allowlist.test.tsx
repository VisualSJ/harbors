// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import {
  buildPairUrl,
  generateEd25519KeyPair,
  nodeIdFromPublicKey,
  randomHex
} from '@harbor/contracts'
import { LanGate } from '../../frontend/feature-connection/index.js'
import {
  listAuthorizedRelays,
  resetHubClientMemoryForTests,
  resetRelayAllowlistForTests
} from '../../frontend/protocol-client/index.js'

function setupStandaloneDom(url = 'https://app.itharbors.com/') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const parsed = new URL(url)
  window.history.replaceState(null, '', parsed.pathname + parsed.search + parsed.hash)
  document.head.innerHTML =
    '<meta name="harbor-access" content="hub"><meta name="harbor-mode" content="standalone-relay">'
  document.body.innerHTML = ''
  localStorage.clear()
  sessionStorage.clear()
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  return { root, container }
}

afterEach(() => {
  resetRelayAllowlistForTests()
  resetHubClientMemoryForTests()
  document.head.innerHTML = ''
  document.body.innerHTML = ''
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

it('shows cross-origin re-pairing guidance and supports adding/removing custom wss Relays with CSP reload notice', () => {
  const { root, container } = setupStandaloneDom('https://app.itharbors.com/')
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

    // Cross-origin re-pairing guidance clearly visible on welcome screen
    expect(container.querySelector('[data-testid="hub-cross-origin-hint"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="hub-cross-origin-reauth"]')).not.toBeNull()
    expect(wsSpy).not.toHaveBeenCalled()

    // Open custom Relay manager
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="standalone-relay-toggle"]')
    expect(toggle).not.toBeNull()
    act(() => toggle!.click())
    expect(container.querySelector('[data-testid="standalone-relay-manager"]')).not.toBeNull()

    // Public plaintext ws:// is rejected with inline error
    const host = container.querySelector<HTMLElementTagNameMap['v-input']>('#hb-relay-url-input')!
    const input = host.shadowRoot!.querySelector('input')!
    const form = container.querySelector<HTMLFormElement>('.hb-relay-form')!
    const setReactInput = (el: HTMLInputElement, val: string) => {
      el.value = val
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }

    act(() => {
      setReactInput(input, 'ws://insecure.relay.example/ws')
    })
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(host.value).toBe('ws://insecure.relay.example/ws')
    expect(container.querySelector('[data-testid="relay-input-error"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="relay-confirm-box"]')).toBeNull()

    // Valid wss:// Relay requires explicit domain confirmation before persisting
    act(() => {
      setReactInput(input, 'wss://my-relay.example.com/ws')
    })
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    const confirmBox = container.querySelector('[data-testid="relay-confirm-box"]')
    expect(confirmBox).not.toBeNull()
    expect(confirmBox!.textContent).toContain('wss://my-relay.example.com')
    expect(listAuthorizedRelays()).toHaveLength(0)

    const confirmBtn = container.querySelector<HTMLButtonElement>('[data-testid="relay-add-confirm"]')!
    act(() => confirmBtn.click())
    expect(listAuthorizedRelays().map((r) => r.origin)).toEqual(['wss://my-relay.example.com'])
    expect(container.querySelector('[data-testid="relay-csp-reload-hint"]')).not.toBeNull()

    // Remove the authorized Relay
    const removeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="relay-remove-wss://my-relay.example.com"]'
    )!
    act(() => removeBtn.click())
    expect(listAuthorizedRelays()).toHaveLength(0)
  } finally {
    act(() => root.unmount())
  }
})

it('blocks unauthorized Relay #pair links before creating WebSocket and prompts explicit user confirmation', () => {
  const targetNodeId = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  const pairUrl = buildPairUrl({
    baseUrl: 'https://app.itharbors.com',
    nodeId: targetNodeId,
    inviteId: 'inv_unauth_relay_1',
    oneTimeSecret: randomHex(32),
    hubWsUrl: 'wss://custom.relay.example/ws'
  })
  const { root, container } = setupStandaloneDom(pairUrl)

  const wsSpy = vi.fn().mockImplementation(function FakeWs(this: { readyState: number; close: () => void }) {
    this.readyState = 0
    this.close = () => {
      this.readyState = 3
    }
  })
  vi.stubGlobal('WebSocket', wsSpy)

  try {
    act(() => {
      root.render(
        <LanGate>
          <div data-testid="workbench">Workbench</div>
        </LanGate>
      )
    })

    // Blocked BEFORE opening any WebSocket!
    const gate = container.querySelector('[data-testid="relay-unauthorized-gate"]')
    expect(gate).not.toBeNull()
    expect(gate!.textContent).toContain('wss://custom.relay.example')
    expect(wsSpy).not.toHaveBeenCalled()

    // Confirming explicitly adds the Relay to allowlist and unblocks the pairing view
    const confirmBtn = container.querySelector<HTMLButtonElement>('[data-testid="relay-authorize-confirm"]')!
    act(() => confirmBtn.click())
    expect(listAuthorizedRelays().map((r) => r.origin)).toEqual(['wss://custom.relay.example'])
    expect(container.querySelector('[data-testid="relay-unauthorized-gate"]')).toBeNull()
    expect(container.querySelector('[data-testid="relay-csp-reload-hint"]')).not.toBeNull()
  } finally {
    act(() => root.unmount())
  }
})

it('hard-blocks plaintext ws:// #pair links in standalone mode without offering an authorize bypass button', () => {
  const targetNodeId = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
  const pairUrl = buildPairUrl({
    baseUrl: 'https://app.itharbors.com',
    nodeId: targetNodeId,
    inviteId: 'inv_plain_ws_1',
    oneTimeSecret: randomHex(32),
    hubWsUrl: 'ws://public.relay.example/ws'
  })
  const { root, container } = setupStandaloneDom(pairUrl)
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

    expect(container.querySelector('[data-testid="relay-unauthorized-gate"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="relay-authorize-confirm"]')).toBeNull()
    expect(wsSpy).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
  }
})
