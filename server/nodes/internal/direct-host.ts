import { listenLocal } from './direct-mdns.js'
import type { DirectFactory } from '@harbor/contracts'
import { RTCPeerConnection, debug } from 'werift'

// Passive ICE Lite. werift has a separate default STUN switch even with an
// empty server list. No TURN, external STUN, TCP candidates or media.
export const hostDirect: DirectFactory = async (events) => {
  if (!events.current()) throw Error('Direct attempt cancelled')
  debug.disable()
  let responder: ReturnType<typeof listenLocal>
  const pc = new RTCPeerConnection({
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceLite: true,
    iceUseTcp: false,
    iceUseLinkLocalAddress: false,
    bundlePolicy: 'max-bundle'
  })
  const dc = pc.createDataChannel('harbors', { negotiated: true, ordered: true, id: 0 })
  pc.connectionStateChange.subscribe((state) => {
    if (['failed', 'disconnected', 'closed'].includes(state)) events.failed()
  })
  dc.stateChanged.subscribe((state) => {
    if (state === 'open') responder?.close()
    if (state === 'open')
      events.open({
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
    async describe() {
      await pc.setLocalDescription(await pc.createOffer())
      const sdp = pc.localDescription!.sdp
      if (events.localName && events.current()) {
        try {
          responder = listenLocal(sdp, events.localName, events.current)
        } catch {
          /* Public-only fallback. */
        }
      }
      return responder ? sdp + '\r\n' + responder.candidate + '\r\n' : sdp
    },
    async accept(sdp) {
      await pc.setRemoteDescription({ type: 'answer', sdp })
    },
    close() {
      responder?.close()
      void pc.close().catch(() => {})
    }
  }
}
