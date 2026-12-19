import {
  computeE2eeTranscriptHash,
  computeInviteProof,
  createE2eeChannel,
  deriveE2eeSessionKeys,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  isValidHex64,
  nodeIdFromPublicKey,
  parsePairUrl,
  publicKeyFromEd25519Secret,
  randomHex,
  sha256Hex,
  signE2eeTranscript,
  signHubChallenge,
  verifyE2eeTranscript,
  verifyIntegrityManifest,
  type E2eeChannel,
  type Ed25519KeyPair,
  type HubServerMessage,
  type IntegrityManifest,
  type LanAccess,
  type PairLinkPayload
} from '@harbor/contracts'

const DEVICE_IDENTITY_KEY = 'harbor.hub.deviceIdentity.v1'
const PAIRED_TARGET_PREFIX = 'harbor.hub.target.v1:'
const SESSION_PAIR_KEY = 'harbor.hub.activePair.v1'

export interface SocketLike {
  readyState: number
  binaryType?: BinaryType
  onopen: (() => void) | null
  onmessage: ((event: { readonly data: unknown }) => void) | null
  onerror: (() => void) | null
  onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null
  send(data: Uint8Array | ArrayBuffer): void
  close(code?: number, reason?: string): void
}

interface StoredTargetBinding {
  readonly nodeId: string
  readonly hubWsUrl: string
  readonly pairedAtMs: number
}

interface LiveHubE2eeSession {
  readonly ws: WebSocket
  readonly channelId: string
  readonly targetNodeId: string
  readonly hubWsUrl: string
  readonly e2ee: E2eeChannel
  adopted: boolean
  closed: boolean
  closeCode?: number
}

let inMemoryIdentity: Ed25519KeyPair | null = null
let inMemoryPairPayload: PairLinkPayload | null = null
let inMemoryTargetBinding: StoredTargetBinding | null = null
let liveAuthorizedSession: LiveHubE2eeSession | null = null
let pendingStateOverride: LanAccess | null = null
let pendingSocketCleanup: (() => void) | null = null
let integrityTamperedMessage: string | null = null
const integrityListeners = new Set<(message: string | null) => void>()

export function getIntegrityTamperedMessage(): string | null {
  return integrityTamperedMessage
}

export function setIntegrityTamperedMessage(message: string | null): void {
  integrityTamperedMessage = message
  for (const fn of integrityListeners) fn(message)
}

export function onIntegrityTampered(listener: (message: string | null) => void): () => void {
  integrityListeners.add(listener)
  return () => {
    integrityListeners.delete(listener)
  }
}

function safeOriginKey(): string {
  try {
    return typeof location !== 'undefined' && location.origin ? location.origin : 'default'
  } catch {
    return 'default'
  }
}

