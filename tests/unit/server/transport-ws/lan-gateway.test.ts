import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeHubAuthHmac,
  generateEd25519KeyPair,
  HUB_CAPABILITIES,
  MAX_HUB_FRAME_BYTES,
  nodeIdFromPublicKey,
  signHubChallenge,
  type HubServerMessage
} from '@harbor/contracts'
import { createHubServer, runHubCli, type HubServerHandle } from '../../../../hub/index.js'
import { startWsTransport } from '../../../../server/transport-ws/index.js'

it('keeps the local listener usable after a port conflict and rejects foreign browser origins', async () => {
  const options = {
    token: 'local-only',
    handler: { onRpcRequest: async () => ({ id: 'local' }) }
  }
  expect((await startWsTransport({ ...options, host: 'public.example.invalid' })).ok).toBe(false)
  const local = await startWsTransport(options)
  if (!local.ok) throw new Error(local.error.message)
  try {
    const conflict = await startWsTransport({ ...options, port: local.value.port })
    expect(conflict).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    const foreign = new WebSocket(local.value.wsUrl, { origin: 'https://other.invalid' })
    await expect(once(foreign, 'open')).rejects.toThrow('401')
    const trusted = new WebSocket(local.value.wsUrl, { origin: 'http://127.0.0.1:4231' })
    await once(trusted, 'open')
    trusted.close()
  } finally {
    await local.value.close()
  }
})

