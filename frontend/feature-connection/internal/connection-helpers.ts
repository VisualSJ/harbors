import type { HubLinkState } from '@harbor/contracts'
import { t as translate, type StatusDotTone, type TranslatorFn } from '../../design-system/index.js'
import { connected, type ConnectionSnapshot, type NodePeer } from '../../state-connection/index.js'

export function connectionTone(
  state: ConnectionSnapshot['state'],
  t: TranslatorFn
): {
  readonly tone: StatusDotTone
  readonly pulse: boolean
  readonly label: string
} {
  switch (state) {
    case 'connected':
      return { tone: 'idle', pulse: false, label: t('conn.connected') }
    case 'connecting':
    case 'authenticating':
      return { tone: 'running', pulse: true, label: t('conn.connecting') }
    case 'reconnecting':
      return { tone: 'warning', pulse: true, label: t('conn.reconnecting') }
    case 'host_offline':
      return { tone: 'warning', pulse: false, label: t('conn.hostOffline') }
    case 'revoked':
      return { tone: 'error', pulse: false, label: t('conn.revoked') }
    case 'auth_failed':
      return { tone: 'error', pulse: false, label: t('conn.authFailed') }
    case 'unknown':
      return { tone: 'muted', pulse: false, label: t('conn.unknown') }
    case 'error':
      return { tone: 'error', pulse: false, label: t('conn.error') }
    case 'disconnected':
    default:
      return { tone: 'muted', pulse: false, label: t('conn.disconnected') }
  }
}

export function describeHubLinkState(
  linkState: HubLinkState | undefined,
  options: {
    readonly loaded: boolean
    readonly enabled: boolean
    readonly online: boolean
    readonly rttMs?: number
    readonly disabledKey: 'hub.lanOff' | 'hub.paused'
    readonly t: TranslatorFn
  }
): { readonly variant: 'neutral' | 'success' | 'warning' | 'danger'; readonly label: string } {
  const { loaded, enabled, online, rttMs, disabledKey, t } = options
  if (!loaded || linkState === 'unknown') {
    return { variant: 'neutral', label: t('hub.unknown') }
  }
  const effective: HubLinkState =
    linkState ?? (!enabled ? 'disabled' : online ? 'connected' : 'reconnecting')
  switch (effective) {
    case 'disabled':
      return { variant: 'neutral', label: t(disabledKey) }
    case 'connected':
      return {
        variant: 'success',
        label: rttMs !== undefined ? t('hub.onlineRtt', { rtt: rttMs }) : t('hub.online')
      }
    case 'starting':
      return { variant: 'warning', label: t('hub.starting') }
    case 'connecting':
      return { variant: 'warning', label: t('hub.connecting') }
    case 'authenticating':
      return { variant: 'warning', label: t('hub.authenticating') }
    case 'reconnecting':
      return { variant: 'warning', label: t('hub.reconnecting') }
    case 'disconnected':
      return { variant: 'neutral', label: t('hub.disconnected') }
    case 'auth_failed':
      return { variant: 'danger', label: t('hub.authFailed') }
    case 'config_invalid':
      return { variant: 'danger', label: t('hub.configInvalid') }
    case 'failed':
      return { variant: 'danger', label: t('hub.failed') }
  }
}

export function connectionLabel(p: NodePeer, t: TranslatorFn): string {
  if (p.linkState === 'paused' || p.paused) return t('nodes.disconnected')
  if (p.linkState === 'pending_sas') return t('nodes.pendingSas')
  if (p.linkState === 'handshaking') return t('nodes.handshaking')
  if (p.linkState === 'auth_failed') return t('nodes.authFailed')
  if (p.linkState === 'unknown') return t('nodes.unknown')
  if (!p.online || p.linkState === 'offline') return t('nodes.offline')
  if (!p.supportsControl) return t('nodes.update')
  if (connected(p)) return t('nodes.connected')
  if (p.allowWorkbench) return t('nodes.incoming')
  return p.address ? t('nodes.waitPeer') : t('nodes.waitLocal')
}

export function connectionHint(p: NodePeer, t: TranslatorFn): string {
  const routeText =
    p.online && p.activeHubName
      ? (p.rttMs !== undefined
          ? t('hub.viaRouteRtt', { hub: p.activeHubName, rtt: p.rttMs })
          : t('hub.viaRoute', { hub: p.activeHubName })) + ' · '
      : ''
  if (p.paused) return t('nodes.resumeHint')
  if (!p.online) return t('nodes.offlineHint')
  if (!p.supportsControl) return routeText + t('nodes.updateHint')
  if (connected(p)) return routeText + (p.allowWorkbench ? t('nodes.both') : t('nodes.outbound'))
  if (p.allowWorkbench) return routeText + t('nodes.inbound')
  return routeText + (p.address ? t('nodes.peerHint') : t('nodes.localHint'))
}

export function isValidExpiryDaysInput(raw: string | undefined): boolean {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return true
  if (!/^-?\d+$/.test(trimmed)) return false
  const n = Number(trimmed)
  return Number.isInteger(n) && n >= 1 && n <= 3650
}

export function parseExpiryDaysInput(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return undefined
  return Number(trimmed)
}

export function message(e: unknown): string {
  return e instanceof Error ? e.message : translate('nodes.failure')
}
