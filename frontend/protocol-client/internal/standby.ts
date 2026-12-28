import {
  BINARY_RELAY, COMPAT_PROTOCOL_TAG, GATEWAY_WIRE_VERSION, HUB_CAPABILITIES,
  MAX_HUB_FRAME_BYTES, intersectCapabilities, isValidHex64, matchesHubWelcome,
  parseCompatHello, type HubServerMessage
} from '@harbor/contracts'
import { foreground, onWake } from './retry.js'

// Re-establish gateway admission only. The owner verifies the original
// encrypted session before enabling fallback and retains all business state.
export function standbyRelay(session: {
  signer: { publicKey: string; sign(message: string): Promise<string> }
  hubWsUrl: string
  deviceId: string
  targetNodeId: string
  maxFrameBytes: number
}, hooks: {
  current(): boolean
  healthy(): boolean
  fail(): void
  adopt(socket: WebSocket): void
  timeout(): void
}) {
  const { targetNodeId } = session
  let standby: WebSocket | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let waitForWake: (() => void) | undefined
  let attempts = 0
  function cancelStandby() {
    waitForWake?.()
    waitForWake = undefined
    clearTimeout(retryTimer)
    retryTimer = undefined
    const old = standby
    standby = undefined
    old?.close()
  }
  function repair() {
    if (!hooks.current() || standby || retryTimer || waitForWake) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (!hooks.current()) return
      if (!hooks.healthy()) return hooks.fail()
      if (!foreground()) {
        waitForWake = onWake(() => {
          cancelStandby()
          repair()
        })
        return
      }
      let candidate: WebSocket
      try { candidate = new WebSocket(session.hubWsUrl) } catch { return repair() }
      standby = candidate
      candidate.binaryType = 'arraybuffer'
      const current = () => standby === candidate && hooks.current()
      const failed = () => {
        if (!current()) return
        cancelStandby()
        repair()
      }
      retryTimer = setTimeout(failed, 10000)
      candidate.onclose = candidate.onerror = failed
      let expected: { wireVersion: number; effectiveCapabilities: readonly string[]; maxFrameBytes: number } | undefined
      let version = 0
      candidate.onmessage = async event => {
        if (!current()) return
        try {
          const msg = JSON.parse(event.data) as HubServerMessage
          if (msg.type === 'hub.challenge' && !version && isValidHex64(msg.nonce)) {
            const localVersion = GATEWAY_WIRE_VERSION
            const parsed = parseCompatHello({ compatTag: msg.compatTag, protocolVersion: msg.protocolVersion,
              capabilities: msg.capabilities, maxFrameBytes: msg.maxFrameBytes }, { layer: 'hub', localVersion })
            if (!parsed.ok) return failed()
            const effectiveCapabilities = intersectCapabilities(HUB_CAPABILITIES, parsed.value.capabilities)
            if (!effectiveCapabilities.includes(BINARY_RELAY) || !effectiveCapabilities.includes('e2ee-relay')) return failed()
            const maxFrameBytes = Math.min(MAX_HUB_FRAME_BYTES, parsed.value.maxFrameBytes ?? MAX_HUB_FRAME_BYTES)
            if (maxFrameBytes < session.maxFrameBytes) return failed()
            version = parsed.value.protocolVersion
            const signature = await session.signer.sign(`harbor-hub-client-v1:${msg.nonce}:${session.deviceId}:${targetNodeId}`)
            if (!current()) return
            if (!foreground()) return failed()
            expected = { wireVersion: Math.min(localVersion, version), effectiveCapabilities, maxFrameBytes }
            candidate.send(JSON.stringify({ type: 'hub.auth_client', clientId: session.deviceId,
              publicKey: session.signer.publicKey, signature, targetNodeId, compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: localVersion, capabilities: HUB_CAPABILITIES, maxFrameBytes: MAX_HUB_FRAME_BYTES }))
            return
          }
          if (msg.type !== 'hub.welcome' || !expected || !matchesHubWelcome(msg, expected, 'client', session.deviceId, version)
              || !hooks.healthy()) return failed()
          clearTimeout(retryTimer)
          standby = undefined
          retryTimer = setTimeout(() => {
            if (hooks.current()) hooks.timeout()
          }, 10000)
          hooks.adopt(candidate)
        } catch { failed() }
      }
    }, Math.min(30000, 1500 * 2 ** Math.min(attempts++, 5)))
  }
  return {
    repair, cancel: cancelStandby,
    verified() {
      cancelStandby()
      attempts = 0
    }
  }
}
