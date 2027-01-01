import { selectedNetwork } from './direct-network.js'
import { listenLocal } from './direct-mdns.js'
import {
  DIRECT_STUN,
  createPublicStunPeer,
  type DirectEvents,
  type DirectFactory
} from '@harbor/contracts'
import { RTCPeerConnection, debug } from 'werift'

// Full ICE requires signed capability agreement and explicit host rollout. werift has a separate default STUN switch even with an
// empty server list. No TURN, TCP candidates or media.
export const hostDirect: DirectFactory = events => createHostPeer(events)

export async function createHostPeer(events: Parameters<DirectFactory>[0], testPort?: number): ReturnType<DirectFactory> {
  if (!events.current()) throw Error('Direct attempt cancelled')
  debug.disable()
  if (events.fullIce && events.publicStun)
    return createPublicStunPeer(events, true, (attempt, url) =>
      createPeer(attempt, testPort ? 'stun:127.0.0.1:' + testPort : url))
  return createPeer(events, testPort ? 'stun:127.0.0.1:' + testPort : DIRECT_STUN)
}

function createPeer(events: DirectEvents, urls: string) {
  let responder: ReturnType<typeof listenLocal>
  const pc = new RTCPeerConnection({
    iceServers: events.fullIce ? [{ urls }] : [],
    // Give werift time to publish local candidates before the outer 1.5s deadline.
    iceStunGatherTimeout: events.publicStun ? 1.25 : 1.5,
    iceUseDefaultStunServer: false,
    iceLite: !events.fullIce,
    iceUseTcp: false,
    iceUseLinkLocalAddress: false,
    bundlePolicy: 'max-bundle'
  })
  const dc = pc.createDataChannel('harbors', { negotiated: true, ordered: true, id: 0 })
  pc.connectionStateChange.subscribe((state) => {
    if (['failed', 'disconnected', 'closed'].includes(state)) events.failed()
  })
  function network() {
    try {
      const pair = pc.iceTransports[0]?.getSelectedCandidatePair()
      if (!pair) return
      const { local, remote } = pair
      const lan = !!responder?.matchesPair(local.address, local.port, remote.address)
      return selectedNetwork(local.address, remote.address, local.type, lan)
    } catch {
      // Stats must never interrupt the active channel.
      return undefined
    }
  }
  dc.stateChanged.subscribe((state) => {
    if (state === 'open') responder?.close()
    if (state === 'open')
      events.open({
        network,
        isLan: () => network()?.scope === 'lan',
        send: (b) => dc.send(Buffer.from(b)),
        buffered: () => dc.bufferedAmount
      })
    if (state === 'closed' || state === 'closing') events.failed()
  })
  dc.onMessage.subscribe((data) => {
    if (typeof data === 'string') events.failed()
    else events.message(data)
  })
  return {
    sawLocalQuery: () => !!responder?.sawQuery(),
    async gather() {
      const offer = await pc.createOffer()
      if (events.publicStun && events.fullIce && !events.current()) throw Error('Direct attempt cancelled')
      await pc.setLocalDescription(offer)
    },
    async describe() {
      await this.gather()
      return this.finalize()
    },
    local: () => pc.localDescription?.sdp,
    finalize(sdp = pc.localDescription?.sdp) {
      if (!sdp) throw Error('Missing local offer')
      if (events.localName && events.current()) {
        try {
          responder = listenLocal(sdp, events.localName, events.current)
        } catch {
          /* Public-only fallback. */
        }
      }
      return responder ? sdp + '\r\n' + responder.candidate + '\r\n' : sdp
    },
    async accept(sdp: string) {
      await pc.setRemoteDescription({ type: 'answer', sdp })
    },
    shutdown() {
      responder?.close()
      return pc.close()
    },
    close() {
      void this.shutdown().catch(() => {})
    }
  }
}
