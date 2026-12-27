import type { DirectFactory } from '@harbor/contracts'

export const browserDirect: DirectFactory = async (events) => {
  const pc = new RTCPeerConnection({ iceServers: [], iceCandidatePoolSize: 0 })
  pc.onconnectionstatechange = () => {
    if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) events.failed()
  }
  const dc = pc.createDataChannel('harbors', { negotiated: true, ordered: true, id: 0 })
  dc.binaryType = 'arraybuffer'
  dc.onopen = () =>
    events.open({
      send: (b) => dc.send(b as Uint8Array<ArrayBuffer>),
      buffered: () => dc.bufferedAmount
    })
  dc.onmessage = (ev) => events.message(new Uint8Array(ev.data))
  dc.onerror = dc.onclose = events.failed
  return {
    async describe(sdp) {
      await pc.setRemoteDescription({ type: 'offer', sdp })
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      return answer.sdp!
    },
    async accept() {
      throw Error('Unexpected answer')
    },
    close() {
      pc.close()
    }
  }
}
