import { describe, expect, it } from 'vitest'
import {
  base64ToBytes,
  buildPairUrl,
  bytesToBase64,
  computeE2eeTranscriptHash,
  computeIntegrityRootHash,
  computeInviteProof,
  createE2eeChannel,
  deriveE2eeSessionKeys,
  deriveSasCode,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  nodeIdFromPublicKey,
  parsePairUrl,
  randomHex,
  signE2eeTranscript,
  verifyE2eeTranscript,
  verifyIntegrityManifest,
  verifyInviteProof
} from '../../../contracts/index.js'

describe('isomorphic E2EE handshake, AEAD anti-replay, SAS MITM detection, and #pair contracts', () => {
  it('completes mutual Ed25519 + X25519 handshake, derives matching 6-digit SAS, and rejects 1-bit tamper & replays', () => {
    const clientIdentity = generateEd25519KeyPair()
    const hostIdentity = generateEd25519KeyPair()
    const clientId = nodeIdFromPublicKey(clientIdentity.publicKey)
    const hostNodeId = nodeIdFromPublicKey(hostIdentity.publicKey)

    const clientEph = generateX25519KeyPair()
    const hostEph = generateX25519KeyPair()
    const clientNonce = randomHex(32)
    const hostNonce = randomHex(32)

    const transcriptHash = computeE2eeTranscriptHash({
      initiatorId: clientId,
      initiatorPublicKey: clientIdentity.publicKey,
      initiatorEphPublicKey: clientEph.publicKey,
      initiatorNonce: clientNonce,
      responderNodeId: hostNodeId,
      responderPublicKey: hostIdentity.publicKey,
      responderEphPublicKey: hostEph.publicKey,
      responderNonce: hostNonce
    })

    const hostSig = signE2eeTranscript('responder', transcriptHash, hostIdentity.secretKey)
    const clientSig = signE2eeTranscript('initiator', transcriptHash, clientIdentity.secretKey)
    expect(verifyE2eeTranscript('responder', transcriptHash, hostSig, hostIdentity.publicKey)).toBe(true)
    expect(verifyE2eeTranscript('initiator', transcriptHash, clientSig, clientIdentity.publicKey)).toBe(true)

    const clientKeys = deriveE2eeSessionKeys('initiator', clientEph.secretKey, hostEph.publicKey, transcriptHash)
    const hostKeys = deriveE2eeSessionKeys('responder', hostEph.secretKey, clientEph.publicKey, transcriptHash)
    expect(clientKeys.ok && hostKeys.ok).toBe(true)
    if (!clientKeys.ok || !hostKeys.ok) throw new Error('Key derivation failed')

    expect(clientKeys.value.sasCode).toMatch(/^\d{6}$/)
    expect(clientKeys.value.sasCode).toBe(hostKeys.value.sasCode)
    expect(clientKeys.value.sasCode).toBe(deriveSasCode(transcriptHash))

    const clientChan = createE2eeChannel({
      channelId: 'ch_test',
      role: 'initiator',
      sendKey: clientKeys.value.sendKey,
      recvKey: clientKeys.value.recvKey
    })
    const hostChan = createE2eeChannel({
      channelId: 'ch_test',
      role: 'responder',
      sendKey: hostKeys.value.sendKey,
      recvKey: hostKeys.value.recvKey
    })

    const msg1 = new TextEncoder().encode('hello over zero-trust hub')
    const frame1 = clientChan.seal(msg1)
    expect(frame1.seq).toBe(1)

    // 1-bit flip in AEAD ciphertext MUST fail authentication without advancing recvSeq
    const rawCipher = base64ToBytes(frame1.data)
    rawCipher[0] = (rawCipher[0] ?? 0) ^ 0x01
    const tampered = hostChan.open(frame1.seq, bytesToBase64(rawCipher))
    expect(tampered.ok).toBe(false)

    // Untampered frame 1 succeeds
    const opened1 = hostChan.open(frame1.seq, frame1.data)
    expect(opened1.ok).toBe(true)
    if (opened1.ok) {
      expect(new TextDecoder().decode(opened1.value)).toBe('hello over zero-trust hub')
    }

    // Replaying frame 1 MUST be rejected!
    const replay = hostChan.open(frame1.seq, frame1.data)
    expect(replay.ok).toBe(false)
    if (!replay.ok) {
      expect(replay.error.message).toContain('replay')
    }

    // Skipping seq (out-of-order seq = 3 when expected = 2) MUST be rejected!
    const frame2 = clientChan.seal(new TextEncoder().encode('second'))
    const frame3 = clientChan.seal(new TextEncoder().encode('third'))
    expect(hostChan.open(frame3.seq, frame3.data).ok).toBe(false)
    expect(hostChan.open(frame2.seq, frame2.data).ok).toBe(true)
    expect(hostChan.open(frame3.seq, frame3.data).ok).toBe(true)
  })

  it('detects MITM public-key substitution via pinned fingerprint mismatch and divergent 6-digit SAS codes', () => {
    const browserId = generateEd25519KeyPair()
    const realHost = generateEd25519KeyPair()
    const mitmHub = generateEd25519KeyPair()

    const realHostNodeId = nodeIdFromPublicKey(realHost.publicKey)
    const mitmNodeId = nodeIdFromPublicKey(mitmHub.publicKey)

    // 1. Malicious Hub cannot impersonate realHostNodeId because sha256(mitmPublicKey) !== realHostNodeId
    expect(mitmNodeId).not.toBe(realHostNodeId)

    // 2. If malicious Hub substitutes the browser's public key when relaying to realHost during initial pairing,
    // the two sides compute distinct transcriptHashes and therefore distinct 6-digit SAS codes!
    const browserEph = generateX25519KeyPair()
    const mitmEph = generateX25519KeyPair()
    const hostEph = generateX25519KeyPair()
    const nonceA = randomHex(32)
    const nonceB = randomHex(32)

    const browserTranscript = computeE2eeTranscriptHash({
      initiatorId: nodeIdFromPublicKey(browserId.publicKey),
      initiatorPublicKey: browserId.publicKey,
      initiatorEphPublicKey: browserEph.publicKey,
      initiatorNonce: nonceA,
      responderNodeId: realHostNodeId,
      responderPublicKey: realHost.publicKey,
      responderEphPublicKey: mitmEph.publicKey,
      responderNonce: nonceB
    })
    const hostTranscript = computeE2eeTranscriptHash({
      initiatorId: mitmNodeId,
      initiatorPublicKey: mitmHub.publicKey,
      initiatorEphPublicKey: mitmEph.publicKey,
      initiatorNonce: nonceA,
      responderNodeId: realHostNodeId,
      responderPublicKey: realHost.publicKey,
      responderEphPublicKey: hostEph.publicKey,
      responderNonce: nonceB
    })

    expect(browserTranscript).not.toBe(hostTranscript)
    expect(deriveSasCode(browserTranscript)).not.toBe(deriveSasCode(hostTranscript))

    // And realHost's responder signature over hostTranscript fails verification against browserTranscript!
    const realHostSig = signE2eeTranscript('responder', hostTranscript, realHost.secretKey)
    expect(verifyE2eeTranscript('responder', browserTranscript, realHostSig, realHost.publicKey)).toBe(false)
  })

  it('keeps #pair secrets strictly inside the URL hash fragment and verifies integrity manifests', () => {
    const host = generateEd25519KeyPair()
    const nodeId = nodeIdFromPublicKey(host.publicKey)
    const secret = randomHex(32)
    const url = buildPairUrl({
      baseUrl: 'http://192.168.1.20:8787',
      nodeId,
      inviteId: 'inv_1234567890',
      oneTimeSecret: secret,
      hubWsUrl: 'ws://192.168.1.20:8787/ws'
    })
    const parsedUrl = new URL(url)
    expect(parsedUrl.search).toBe('')
    expect(parsedUrl.pathname).toBe('/')
    expect(parsedUrl.hash).toContain('pair=')

    const parsed = parsePairUrl(url)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.value).toMatchObject({
        nodeId,
        inviteId: 'inv_1234567890',
        oneTimeSecret: secret,
        hubWsUrl: 'ws://192.168.1.20:8787/ws'
      })
    }

    const th = randomHex(32)
    const proof = computeInviteProof(secret, th)
    expect(verifyInviteProof(proof, secret, th)).toBe(true)
    expect(verifyInviteProof(proof, randomHex(32), th)).toBe(false)

    const files = {
      'index.html': randomHex(32),
      'assets/app.js': randomHex(32)
    }
    const expected = { version: 1 as const, rootHash: computeIntegrityRootHash(files), files }
    expect(verifyIntegrityManifest(expected, { ...expected })).toBe(true)
    const poisonedFiles = { ...files, 'assets/app.js': randomHex(32) }
    expect(
      verifyIntegrityManifest(expected, {
        version: 1,
        rootHash: computeIntegrityRootHash(poisonedFiles),
        files: poisonedFiles
      })
    ).toBe(false)
  })
})
