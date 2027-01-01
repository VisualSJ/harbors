import { createContext } from 'react'
import { RPC_METHOD, type LanAccess } from '@harbor/contracts'
import {
  DIAL_DEFERRED, RECONNECT_TRIGGER_COOLDOWN_MS, RetryBudget, foreground, wakeGate,
  isProtocolVersionMismatchError, type HarborProtocolClient, lanAccess
} from '../../protocol-client/index.js'

export const RemotePausedContext = createContext<boolean | 'quota'>(false)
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
  readonly paused?: boolean
  readonly relayQuota?: boolean
  readonly stopped?: boolean
}

// Only the explicit form action submits a request. All timers and resume paths
// check the existing browser grant, including after an ambiguous POST failure.
export function watchLanAccess(
  client: Client,
  access: typeof lanAccess | undefined,
  update: (state: PairingState) => void,
  clear: () => void,
  hasSavedTarget: () => boolean = () => false
) {
  const controller = new AbortController()
  let current: LanAccess | undefined
  let checking = false
  let accessOwner = 0
  let stopped = false
  let revision = 0
  const budget = new RetryBudget()
  let paused = false
  let manualUntil = 0
  let stable: ReturnType<typeof setTimeout> | undefined
  let retryMs = 500
  let timer: ReturnType<typeof setTimeout> | undefined
  let connectTimer: ReturnType<typeof setTimeout> | undefined

  function schedule(delay: number) {
    clearTimeout(timer)
    const version = revision
    timer = setTimeout(() => {
      if (revision === version) void check()
    }, delay)
  }

  function pause(quota = false) {
    clearTimeout(timer)
    clearTimeout(stable)
    paused = true
    update({ access: current, failed: true, paused: true, ...(quota ? { relayQuota: true } : {}) })
  }

  let recovering = false
  function markHealthy() {
    recovering = false
    clearTimeout(timer)
    clearTimeout(stable)
    stable = setTimeout(() => { budget.reset(); retryMs = 500 }, 3000)
  }

  function retry() {
    if (paused) return
    clearTimeout(stable)
    recovering = true
    const remaining = budget.remaining()
    if (!remaining) return pause()
    schedule(Math.min(remaining, retryMs))
    retryMs = Math.min(15_000, retryMs * 2)
  }

  function lock(next: LanAccess) {
    const wasAuthorized = current?.state === 'authorized'
    // The short-lived cookie can expire before the browser receives "expired".
    current = current?.state === 'pending' && next.state === 'unpaired' ? { state: 'expired' } : next
    recovering = false
    paused = next.state !== 'pending'
    clearTimeout(stable)
    budget.reset()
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

  async function check(name?: string, manual = false) {
    if (stopped || checking || (name && (current?.state === 'pending' || current?.state === 'authorized'))) return
    let charged = false
    if (manual) {
      // A fast successful retry resets the budget before the second click.
      // Arm only for a reconnect, not an explicit pairing action or health check.
      if (!name && Date.now() < manualUntil) return
      if (!name && (paused || budget.since >= 0 || client.getConnectionSnapshot().state !== 'connected')) {
        manualUntil = Date.now() + RECONNECT_TRIGGER_COOLDOWN_MS
      }
      hints.mark()
      paused = false
      budget.reset()
      retryMs = 500
    } else {
      if (paused || !foreground()) return
      charged = budget.since >= 0 && (recovering || client.getConnectionSnapshot().state !== 'connected')
      if (charged && !budget.take()) return pause()
    }
    clearTimeout(timer)
    checking = true
    const version = ++revision
    if (name) update({ access: current, requesting: true })
    try {
      const deadline = budget.since < 0 ? Infinity : budget.since + 60_000
      const read = access ?? ((action, label) => lanAccess(action, label, { signal: controller.signal, deadline, manual }))
      accessOwner = version
      const next = name ? await read('request', name) : await read('status')
      if (revision !== version) return
      accessOwner = 0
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
      if (Date.now() >= deadline && client.getConnectionSnapshot().state !== 'connected') return pause()
      current = next
      if (!manual && !foreground()) return
      update({ access: next })
      const snapshot = client.getConnectionSnapshot()
      if (snapshot.state === 'disconnected' || snapshot.state === 'error' ||
          snapshot.state === 'host_offline' || snapshot.state === 'auth_failed') {
        await client.connect()
      } else if (snapshot.state === 'connected') {
        // A suspended tab can resume with a silently dead WebSocket. Probe it
        // lightly without interrupting healthy terminals or resending work.
        const alive = client.probe
          ? await client.probe(5000)
          : (await client.call(RPC_METHOD.WORKSPACE_LIST, undefined, 5000)).ok
        if (revision === version && snapshot === client.getConnectionSnapshot()) {
          if (!alive) client.disconnect()
          else if (recovering) markHealthy()
        }
      }
    } catch (cause) {
      if (revision !== version) return
      // A temporary network loss must keep the mounted Workbench and its drafts.
      const error = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined
      if (cause === DIAL_DEFERRED) {
        if (charged) budget.attempts--
        hints.reset()
        return
      }
      if (error === 'Hub connection closed (1008): Relay traffic quota exceeded') return pause(true)
      const versionMismatch = isProtocolVersionMismatchError(error) ||
        (cause instanceof Error && cause.name === 'HubCompatFailureError') ||
        error?.startsWith('Hub connection closed (4002)')
      if (error === 'Target host stopped LAN/Hub access' || /Access status unavailable \((404|410)\)/.test(String(error))) {
        stopped = true
        lock({ state: 'unpaired' })
        update({ stopped: true })
        return
      }
      update(
        versionMismatch
          ? { access: current, failed: true, error, versionMismatch: true }
          : { access: current, failed: true }
      )
      if (versionMismatch) paused = true
      else if (/Access status unavailable \((401|403)\)|^Hub connection closed \(4003\)/.test(String(error))) {
        // Transport denial is not a signed revocation. Keep the saved pairing.
        lock({ state: 'denied' })
      } else retry()
    } finally {
      if (revision === version) {
        accessOwner = 0
        checking = false
      }
    }
  }

  const unsubscribe = client.onConnectionState(snapshot => {
    if (current?.state !== 'authorized') return
    clearTimeout(connectTimer)
    clearTimeout(stable)
    if (snapshot.lanStopped) {
      stopped = true
      lock({ state: 'unpaired' })
      update({ stopped: true })
    } else if (snapshot.revoked) {
      lock({ state: 'unpaired' })
    } else if (snapshot.authFailed) {
      lock({ state: 'denied' })
    } else if (snapshot.versionMismatch || snapshot.compatError) {
      paused = true
      revision++
      checking = false
      clearTimeout(timer)
      update({ access: current, failed: true, versionMismatch: true })
    } else if (snapshot.relayQuota) {
      revision++
      checking = false
      pause(true)
    } else if (snapshot.state === 'connected') {
      markHealthy()
    } else if (snapshot.state === 'disconnected' || snapshot.state === 'error') {
      // A pending access check owns the next dial or failure. In particular,
      // spending the last attempt is not itself a failed attempt.
      if (accessOwner !== revision) retry()
    } else {
      if (snapshot.state === 'host_offline') budget.remaining()
      connectTimer = setTimeout(() => {
        if (!stopped && snapshot === client.getConnectionSnapshot()) client.disconnect()
      }, 20_000)
    }
  })

  const hints = wakeGate(() => void check())
  schedule(0)
  return {
    request: (name: string) => void check(name.trim(), true),
    resume: () => void check(undefined, true),
    wake: hints.wake,
    sleep: hints.reset,
    dispose() {
      stopped = true
      controller.abort()
      clearTimeout(stable)
      revision++
      clearTimeout(timer)
      clearTimeout(connectTimer)
      unsubscribe()
      if (current?.state === 'authorized') client.disconnect()
    }
  }
}
