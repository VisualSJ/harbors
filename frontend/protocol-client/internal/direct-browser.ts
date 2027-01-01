import {
  DIRECT_STUN,
  createPublicStunPeer,
  type DirectEvents,
  type DirectFactory
} from '@harbor/contracts'

// Keep unverified platforms on the public path. In addition to this
// eligibility check require native mDNS host candidates at runtime.
export function supportsLocalIce(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    /(?:Macintosh|Android)/.test(navigator.userAgent) &&
    /(?:Headless)?Chrome\/\d+/.test(navigator.userAgent)
  )
}

export const browserDirect: DirectFactory = async (events) => {
  if (events.fullIce && events.publicStun) return createPublicStunPeer(events, false, createPeer)
  return createPeer(events, DIRECT_STUN)
}

function createPeer(events: DirectEvents, urls: string) {
  const pc = new RTCPeerConnection({ iceServers: events.fullIce ? [{ urls }] : [], iceCandidatePoolSize: 0 })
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
  let gatheringEnded = false
  let finishGather: (() => void) | undefined
  let fallback: ReturnType<typeof setTimeout> | undefined
  return {
    local() {
      gatheringEnded = true
      finishGather?.()
      return pc.localDescription?.sdp
    },
    async describe(sdp?: string) {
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
            if (dc.readyState === 'open') return
            if (candidate?.type !== 'host' || !candidate.address?.endsWith('.local')) return
            pc.onicecandidate = null
            add(local)
          }
          fallback = setTimeout(() => {
            // Keep listening for a late native mDNS candidate while ICE is still connecting.
            if (dc.readyState !== 'open') for (const line of candidates) if (line !== local) add(line)
          }, 1500)
        }
      }
      await pc.setRemoteDescription({ type: 'offer', sdp })
      if (events.publicStun && events.fullIce && !events.current()) throw Error('Direct attempt cancelled')
      const answer = await pc.createAnswer()
      if (events.publicStun && events.fullIce && !events.current()) throw Error('Direct attempt cancelled')
      await pc.setLocalDescription(answer)
      if (!events.fullIce) return answer.sdp!
      // Bound STUN gathering even on networks silently dropping UDP.
      if (!gatheringEnded && pc.iceGatheringState !== 'complete' && events.current()) {
        await new Promise<void>(resolve => {
          const timer = events.publicStun ? undefined : setTimeout(done, 1500)
          function done() {
            clearTimeout(timer)
            pc.onicegatheringstatechange = null
            finishGather = undefined
            resolve()
          }
          finishGather = done
          pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') done() }
        })
      }
      return pc.localDescription?.sdp ?? answer.sdp!
    },
    async accept(_answer: string) {
      throw Error('Unexpected answer')
    },
    close() {
      gatheringEnded = true
      finishGather?.()
      clearTimeout(fallback)
      pc.onicecandidate = null
      pc.close()
    }
  }
}

// Network events accelerate recovery independently of the relay retry timer.
export function watchNetwork(retry: () => void) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const connection = (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection
  let timer: ReturnType<typeof setTimeout> | undefined
  let next = 0
  let networkType = connection?.type
  function networkChanged() {
    // Effective bandwidth or RTT changes on the same link need no restart.
    if (connection?.type && networkType === connection.type) return
    networkType = connection?.type
    changed()
  }
  function changed() {
    clearTimeout(timer)
    if (document.hidden || navigator.onLine === false) return
    timer = setTimeout(() => {
      if (document.hidden || navigator.onLine === false) return
      next = Date.now() + 11000
      retry()
    }, Math.max(850, next - Date.now()))
  }
  window.addEventListener('online', changed)
  window.addEventListener('offline', changed)
  window.addEventListener('pageshow', changed)
  document.addEventListener('visibilitychange', changed)
  connection?.addEventListener('change', networkChanged)
  return () => {
    clearTimeout(timer)
    window.removeEventListener('online', changed)
    window.removeEventListener('offline', changed)
    window.removeEventListener('pageshow', changed)
    document.removeEventListener('visibilitychange', changed)
    connection?.removeEventListener('change', networkChanged)
  }
}