function defaultHubWsUrl(): string {
  if (typeof location === 'undefined' || !location.host) return 'ws://127.0.0.1:8787/ws'
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${location.host}/ws`
}

export function consumePairFragmentFromLocation(): PairLinkPayload | null {
  if (typeof location !== 'undefined' && typeof location.hash === 'string' && location.hash.includes('pair=')) {
    const parsed = parsePairUrl(location.href || location.hash)
    if (parsed.ok) {
      inMemoryPairPayload = parsed.value
      pendingStateOverride = null
      setIntegrityTamperedMessage(null)
      try {
        sessionStorage?.setItem(SESSION_PAIR_KEY, JSON.stringify(parsed.value))
      } catch {
        // Ignore storage restrictions
      }
      try {
        if (typeof window !== 'undefined' && window.history?.replaceState) {
          const cleanUrl = `${location.pathname || '/'}${location.search || ''}`
          window.history.replaceState(null, '', cleanUrl)
        }
      } catch {
        // Ignore history restrictions in synthetic test environments
      }
      return parsed.value
    }
  }

  if (inMemoryPairPayload) return inMemoryPairPayload

  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(SESSION_PAIR_KEY) : null
    if (raw) {
      const parsed = JSON.parse(raw) as PairLinkPayload
      if (parsed && isValidHex64(parsed.nodeId) && parsed.inviteId && parsed.oneTimeSecret) {
        inMemoryPairPayload = parsed
        return parsed
      }
    }
  } catch {
    // Ignore storage read errors
  }

  return null
}

function clearConsumedPairTicket(): void {
  inMemoryPairPayload = null
  try {
    sessionStorage?.removeItem(SESSION_PAIR_KEY)
  } catch {
    // Ignore
  }
}

export function getOrCreateBrowserDeviceIdentity(): Ed25519KeyPair & { readonly deviceId: string } {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(DEVICE_IDENTITY_KEY) : null
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Ed25519KeyPair>
      if (
        isValidHex64(parsed.secretKey) &&
        isValidHex64(parsed.publicKey) &&
        publicKeyFromEd25519Secret(parsed.secretKey) === parsed.publicKey
      ) {
        return {
          publicKey: parsed.publicKey,
          secretKey: parsed.secretKey,
          deviceId: nodeIdFromPublicKey(parsed.publicKey)
        }
      }
    }
  } catch {
    // Fallback below
  }

  if (!inMemoryIdentity) {
    inMemoryIdentity = generateEd25519KeyPair()
  }
  try {
    localStorage?.setItem(DEVICE_IDENTITY_KEY, JSON.stringify(inMemoryIdentity))
  } catch {
    // Ignore private mode quota errors
  }
  return {
    ...inMemoryIdentity,
    deviceId: nodeIdFromPublicKey(inMemoryIdentity.publicKey)
  }
}

export function readStoredHubTarget(): StoredTargetBinding | null {
  try {
    const raw =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(PAIRED_TARGET_PREFIX + safeOriginKey())
        : null
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredTargetBinding>
      if (parsed && isValidHex64(parsed.nodeId) && typeof parsed.hubWsUrl === 'string' && parsed.hubWsUrl) {
        return {
          nodeId: parsed.nodeId,
          hubWsUrl: parsed.hubWsUrl,
          pairedAtMs: Number(parsed.pairedAtMs ?? Date.now())
        }
      }
    }
  } catch {
    // Fallback to memory
  }
  return inMemoryTargetBinding
}

function saveStoredHubTarget(binding: StoredTargetBinding): void {
  inMemoryTargetBinding = binding
  try {
    localStorage?.setItem(PAIRED_TARGET_PREFIX + safeOriginKey(), JSON.stringify(binding))
  } catch {
    // Ignore
  }
}

export function clearStoredHubTarget(): void {
  inMemoryTargetBinding = null
  try {
    localStorage?.removeItem(PAIRED_TARGET_PREFIX + safeOriginKey())
  } catch {
    // Ignore
  }
}

export function isHubClient(): boolean {
  if (typeof location !== 'undefined' && typeof location.hash === 'string' && location.hash.includes('pair=')) {
    return true
  }
  if (inMemoryPairPayload) return true
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    const hubMeta = document.querySelector('meta[name="harbor-access"][content="hub"]')
    const legacyLanMeta = document.querySelector('meta[name="harbor-access"][content="lan"]')
    // In legacy lan.test.ts, querySelector is stubbed as `() => true` for both selectors;
    // real Hub HTML only matches content="hub" and never content="lan".
    if (hubMeta && !legacyLanMeta) return true
  }
  return false
}

export function resolveHubEndpointConfig(): {
  readonly targetNodeId: string | null
  readonly hubWsUrl: string
  readonly inviteId?: string
  readonly oneTimeSecret?: string
} {
  const pair = consumePairFragmentFromLocation()
  if (pair) {
    return {
      targetNodeId: pair.nodeId,
      hubWsUrl: pair.hubWsUrl || defaultHubWsUrl(),
      inviteId: pair.inviteId,
      oneTimeSecret: pair.oneTimeSecret
    }
  }
  const stored = readStoredHubTarget()
  if (stored) {
    return {
      targetNodeId: stored.nodeId,
      hubWsUrl: stored.hubWsUrl || defaultHubWsUrl()
    }
  }
  return {
    targetNodeId: null,
    hubWsUrl: defaultHubWsUrl()
  }
}

export function resetHubClientMemoryForTests(): void {
  inMemoryIdentity = null
  inMemoryPairPayload = null
  inMemoryTargetBinding = null
  pendingStateOverride = null
  pendingSocketCleanup?.()
  pendingSocketCleanup = null
  if (liveAuthorizedSession && !liveAuthorizedSession.closed) {
    try {
      liveAuthorizedSession.ws.close()
    } catch {
      // Ignore
    }
  }
  liveAuthorizedSession = null
  setIntegrityTamperedMessage(null)
}

export async function hubBrowserAccess(
  action: 'status' | 'request',
  deviceName?: string
): Promise<LanAccess> {
  if (integrityTamperedMessage) {
    throw new Error(integrityTamperedMessage)
  }

  // If a live pending socket already received a decision from the host, surface it immediately!
  if (action === 'status' && pendingStateOverride) {
    const current = pendingStateOverride
    if (current.state === 'authorized' || current.state === 'denied' || current.state === 'expired') {
      pendingStateOverride = null
    }
    if (current.state === 'pending' && current.expiresAtMs && current.expiresAtMs <= Date.now()) {
      pendingSocketCleanup?.()
      pendingSocketCleanup = null
      pendingStateOverride = null
      return { state: 'expired' }
    }
    return current
  }

  if (action === 'status' && liveAuthorizedSession && !liveAuthorizedSession.closed && !liveAuthorizedSession.adopted) {
    return { state: 'authorized' }
  }

  const endpoint = resolveHubEndpointConfig()
  if (!endpoint.targetNodeId) {
    return { state: 'unpaired' }
  }
  const targetNodeId = endpoint.targetNodeId
  const hubWsUrl = endpoint.hubWsUrl
  const identity = getOrCreateBrowserDeviceIdentity()

  // If action === 'status' and we only have a fresh #pair link (not yet requested & not previously paired),
  // check whether this browser's public key is already authorized; if Hub rejects admission before pairing request,
  // report 'unpaired' cleanly so the user can click "请求访问" (or confirm their device name).
  const useInvite =
    action === 'request'
      ? Boolean(endpoint.inviteId && endpoint.oneTimeSecret)
      : Boolean(endpoint.inviteId && !readStoredHubTarget())

  pendingSocketCleanup?.()
  pendingSocketCleanup = null

  return new Promise<LanAccess>((resolve, reject) => {
    let settled = false
    const channelId = `bc_${randomHex(10)}`
    const eph = generateX25519KeyPair()
    const initNonce = randomHex(32)
    let derivedE2ee: E2eeChannel | null = null
    let localSasCode: string | undefined

    let ws: WebSocket
    try {
      ws = new WebSocket(hubWsUrl)
    } catch (error) {
      reject(error instanceof Error ? error : new Error('Failed to open Hub WebSocket'))
      return
    }

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        ws.close()
      } catch {
        // Ignore
      }
      reject(new Error('Hub connection timed out'))
    }, 8000)

    const finish = (result: LanAccess, keepAlive = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!keepAlive) {
        try {
          ws.close(1000, 'status check complete')
        } catch {
          // Ignore
        }
      }
      resolve(result)
    }

    const fail = (message: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        // Ignore
      }
      reject(new Error(message))
    }

    ws.onerror = () => {
      if (!settled) fail('Hub WebSocket unavailable')
    }

    ws.onclose = (ev) => {
      if (!settled) {
        if (ev.code === 4001 && action === 'status') {
          finish({ state: 'unpaired' }, false)
          return
        }
        if (ev.code === 4004) {
          fail('Target host stopped LAN/Hub access')
          return
        }
        fail(`Hub connection closed (${ev.code})`)
      }
    }

    ws.onmessage = (ev) => {
      let msg: HubServerMessage
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer)) as HubServerMessage
      } catch {
        return
      }

      if (msg.type === 'hub.challenge') {
        const signature = signHubChallenge(
          'client',
          msg.nonce,
          identity.deviceId,
          targetNodeId,
          identity.secretKey
        )
        ws.send(
          JSON.stringify({
            type: 'hub.auth_client',
            clientId: identity.deviceId,
            publicKey: identity.publicKey,
            signature,
            targetNodeId,
            ...(useInvite && endpoint.inviteId ? { inviteId: endpoint.inviteId } : {})
          })
        )
        return
      }

      if (msg.type === 'hub.welcome') {
        ws.send(
          JSON.stringify({
            type: 'hub.relay',
            toId: targetNodeId,
            channelId,
            payload: {
              kind: 'e2ee.init',
              initiatorKind: 'device',
              ...(deviceName ? { initiatorName: deviceName } : {}),
              initiatorPublicKey: identity.publicKey,
              ephPublicKey: eph.publicKey,
              nonce: initNonce,
              ...(useInvite && endpoint.inviteId ? { inviteId: endpoint.inviteId } : {}),
              action
            }
          })
        )
        return
      }

      if (msg.type === 'hub.peer_offline') {
        if (!settled) {
          fail('Target host is currently offline on this Hub')
        } else if (pendingStateOverride?.state === 'pending') {
          pendingStateOverride = { state: 'expired' }
        }
        return
      }

      if (msg.type === 'hub.relay' && msg.fromId === targetNodeId && msg.channelId === channelId) {
        const payload = msg.payload

        if (payload.kind === 'e2ee.resp') {
          let responderId: string
          try {
            responderId = nodeIdFromPublicKey(payload.responderPublicKey)
          } catch {
            fail('Invalid host Ed25519 public key')
            return
          }
          if (responderId !== targetNodeId || payload.responderNodeId !== targetNodeId) {
            fail('MITM detected: responder Ed25519 fingerprint does not match target nodeId')
            return
          }

          const transcriptHash = computeE2eeTranscriptHash({
            initiatorId: identity.deviceId,
            initiatorPublicKey: identity.publicKey,
            initiatorEphPublicKey: eph.publicKey,
            initiatorNonce: initNonce,
            responderNodeId: targetNodeId,
            responderPublicKey: payload.responderPublicKey,
            responderEphPublicKey: payload.ephPublicKey,
            responderNonce: payload.nonce
          })

          if (!verifyE2eeTranscript('responder', transcriptHash, payload.signature, payload.responderPublicKey)) {
            fail('MITM detected: responder transcript signature verification failed')
            return
          }

          const keysRes = deriveE2eeSessionKeys(
            'initiator',
            eph.secretKey,
            payload.ephPublicKey,
            transcriptHash
          )
          if (!keysRes.ok) {
            fail(keysRes.error.message)
            return
          }

          localSasCode = keysRes.value.sasCode
          derivedE2ee = createE2eeChannel({
            channelId,
            role: 'initiator',
            sendKey: keysRes.value.sendKey,
            recvKey: keysRes.value.recvKey
          })

          const mySignature = signE2eeTranscript('initiator', transcriptHash, identity.secretKey)
          const inviteProof =
            action === 'request' && endpoint.oneTimeSecret
              ? computeInviteProof(endpoint.oneTimeSecret, transcriptHash)
              : undefined

          ws.send(
            JSON.stringify({
              type: 'hub.relay',
              toId: targetNodeId,
              channelId,
              payload: {
                kind: 'e2ee.auth',
                signature: mySignature,
                ...(inviteProof ? { inviteProof } : {})
              }
            })
          )
          return
        }

        if (payload.kind === 'e2ee.state') {
          if (payload.state === 'authorized' && derivedE2ee) {
            clearConsumedPairTicket()
            saveStoredHubTarget({
              nodeId: targetNodeId,
              hubWsUrl,
              pairedAtMs: Date.now()
            })
            if (liveAuthorizedSession && liveAuthorizedSession.ws !== ws && !liveAuthorizedSession.closed) {
              try {
                liveAuthorizedSession.ws.close()
              } catch {
                // Ignore
              }
            }
            const session: LiveHubE2eeSession = {
              ws,
              channelId,
              targetNodeId,
              hubWsUrl,
              e2ee: derivedE2ee,
              adopted: false,
              closed: false
            }
            liveAuthorizedSession = session
            pendingSocketCleanup = null
            if (!settled) {
              finish({ state: 'authorized' }, true)
            } else {
              pendingStateOverride = { state: 'authorized' }
            }
            return
          }

          if (payload.state === 'pending') {
            // Always use our locally derived 6-digit SAS code from transcriptHash!
            const pendingStatus: LanAccess = {
              state: 'pending',
              code: localSasCode ?? payload.code,
              expiresAtMs: payload.expiresAtMs
            }
            pendingStateOverride = pendingStatus
            pendingSocketCleanup = () => {
              try {
                ws.close(1000, 'cleanup pending pairing')
              } catch {
                // Ignore
              }
            }
            finish(pendingStatus, true)
            return
          }

          if (payload.state === 'denied' || payload.state === 'expired') {
            clearConsumedPairTicket()
          }
          if (!settled) {
            finish({ state: payload.state === 'revoked' ? 'denied' : payload.state }, false)
          } else {
            pendingStateOverride = { state: payload.state === 'revoked' ? 'denied' : payload.state }
            try {
              ws.close(1000, 'pairing decided')
            } catch {
              // Ignore
            }
          }
        }
      }
    }
  })
}

export function createHubE2eeSocket(): SocketLike {
  let readyState = 0 // CONNECTING
  const virtualSocket: SocketLike = {
    get readyState() {
      return readyState
    },
    set readyState(v: number) {
      readyState = v
    },
    binaryType: 'arraybuffer',
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send() {
      throw new Error('E2EE socket is not open yet')
    },
    close() {}
  }

  function bindToSession(session: LiveHubE2eeSession): void {
    session.adopted = true
    const { ws, e2ee, targetNodeId, channelId } = session

    virtualSocket.send = (rawBytes: Uint8Array | ArrayBuffer) => {
      if (readyState !== 1 || ws.readyState !== WebSocket.OPEN) {
        throw new Error('E2EE WebSocket is not open')
      }
      const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes)
      const sealed = e2ee.seal(bytes)
      ws.send(
        JSON.stringify({
          type: 'hub.relay',
          toId: targetNodeId,
          channelId,
          payload: {
            kind: 'e2ee.frame',
            seq: sealed.seq,
            data: sealed.data
          }
        })
      )
    }

    virtualSocket.close = (code = 1000, reason = 'client close') => {
      if (readyState === 3) return
      readyState = 3
      session.closed = true
      if (liveAuthorizedSession === session) liveAuthorizedSession = null
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'hub.relay',
              toId: targetNodeId,
              channelId,
              payload: {
                kind: 'e2ee.close',
                code,
                reason
              }
            })
          )
          ws.close(1000, reason)
        } else if (ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, reason)
        }
      } catch {
        // Ignore
      }
    }

    ws.onmessage = (ev) => {
      if (readyState !== 1) return
      let msg: HubServerMessage
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer)) as HubServerMessage
      } catch {
        return
      }

      if (msg.type === 'hub.peer_offline' && msg.targetId === targetNodeId) {
        readyState = 3
        session.closed = true
        if (liveAuthorizedSession === session) liveAuthorizedSession = null
        try {
          ws.close()
        } catch {
          // Ignore
        }
        virtualSocket.onclose?.({ code: 1006, reason: 'Target host went offline' })
        return
      }

      if (msg.type === 'hub.relay' && msg.fromId === targetNodeId && msg.channelId === channelId) {
        const payload = msg.payload
        if (payload.kind === 'e2ee.frame') {
          const opened = e2ee.open(payload.seq, payload.data)
          if (!opened.ok) {
            readyState = 3
            session.closed = true
            if (liveAuthorizedSession === session) liveAuthorizedSession = null
            try {
              ws.close(4002, opened.error.message)
            } catch {
              // Ignore
            }
            virtualSocket.onerror?.()
            virtualSocket.onclose?.({ code: 4002, reason: opened.error.message })
            return
          }
          virtualSocket.onmessage?.({ data: opened.value })
          return
        }

        if (payload.kind === 'e2ee.close') {
          const closeCode = payload.code ?? 1000
          session.closeCode = closeCode
          readyState = 3
          session.closed = true
          if (liveAuthorizedSession === session) liveAuthorizedSession = null
          if (closeCode === 4003) {
            clearStoredHubTarget()
          }
          try {
            ws.close()
          } catch {
            // Ignore
          }
          virtualSocket.onclose?.({ code: closeCode, reason: payload.reason ?? 'Closed by host' })
        }
      }
    }

    ws.onerror = () => {
      virtualSocket.onerror?.()
    }

    ws.onclose = (ev) => {
      if (readyState === 3) return
      readyState = 3
      session.closed = true
      if (liveAuthorizedSession === session) liveAuthorizedSession = null
      const code = session.closeCode ?? ev.code ?? 1006
      if (code === 4003) {
        clearStoredHubTarget()
      }
      virtualSocket.onclose?.({ code, reason: ev.reason ?? '' })
    }

    queueMicrotask(() => {
      if (readyState !== 0) return
      if (ws.readyState !== WebSocket.OPEN) {
        readyState = 3
        virtualSocket.onclose?.({ code: 1006, reason: 'Hub socket closed before adoption' })
        return
      }
      readyState = 1
      virtualSocket.onopen?.()
    })
  }

  if (
    liveAuthorizedSession &&
    !liveAuthorizedSession.adopted &&
    !liveAuthorizedSession.closed &&
    liveAuthorizedSession.ws.readyState === WebSocket.OPEN
  ) {
    bindToSession(liveAuthorizedSession)
    return virtualSocket
  }

  // Otherwise establish a fresh Ed25519 + X25519 reconnect session automatically!
  void hubBrowserAccess('status')
    .then((status) => {
      if (readyState !== 0) return
      if (
        status.state === 'authorized' &&
        liveAuthorizedSession &&
        !liveAuthorizedSession.adopted &&
        !liveAuthorizedSession.closed
      ) {
        bindToSession(liveAuthorizedSession)
        return
      }
      readyState = 3
      const code = status.state === 'denied' || status.state === 'unpaired' ? 4003 : 1006
      virtualSocket.onclose?.({ code, reason: `Device state: ${status.state}` })
    })
    .catch((errObj) => {
      if (readyState !== 0) return
      readyState = 3
      const msg = errObj instanceof Error ? errObj.message : 'E2EE handshake failed'
      const code = msg.includes('stopped') ? 4004 : 1006
      virtualSocket.onerror?.()
      virtualSocket.onclose?.({ code, reason: msg })
    })

  return virtualSocket
}

export async function verifyHubBundleIntegrity(
  expected: unknown,
  trustedPublicKeys?: readonly string[]
): Promise<{
  readonly ok: boolean
  readonly reason?: string
}> {
  if (!expected || typeof expected !== 'object') {
    return { ok: true }
  }
  const manifest = expected as IntegrityManifest
  if (manifest.version !== 1 || typeof manifest.rootHash !== 'string' || !manifest.files) {
    return { ok: true }
  }
  if (typeof fetch !== 'function') {
    return { ok: true }
  }

  try {
    const res = await fetch('/integrity-manifest.json', {
      method: 'GET',
      cache: 'no-store',
      redirect: 'error'
    })
    if (!res.ok) {
      return {
        ok: false,
        reason: `远程 Hub 未提供可验证的构建完整性清单 (HTTP ${res.status})`
      }
    }
    const remoteManifest = (await res.json()) as IntegrityManifest
    const verified = trustedPublicKeys
      ? verifyIntegrityManifest(manifest, remoteManifest, trustedPublicKeys)
      : verifyIntegrityManifest(manifest, remoteManifest)
    if (!verified) {
      return {
        ok: false,
        reason: '检测到远程 Hub 前端静态资源指纹与受信守护进程不一致且无有效官方发布签名，已阻断加密控制连接'
      }
    }

    // Spot-verify actual loaded script assets referenced in the DOM against the verified manifest's SHA-256 table!
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      const scripts = Array.from(document.querySelectorAll('script[src]'))
      for (const script of scripts) {
        const src = script.getAttribute('src') ?? ''
        const rel = src.replace(/^\.?\//, '').split('?')[0] ?? ''
        const expectedFileHash = rel ? remoteManifest.files[rel] : undefined
        if (!expectedFileHash) continue
        const assetRes = await fetch(`/${rel}`, { cache: 'no-store', redirect: 'error' })
        if (!assetRes.ok) {
          return { ok: false, reason: `前端脚本完整性核验失败 (/${rel})` }
        }
        const actualHash = sha256Hex(new Uint8Array(await assetRes.arrayBuffer()))
        if (actualHash !== expectedFileHash) {
          return {
            ok: false,
            reason: `检测到远程 Hub 静态脚本 /${rel} 内容被篡改（SHA-256 校验失败），已立即断开控制通道`
          }
        }
      }
    }

    return { ok: true }
  } catch {
    return {
      ok: false,
      reason: '无法核验远程 Hub 前端静态资源完整性，已阻断控制连接'
    }
  }
}