it('enforces hubSecret HMAC admission, paired_only stealth, 4 MiB frame cap, IP rate limiting, and harbor-hub CLI', async () => {
  const out: string[] = []
  expect(await runHubCli(['keygen'], { stdout: (l) => out.push(l) })).toBe(0)
  const hubSecret = out[0]!.trim()
  expect(hubSecret).toMatch(/^[a-f0-9]{64}$/)

  let hub: HubServerHandle | undefined
  const cliCode = await runHubCli(
    ['start', '--host', '127.0.0.1', '--port', '0', '--secret', hubSecret, '--no-web'],
    {
      stdout: () => {},
      onServerStarted: (s) => {
        hub = s
      }
    }
  )
  expect(cliCode).toBe(0)
  expect(hub).toBeDefined()

  const rateLimitedHub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    secret: hubSecret,
    staticDir: null,
    rateLimit: { windowMs: 60_000, maxConnectionsPerWindow: 4, maxAuthFailuresPerWindow: 2 }
  })

  try {
    // 1. --no-web serves /healthz 200 and returns 404 on /
    const healthRes = await fetch(`${hub!.httpUrl}/healthz`)
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toMatchObject({
      ok: true,
      compatTag: 'harbor.compat.v1',
      protocolVersion: 1,
      maxFrameBytes: 4 * 1024 * 1024,
      capabilities: expect.arrayContaining(['e2ee-relay', 'directory-query', 'policy-sync'])
    })
    expect((await fetch(`${hub!.httpUrl}/`)).status).toBe(404)

    // 2. Bad hubSecret is rejected with 4001
    const badWs = new WebSocket(hub!.wsUrl)
    const [rawChallenge] = await once(badWs, 'message')
    const challenge = JSON.parse(String(rawChallenge)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    const fakeNode = generateEd25519KeyPair()
    const fakeNodeId = nodeIdFromPublicKey(fakeNode.publicKey)
    badWs.send(
      JSON.stringify({
        type: 'hub.auth',
        role: 'node',
        nodeId: fakeNodeId,
        publicKey: fakeNode.publicKey,
        signature: signHubChallenge('node', challenge.nonce, fakeNodeId, fakeNodeId, fakeNode.secretKey),
        secretHmac: computeHubAuthHmac('wrong-secret-1234', challenge.nonce, fakeNodeId),
        visibility: 'paired_only',
        compatTag: 'harbor.compat.v1',
        protocolVersion: 1,
        capabilities: ['e2ee-relay', 'directory-query', 'policy-sync']
      })
    )
    const [badCloseCode] = await once(badWs, 'close')
    expect(badCloseCode).toBe(4001)

    // 3. Valid node registers in paired_only stealth mode; unpaired scanner client is rejected stealthily (4001)
    const stealthWs = new WebSocket(hub!.wsUrl)
    const [ch2Raw] = await once(stealthWs, 'message')
    const ch2 = JSON.parse(String(ch2Raw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    stealthWs.send(
      JSON.stringify({
        type: 'hub.auth',
        role: 'node',
        nodeId: fakeNodeId,
        publicKey: fakeNode.publicKey,
        signature: signHubChallenge('node', ch2.nonce, fakeNodeId, fakeNodeId, fakeNode.secretKey),
        secretHmac: computeHubAuthHmac(hubSecret, ch2.nonce, fakeNodeId),
        visibility: 'paired_only',
        compatTag: 'harbor.compat.v1',
        protocolVersion: 1,
        capabilities: ['e2ee-relay', 'directory-query', 'policy-sync']
      })
    )
    const [welcomeRaw] = await once(stealthWs, 'message')
    expect(JSON.parse(String(welcomeRaw))).toMatchObject({
      type: 'hub.welcome',
      role: 'node',
      compatTag: 'harbor.compat.v1',
      protocolVersion: 1,
      maxFrameBytes: 4 * 1024 * 1024,
      capabilities: expect.arrayContaining(['e2ee-relay', 'directory-query', 'policy-sync'])
    })

    const scannerKey = generateEd25519KeyPair()
    const scannerId = nodeIdFromPublicKey(scannerKey.publicKey)
    const scannerWs = new WebSocket(hub!.wsUrl)
    const [chScanRaw] = await once(scannerWs, 'message')
    const chScan = JSON.parse(String(chScanRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    scannerWs.send(
      JSON.stringify({
        type: 'hub.auth_client',
        clientId: scannerId,
        publicKey: scannerKey.publicKey,
        signature: signHubChallenge('client', chScan.nonce, scannerId, fakeNodeId, scannerKey.secretKey),
        targetNodeId: fakeNodeId,
        compatTag: 'harbor.compat.v1',
        protocolVersion: 1,
        capabilities: ['e2ee-relay', 'directory-query', 'policy-sync']
      })
    )
    const [scannerClose] = await once(scannerWs, 'close')
    expect(scannerClose).toBe(4001)

    // 4. Frame > 4 MiB is immediately disconnected with 1009
    const oversizedClose = once(stealthWs, 'close')
    stealthWs.send('x'.repeat(MAX_HUB_FRAME_BYTES + 1024))
    expect((await oversizedClose)[0]).toBe(1009)

    // 5. Rate limiter blocks IP after maxAuthFailuresPerWindow (2 failures -> 3rd gets HTTP 429)
    for (let i = 0; i < 2; i += 1) {
      const ws = new WebSocket(rateLimitedHub.wsUrl)
      await once(ws, 'message')
      ws.send('{"invalid":true}')
      await once(ws, 'close')
    }
    const blockedWs = new WebSocket(rateLimitedHub.wsUrl)
    await expect(once(blockedWs, 'open')).rejects.toThrow('429')
  } finally {
    await hub?.close()
    await rateLimitedHub.close()
  }
})

it('enforces --public vs --secret exclusivity, prevents nodeId spoofing, forces paired_only stealth, and enforces IP/channel/traffic quotas', async () => {
  // 1. CLI must reject missing mode AND reject combining --public + --secret
  const errs: string[] = []
  expect(await runHubCli(['start', '--port', '0'], { stderr: (l) => errs.push(l), env: {} })).toBe(2)
  expect(
    await runHubCli(['start', '--public', '--secret', '1234567890', '--port', '0'], {
      stderr: (l) => errs.push(l),
      env: {}
    })
  ).toBe(2)
  await expect(createHubServer({ host: '127.0.0.1', port: 0 })).rejects.toThrow()
  await expect(
    createHubServer({ host: '127.0.0.1', port: 0, publicMode: true, secret: '1234567890' })
  ).rejects.toThrow()

  // 2. Start a --public multi-tenant Hub with tight quotas for deterministic testing
  let pubHub: HubServerHandle | undefined
  const code = await runHubCli(
    [
      'start',
      '--public',
      '--no-web',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--max-conns-per-ip',
      '4',
      '--max-channels-per-node',
      '1',
      '--max-bytes-per-sec',
      '2048',
      '--trust-proxy'
    ],
    {
      stdout: () => {},
      env: {},
      onServerStarted: (s) => {
        pubHub = s
      }
    }
  )
  expect(code).toBe(0)
  expect(pubHub?.publicMode).toBe(true)

  const openSockets: WebSocket[] = []
  const track = (ws: WebSocket) => {
    openSockets.push(ws)
    return ws
  }

  try {
    // 3. Attempting to spoof/squat someone else's nodeId in --public mode is rejected (4001)
    const attacker = generateEd25519KeyPair()
    const victim = generateEd25519KeyPair()
    const victimNodeId = nodeIdFromPublicKey(victim.publicKey)
    const spoofWs = track(new WebSocket(pubHub!.wsUrl))
    const [spoofChRaw] = await once(spoofWs, 'message')
    const spoofCh = JSON.parse(String(spoofChRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    spoofWs.send(
      JSON.stringify({
        type: 'hub.auth',
        role: 'node',
        nodeId: victimNodeId,
        publicKey: attacker.publicKey,
        signature: signHubChallenge('node', spoofCh.nonce, victimNodeId, victimNodeId, attacker.secretKey),
        compatTag: 'harbor.compat.v1',
        protocolVersion: 1,
        capabilities: ['e2ee-relay', 'directory-query', 'policy-sync']
      })
    )
    expect((await once(spoofWs, 'close'))[0]).toBe(4001)

    // 4. Two legitimate nodes connect in --public mode requesting `discoverable` -> forced to `paired_only` stealth!
    const nodeA = generateEd25519KeyPair()
    const nodeAId = nodeIdFromPublicKey(nodeA.publicKey)
    const wsA = track(new WebSocket(pubHub!.wsUrl))
    const [chARaw] = await once(wsA, 'message')
    const chA = JSON.parse(String(chARaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    const inboxA: HubServerMessage[] = []
    wsA.on('message', (raw) => inboxA.push(JSON.parse(String(raw)) as HubServerMessage))
    wsA.send(
      JSON.stringify({
        type: 'hub.auth',
        role: 'node',
        nodeId: nodeAId,
        publicKey: nodeA.publicKey,
        signature: signHubChallenge('node', chA.nonce, nodeAId, nodeAId, nodeA.secretKey),
        visibility: 'discoverable',
        activeInvites: ['inv_public_1111', 'inv_public_2222'],
        compatTag: 'harbor.compat.v1',
        protocolVersion: 1,
        capabilities: ['e2ee-relay', 'directory-query', 'policy-sync']
      })
    )
    await vi.waitFor(() => expect(inboxA).toHaveLength(2))
    expect(inboxA[0]).toMatchObject({ type: 'hub.welcome', role: 'node' })

    const nodeB = generateEd25519KeyPair()
    const nodeBId = nodeIdFromPublicKey(nodeB.publicKey)
    const wsB = track(new WebSocket(pubHub!.wsUrl))
    const [chBRaw] = await once(wsB, 'message')
    const chB = JSON.parse(String(chBRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    const inboxB: HubServerMessage[] = []
    wsB.on('message', (raw) => inboxB.push(JSON.parse(String(raw)) as HubServerMessage))
    wsB.send(
      JSON.stringify({
        type: 'hub.auth',
        role: 'node',
        nodeId: nodeBId,
        publicKey: nodeB.publicKey,
        signature: signHubChallenge('node', chB.nonce, nodeBId, nodeBId, nodeB.secretKey),
        visibility: 'discoverable',
        compatTag: 'harbor.compat.v1',
        protocolVersion: 1,
        capabilities: ['e2ee-relay', 'directory-query', 'policy-sync']
      })
    )
    await vi.waitFor(() => expect(inboxB).toHaveLength(2))
    // Forced paired_only stealth: stranger nodeB MUST NOT see nodeA in directory!
    expect(inboxB[1]).toEqual({ type: 'hub.directory', nodes: [] })

    // 5. Per-node channel quota (--max-channels-per-node 1): 1st invited client succeeds, 2nd gets 1008!
    const client1 = generateEd25519KeyPair()
    const client1Id = nodeIdFromPublicKey(client1.publicKey)
    const wsC1 = track(new WebSocket(pubHub!.wsUrl))
    const [chC1Raw] = await once(wsC1, 'message')
    const chC1 = JSON.parse(String(chC1Raw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    wsC1.send(
      JSON.stringify({
        type: 'hub.auth_client',
        clientId: client1Id,
        publicKey: client1.publicKey,
        signature: signHubChallenge('client', chC1.nonce, client1Id, nodeAId, client1.secretKey),
        targetNodeId: nodeAId,
        inviteId: 'inv_public_1111',
        compatTag: 'harbor.compat.v1',
        protocolVersion: 1,
        capabilities: ['e2ee-relay', 'directory-query', 'policy-sync']
      })
    )
    const [welcomeC1Raw] = await once(wsC1, 'message')
    expect(JSON.parse(String(welcomeC1Raw))).toMatchObject({ type: 'hub.welcome', role: 'client' })

    const client2 = generateEd25519KeyPair()
    const client2Id = nodeIdFromPublicKey(client2.publicKey)
    const wsC2 = track(new WebSocket(pubHub!.wsUrl))
    const [chC2Raw] = await once(wsC2, 'message')
    const chC2 = JSON.parse(String(chC2Raw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    const c2Closed = once(wsC2, 'close')
    wsC2.send(
      JSON.stringify({
        type: 'hub.auth_client',
        clientId: client2Id,
        publicKey: client2.publicKey,
        signature: signHubChallenge('client', chC2.nonce, client2Id, nodeAId, client2.secretKey),
        targetNodeId: nodeAId,
        inviteId: 'inv_public_2222',
        compatTag: 'harbor.compat.v1',
        protocolVersion: 1,
        capabilities: ['e2ee-relay', 'directory-query', 'policy-sync']
      })
    )
    expect((await c2Closed)[0]).toBe(1008)

    // 6. Concurrent IP connection limit (--max-conns-per-ip 4: wsA, wsB, wsC1 = 3 open; open 1 more = 4, 5th gets 429!)
    const wsExtra = track(new WebSocket(pubHub!.wsUrl))
    await once(wsExtra, 'open')
    const wsOverIp = track(new WebSocket(pubHub!.wsUrl))
    await expect(once(wsOverIp, 'open')).rejects.toThrow('429')
    // A distinct client IP forwarded by a reverse proxy (X-Forwarded-For / CF-Connecting-IP) has its own independent bucket
    const wsOtherClientIp = track(
      new WebSocket(pubHub!.wsUrl, { headers: { 'X-Forwarded-For': '203.0.113.88, 10.0.0.2' } })
    )
    await once(wsOtherClientIp, 'open')
    wsOtherClientIp.close()
    await once(wsOtherClientIp, 'close')
    wsExtra.close()
    await once(wsExtra, 'close')

    // 7. Per-connection traffic byte rate quota (--max-bytes-per-sec 2048 -> >4096 bytes in 2s window closes with 1008!)
    const rateClosed = once(wsC1, 'close')
    const bigPayload = 'a'.repeat(5000)
    wsC1.send(
      JSON.stringify({
        type: 'hub.relay',
        toId: nodeAId,
        channelId: 'ch_flood',
        payload: { kind: 'e2ee.frame', seq: 1, data: bigPayload }
      })
    )
    expect((await rateClosed)[0]).toBe(1008)
  } finally {
    for (const s of openSockets) {
      try {
        s.terminate()
      } catch {
        // Ignore
      }
    }
    await pubHub?.close()
  }
})

it('returns distinct 4001 invite_expired for stale invites while still admitting paired devices and blocking revoked ones', async () => {
  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    publicMode: true,
    staticDir: null
  })
  const openSockets: WebSocket[] = []
  const track = (ws: WebSocket) => {
    openSockets.push(ws)
    return ws
  }

  try {
    const hostKey = generateEd25519KeyPair()
    const hostId = nodeIdFromPublicKey(hostKey.publicKey)
    const pairedKey = generateEd25519KeyPair()
    const pairedId = nodeIdFromPublicKey(pairedKey.publicKey)
    const strangerKey = generateEd25519KeyPair()
    const strangerId = nodeIdFromPublicKey(strangerKey.publicKey)

    const hostWs = track(new WebSocket(hub.wsUrl))
    const [hostChRaw] = await once(hostWs, 'message')
    const hostCh = JSON.parse(String(hostChRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    hostWs.send(
      JSON.stringify({
        type: 'hub.auth',
        role: 'node',
        nodeId: hostId,
        publicKey: hostKey.publicKey,
        signature: signHubChallenge('node', hostCh.nonce, hostId, hostId, hostKey.secretKey),
        visibility: 'paired_only',
        allowedClients: [pairedId],
        activeInvites: ['inv_valid_active_1'],
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...HUB_CAPABILITIES]
      })
    )
    const [hostWelcome] = await once(hostWs, 'message')
    expect(JSON.parse(String(hostWelcome))).toMatchObject({ type: 'hub.welcome', role: 'node' })

    // 1. In publicMode, unpaired client presenting an expired/unknown inviteId MUST receive
    //    identical 4001 'Unauthorized' (eliminating online-status probing oracle!)
    const expiredWs = track(new WebSocket(hub.wsUrl))
    const [expChRaw] = await once(expiredWs, 'message')
    const expCh = JSON.parse(String(expChRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    const expClosed = once(expiredWs, 'close')
    expiredWs.send(
      JSON.stringify({
        type: 'hub.auth_client',
        clientId: strangerId,
        publicKey: strangerKey.publicKey,
        signature: signHubChallenge('client', expCh.nonce, strangerId, hostId, strangerKey.secretKey),
        targetNodeId: hostId,
        inviteId: 'inv_expired_0000',
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...HUB_CAPABILITIES]
      })
    )
    const [expCode, expReasonBuf] = await expClosed
    expect(expCode).toBe(4001)
    expect(String(expReasonBuf)).toBe('Unauthorized')

    // 2. Stranger without inviteId still gets stealth 'Unauthorized'
    const scanWs = track(new WebSocket(hub.wsUrl))
    const [scanChRaw] = await once(scanWs, 'message')
    const scanCh = JSON.parse(String(scanChRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    const scanClosed = once(scanWs, 'close')
    scanWs.send(
      JSON.stringify({
        type: 'hub.auth_client',
        clientId: strangerId,
        publicKey: strangerKey.publicKey,
        signature: signHubChallenge('client', scanCh.nonce, strangerId, hostId, strangerKey.secretKey),
        targetNodeId: hostId,
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...HUB_CAPABILITIES]
      })
    )
    const [scanCode, scanReasonBuf] = await scanClosed
    expect(scanCode).toBe(4001)
    expect(String(scanReasonBuf)).toBe('Unauthorized')

    // 3. Already-paired device carrying a stale/expired inviteId is STILL admitted immediately via allowedClients
    const pairedWs = track(new WebSocket(hub.wsUrl))
    const [pChRaw] = await once(pairedWs, 'message')
    const pCh = JSON.parse(String(pChRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    pairedWs.send(
      JSON.stringify({
        type: 'hub.auth_client',
        clientId: pairedId,
        publicKey: pairedKey.publicKey,
        signature: signHubChallenge('client', pCh.nonce, pairedId, hostId, pairedKey.secretKey),
        targetNodeId: hostId,
        inviteId: 'inv_expired_0000',
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...HUB_CAPABILITIES]
      })
    )
    const [pairedWelcome] = await once(pairedWs, 'message')
    expect(JSON.parse(String(pairedWelcome))).toMatchObject({ type: 'hub.welcome', role: 'client' })

    // 4. After host revokes the device via hub.sync_policy, subsequent reconnects are blocked immediately
    hostWs.send(
      JSON.stringify({
        type: 'hub.sync_policy',
        visibility: 'paired_only',
        allowedClients: [],
        activeInvites: []
      })
    )
    // Wait briefly for policy frame to be processed by sending a ping/pong fence
    const pongWait = once(hostWs, 'message')
    hostWs.send(JSON.stringify({ type: 'hub.ping', ts: 1 }))
    await pongWait

    const revokedWs = track(new WebSocket(hub.wsUrl))
    const [revChRaw] = await once(revokedWs, 'message')
    const revCh = JSON.parse(String(revChRaw)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    const revClosed = once(revokedWs, 'close')
    revokedWs.send(
      JSON.stringify({
        type: 'hub.auth_client',
        clientId: pairedId,
        publicKey: pairedKey.publicKey,
        signature: signHubChallenge('client', revCh.nonce, pairedId, hostId, pairedKey.secretKey),
        targetNodeId: hostId,
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...HUB_CAPABILITIES]
      })
    )
    expect((await revClosed)[0]).toBe(4001)
  } finally {
    for (const s of openSockets) {
      try {
        s.terminate()
      } catch {
        // Ignore
      }
    }
    await hub.close()
  }
})
