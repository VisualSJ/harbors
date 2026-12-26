import { createContext } from 'react'
import { RPC_METHOD, type LanAccess } from '@harbor/contracts'
import { isProtocolVersionMismatchError, type HarborProtocolClient, type lanAccess } from '../../protocol-client/index.js'

export const RemoteReconnectContext = createContext<(() => void) | null>(null)

type Client = Pick<HarborProtocolClient, 'call' | 'connect' | 'disconnect' | 'getConnectionSnapshot' | 'onConnectionState'> & {
  readonly probe?: HarborProtocolClient['probe']
}

export interface PairingState {
  readonly access?: LanAccess
  readonly requesting?: boolean
  readonly failed?: boolean
  readonly error?: string
  readonly versionMismatch?: boolean
  readonly ended?: boolean
  readonly stopped?: boolean
}

// Only the explicit form action submits a request. All timers and resume paths
// check the existing browser grant, including after an ambiguous POST failure.
export function watchLanAccess(
  client: Client,
  access: typeof lanAccess,
  update: (state: PairingState) => void,
  clear: () => void,
  hasSavedTarget: () => boolean = () => false
) {
  let current: LanAccess | undefined
  let checking = false
  let stopped = false
  let revision = 0
  let retryMs = 500
  let timer: ReturnType<typeof setTimeout> | undefined
  let connectTimer: ReturnType<typeof setTimeout> | undefined

  function schedule(delay: number) {
    clearTimeout(timer)
    timer = setTimeout(() => void check(), delay)
  }

  function retry() {
    schedule(retryMs)
    retryMs = Math.min(15_000, retryMs * 2)
  }

  function lock(next: LanAccess) {
    const wasAuthorized = current?.state === 'authorized'
    // The short-lived cookie can expire before the browser receives "expired".
    current = current?.state === 'pending' && next.state === 'unpaired' ? { state: 'expired' } : next
    revision++
    checking = false
    retryMs = 500
    clearTimeout(timer)
    clearTimeout(connectTimer)
    update({ access: current, ended: wasAuthorized })
    if (wasAuthorized) {
      client.disconnect()
      clear()
    }
    if (next.state === 'pending') schedule(1500)
  }

  async function check(name?: string) {
    if (stopped || checking || (name && (current?.state === 'pending' || current?.state === 'authorized'))) return
    clearTimeout(timer)
    checking = true
    const version = ++revision
    if (name) update({ access: current, requesting: true })
    try {
      const next = name ? await access('request', name) : await access('status')
      if (revision !== version) return
      // Keep the mounted workbench read-only. Only a successful status check
      // may reopen the transport. Never resubmit an invitation on a timer.
      if (!name && next.state === 'unpaired' && !next.revoked &&
          (next.hostOffline || next.ambiguousAdmission) &&
          (current?.state === 'authorized' || (!current && hasSavedTarget()))) {
        update({ access: current, failed: true })
        retry()
        return
      }
      if (next.state !== 'authorized') {
        lock(next)
        return
      }
      current = next
      update({ access: next })
      const snapshot = client.getConnectionSnapshot()
      if (snapshot.state === 'disconnected' || snapshot.state === 'error' ||
          snapshot.state === 'host_offline' || snapshot.state === 'auth_failed') {
        void client.connect()
      } else if (snapshot.state === 'connected') {
        // A suspended tab can resume with a silently dead WebSocket. Probe it
        // lightly without interrupting healthy terminals or resending work.
        const alive = client.probe
          ? await client.probe(5000)
          : (await client.call(RPC_METHOD.WORKSPACE_LIST, undefined, 5000)).ok
        if (!alive && revision === version && snapshot === client.getConnectionSnapshot()) {
          client.disconnect()
        }
      }
    } catch (cause) {
      if (revision !== version) return
      // A temporary network loss must keep the mounted Workbench and its drafts.
      const error = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined
      const versionMismatch = isProtocolVersionMismatchError(error)
      update(
        versionMismatch
          ? { access: current, failed: true, error, versionMismatch: true }
          : { access: current, failed: true }
      )
      retry()
    } finally {
      if (revision === version) checking = false
    }
  }

  const unsubscribe = client.onConnectionState(snapshot => {
    if (current?.state !== 'authorized') return
    clearTimeout(connectTimer)
    if (snapshot.lanStopped) {
      stopped = true
      lock({ state: 'unpaired' })
      update({ stopped: true })
    } else if (snapshot.revoked) {
      lock({ state: 'unpaired' })
    } else if (snapshot.state === 'connected') {
      retryMs = 500
    } else if (snapshot.state === 'disconnected' || snapshot.state === 'error') {
      retry()
    } else {
      connectTimer = setTimeout(() => client.disconnect(), 20_000)
    }
  })

  schedule(0)
  return {
    request: (name: string) => void check(name.trim()),
    resume: () => void check(),
    dispose() {
      revision++
      clearTimeout(timer)
      clearTimeout(connectTimer)
      unsubscribe()
      if (current?.state === 'authorized') client.disconnect()
    }
  }
}
