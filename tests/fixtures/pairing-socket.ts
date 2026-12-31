import {
  CLIENT_CAPABILITIES, COMPAT_PROTOCOL_TAG, COMPAT_PROTOCOL_VERSION, HUB_CAPABILITIES,
  computeE2eeTranscriptHash, generateX25519KeyPair, nodeIdFromPublicKey, randomHex, signE2eeTranscript,
  type generateEd25519KeyPair
} from '@harbor/contracts'

// Only the peer is simulated. The actual client processes the challenge and pairing state.
export function pairingSocket({
  hostKey, canonicalHubKey, state, reason, authFrames
}: {
  hostKey: ReturnType<typeof generateEd25519KeyPair>
  canonicalHubKey: string
  state: 'authorized' | 'denied'
  reason?: string
  authFrames?: Record<string, unknown>[]
}) {
  const targetNodeId = nodeIdFromPublicKey(hostKey.publicKey)
  return class PairingSocket {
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
        authFrames?.push(msg)
        this.clientId = String(msg.clientId)
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hub.welcome',
              compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
              effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024,
              connectionId: 'hc_pairing',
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
                responderName: state === 'authorized' ? 'Studio Mac' : undefined,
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
              payload: { kind: 'e2ee.state', state, reason }
            })
          })
        })
      }
    }

    close() {
      this.readyState = 3
    }
  }
}
