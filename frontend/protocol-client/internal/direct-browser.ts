import type { DirectFactory } from '@harbor/contracts'

// Keep unverified platforms on the public path. In addition to this
// eligibility check require native mDNS host candidates at runtime.
export function supportsLocalIce(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    /Macintosh/.test(navigator.userAgent) &&
    /(?:Headless)?Chrome\/\d+/.test(navigator.userAgent)
  )
}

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
  let fallback: ReturnType<typeof setTimeout> | undefined
  return {
    async describe(sdp) {
      // Only pass an already validated alias to the native ICE resolver.
      // Give LAN checks a short lead; never look up a hostname via fetch/DNS.
      if (events.localName && sdp) {
        const candidates = sdp.split('\r\n').filter((line) => line.startsWith('a=candidate:'))
        const local = candidates.find((line) => line.split(' ')[4] === events.localName)
        if (local) {
          sdp = sdp.replace(/^a=candidate:.*\r\n/gm, '')
          const add = (line: string) => {
            if (events.current())
              void pc.addIceCandidate({ candidate: line.slice(2), sdpMid: '0' }).catch(() => {})
          }
          pc.onicecandidate = ({ candidate }) => {
            if (candidate?.type !== 'host' || !candidate.address?.endsWith('.local')) return
            pc.onicecandidate = null
            add(local)
          }
          fallback = setTimeout(() => {
            pc.onicecandidate = null
            if (dc.readyState !== 'open') for (const line of candidates) if (line !== local) add(line)
          }, 750)
        }
      }
      await pc.setRemoteDescription({ type: 'offer', sdp })
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      return answer.sdp!
    },
    async accept() {
      throw Error('Unexpected answer')
    },
    close() {
      clearTimeout(fallback)
      pc.onicecandidate = null
      pc.close()
    }
  }
}
