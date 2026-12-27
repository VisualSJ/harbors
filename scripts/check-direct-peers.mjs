// Transport feasibility only. No nodes state, real relay, pairing or permissions.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { createDirectPath, createE2eeChannel, NODE_CAPABILITIES, DIRECT } from '@harbor/contracts'
import { hostDirect } from '../server/dist/nodes/internal/direct-host.js'

const { RTCPeerConnection, debug } = createRequire(new URL('../server/package.json', import.meta.url))('werift')
debug.disable()
assert.ok(!NODE_CAPABILITIES.includes(DIRECT))
const keyA = randomBytes(32),
  keyB = randomBytes(32)
const messages = []
let relayFrames = 0
async function activePeer(events) {
  const pc = new RTCPeerConnection({
    iceServers: [],
    iceLite: false,
    iceUseDefaultStunServer: false,
    iceUseTcp: false,
    iceUseLinkLocalAddress: false,
    bundlePolicy: 'max-bundle'
  })
  const dc = pc.createDataChannel('harbors', { ordered: true, negotiated: true, id: 0 })
  dc.onMessage.subscribe((b) => events.message(b))
  dc.stateChanged.subscribe((state) => {
    if (state === 'open') events.open({ send: (b) => dc.send(Buffer.from(b)), buffered: () => dc.bufferedAmount })
    if (state === 'closed') events.failed()
  })
  return {
    async describe(sdp) {
      await pc.setRemoteDescription({ type: 'offer', sdp })
      await pc.setLocalDescription(await pc.createAnswer())
      return pc.localDescription.sdp
    },
    close() {
      void pc.close()
    }
  }
}
const peers = [true, false].map((host, i) => {
  const channel = createE2eeChannel({
    channelId: 'test',
    role: host ? 'responder' : 'initiator',
    sendKey: host ? keyA : keyB,
    recvKey: host ? keyB : keyA
  })
  function receive({ seq, data }) {
    const opened = channel.open(seq, data)
    assert.ok(opened.ok)
    if (!path.control(opened.value)) messages.push(JSON.parse(new TextDecoder().decode(opened.value)))
    return true
  }
  const path = createDirectPath({
    host,
    channel,
    maxBytes: 4194304,
    allowed: () => true,
    factory: host ? hostDirect : activePeer,
    receive,
    relay(packet) {
      relayFrames++
      queueMicrotask(() => peers[1 - i].receive(packet))
      return true
    },
    fatal() {
      throw Error('relay unavailable')
    }
  })
  return {
    path,
    receive,
    send: (msg) => path.send(channel.sealBytes(new TextEncoder().encode(JSON.stringify(msg))))
  }
})
async function until(condition) {
  for (let i = 0; i < 160 && !condition(); i++) await delay(100)
  assert.ok(condition())
}
try {
  peers[0].path.start()
  await until(() => peers.every((p) => p.path.active))
  const request = { type: 'request', id: 1, input: { op: 'workbench', method: 'workspace.list' } }
  const response = { type: 'response', id: 1, ok: true, result: 'x'.repeat(65536) }
  peers[1].send(request)
  await until(() => messages.length === 1)
  peers[0].send(response)
  await until(() => messages.length === 2)
  assert.equal(relayFrames, 2)
  assert.deepEqual(messages, [request, response])
  console.log('Node to Node: 2 encrypted signals, request and 64 KiB response direct')
} finally {
  for (const peer of peers) peer.path.stop(false)
}
