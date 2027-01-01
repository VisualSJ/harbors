import { useMemo, useState } from 'react'
import type { NodeStatus } from '@harbor/contracts'
import {
  Badge,
  HostLabel,
  ActionSurface,
  ServerIcon,
  SmartphoneIcon,
  StatusDot,
  StatusIcon,
  allocateHostTones,
  resolveHostTone,
  useI18n,
  useT,
  type StatusDotTone
} from '../../design-system/index.js'
import type { SettingsLocation } from '../../plugin-api/index.js'
import {
  connected,
  peerName,
  useConnectionRuntime,
  useHubStatusController,
  useSavedHubTargets,
  type ConnectionSnapshot,
  type NodeCatalogEntry,
  type StoredTargetBinding
} from '../../state-connection/index.js'
import { connectionLabel, connectionTone } from './connection-helpers.js'

function catalogSummary(entry: NodeCatalogEntry | undefined, t: ReturnType<typeof useT>) {
  const data = entry?.catalog
  if (entry?.error) return [t('nodes.syncFailed'), entry.error].join(' · ')
  if (!data || (entry?.settled && Object.keys(entry.settled).length < 3)) return undefined
  return t('nodes.catalog', { bots: data.bots.length, projects: data.workspaces.length })
}

export function PhonePairingButton({
  onOpen
}: {
  readonly onOpen: (location: SettingsLocation) => void
}) {
  const t = useT()
  const controller = useHubStatusController(true)
  const status = controller.status
  const pendingCount = status?.pending.length ?? 0
  const anyOnline = Boolean(
    status?.allowLan ||
      (status?.allowOfficial && status?.officialOnline) ||
      status?.upstreams.some((u) => u.online)
  )
  const hasError = Boolean(
    controller.error ||
      status?.securityPersistenceDegraded ||
      status?.lanLinkState === 'failed' ||
      status?.officialLinkState === 'auth_failed' ||
      status?.officialLinkState === 'config_invalid' ||
      status?.officialLinkState === 'failed' ||
      status?.upstreams.some(
        (u) =>
          u.enabled &&
          (u.linkState === 'auth_failed' ||
            u.linkState === 'config_invalid' ||
            u.linkState === 'failed')
      )
  )
  const label =
    t('prefs.devices') +
    (hasError
      ? ' · ' + t('hub.failed')
      : anyOnline
        ? ' · ' + t('hub.online')
        : !status
          ? ' · ' + t('hub.unknown')
          : '')

  return (
    <v-button className={`hb-btn hb-btn--${pendingCount ? 'primary' : 'ghost'} hb-btn--sm hb-topbar__icon-btn`}
      size="sm"
      aria-label={label}
      title={label}
      onClick={() => onOpen({ section: status?.pending[0]?.kind === 'node' ? 'nodes' : 'phone' })}
    >
      <StatusIcon tone={hasError ? 'error' : anyOnline ? 'idle' : 'muted'} title={label}>
        <SmartphoneIcon size={15} aria-hidden />
      </StatusIcon>
      <span className="hb-lan-notice" aria-live="polite">
        {pendingCount > 0 && <Badge variant="warning">{pendingCount}</Badge>}
      </span>
    </v-button>
  )
}

export function NodeStatusMenu({
  status,
  items,
  connState = 'connected',
  compact = false,
  onOpenConnection
}: {
  readonly status: NodeStatus
  readonly items: Readonly<Record<string, NodeCatalogEntry>>
  readonly connState?: ConnectionSnapshot['state']
  readonly compact?: boolean
  readonly onOpenConnection: () => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const localConnected = connState === 'connected'
  const multiPeer = status.peers.length > 0
  const localHostKey = status.nodeId || 'local'
  const toneMap = useMemo(
    () => allocateHostTones([localHostKey, ...status.peers.map((p) => p.nodeId)]),
    [localHostKey, status.peers]
  )
  const online = status.peers.filter(connected).length + (localConnected ? 1 : 0)
  const count = t('nodes.onlineCount', { count: online })
  const hasErrorOrDegraded =
    connState === 'error' ||
    connState === 'revoked' ||
    connState === 'auth_failed' ||
    status.linkState === 'failed' ||
    status.linkState === 'auth_failed' ||
    status.linkState === 'config_invalid' ||
    Boolean(status.securityPersistenceDegraded)
  const localTone: StatusDotTone =
    connState === 'connected'
      ? 'idle'
      : connState === 'connecting' || connState === 'authenticating'
        ? 'running'
        : connState === 'reconnecting' || connState === 'host_offline'
          ? 'warning'
          : connState === 'error' || connState === 'revoked' || connState === 'auth_failed'
            ? 'error'
            : 'muted'
  const localPulse =
    connState === 'connecting' || connState === 'authenticating' || connState === 'reconnecting'
  const hasPeerPending = status.peers.some(
    (p) => p.linkState === 'pending_sas' || p.linkState === 'handshaking'
  )
  const triggerTone: StatusDotTone = hasErrorOrDegraded
    ? 'error'
    : !localConnected
      ? localTone
      : hasPeerPending
        ? 'warning'
        : status.linkState === 'unknown'
          ? 'muted'
          : 'idle'
  const triggerPulse = !hasErrorOrDegraded && (!localConnected ? localPulse : hasPeerPending)
  const localLabel =
    connState === 'connected'
      ? t('conn.connected')
      : connState === 'connecting' || connState === 'authenticating'
        ? t('conn.connecting')
        : connState === 'host_offline'
          ? t('conn.hostOffline')
          : connState === 'revoked'
            ? t('conn.revoked')
            : connState === 'auth_failed'
              ? t('conn.authFailed')
              : connState === 'reconnecting'
                ? t('conn.reconnecting')
                : connState === 'error'
                  ? t('conn.error')
                  : connState === 'unknown'
                    ? t('conn.unknown')
                    : t('conn.disconnected')

  return (
    <ActionSurface
      open={open}
      onOpenChange={setOpen}
      align={compact ? 'start' : 'end'}
      side={compact ? 'right' : 'top'}
      className="hb-node-status"
      trigger={
        <v-button className={`hb-btn hb-btn--ghost hb-btn--sm ${compact ? 'hb-rail-btn hb-rail-status-btn' : 'hb-topbar__icon-btn'}`}
          size="sm"
          aria-label={t('nodes.devices') + ' · ' + count}
          title={t('nodes.devices') + ' · ' + count}
        >
          <StatusIcon tone={triggerTone} pulse={triggerPulse}>
            <ServerIcon size={compact ? 17 : 15} aria-hidden />
          </StatusIcon>
          {!compact && <span>{count}</span>}
        </v-button>
      }
    >
      <div className="hb-node-connections">
        <strong>{t('nodes.devices')}</strong>
        <div>
          <StatusDot tone={localTone} pulse={localPulse} />
          {multiPeer ? (
            <HostLabel
              name={status.name || t('sidebar.localHost')}
              tone={resolveHostTone(localHostKey, toneMap)}
              offline={!localConnected}
            />
          ) : (
            status.name || t('sidebar.localHost')
          )}
          <span className="hb-node-grant">{localLabel}</span>
        </div>
        {status.peers.map((p) => {
          const peerPending = p.linkState === 'pending_sas' || p.linkState === 'handshaking'
          const peerOnline = connected(p)
          return (
            <div key={p.nodeId}>
              <StatusDot
                tone={
                  p.linkState === 'auth_failed'
                    ? 'error'
                    : peerPending
                      ? 'warning'
                      : peerOnline
                        ? 'idle'
                        : 'muted'
                }
                pulse={peerPending}
              />
              <HostLabel
                name={peerName(p)}
                tone={resolveHostTone(p.nodeId, toneMap)}
                offline={!peerOnline}
              />
              <span className="hb-node-grant">{connectionLabel(p, t)}</span>
              {peerOnline && items[p.nodeId]?.error && items[p.nodeId]?.retry && (
                <v-button size="sm" className="hb-btn hb-btn--secondary hb-btn--sm" onClick={items[p.nodeId]?.retry}>
                  {t('workbench.retry')}
                </v-button>
              )}
              {peerOnline && <small>{catalogSummary(items[p.nodeId], t) ?? t('nodes.loading')}</small>}
            </div>
          )
        })}
        <div className="hb-node-connections__actions">
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
            size="sm"
            onClick={() => {
              setOpen(false)
              onOpenConnection()
            }}
          >
            {t('prefs.devices')}
          </v-button>
        </div>
      </div>
    </ActionSurface>
  )
}

export function RemoteHubHostMenu({
  targets,
  currentNodeId,
  connState = 'unknown',
  compact = false,
  onSelectHost,
  onSwitchHost,
  onOpenConnection
}: {
  readonly targets: readonly StoredTargetBinding[]
  readonly currentNodeId: string | null
  readonly connState?: ConnectionSnapshot['state']
  readonly compact?: boolean
  readonly onSelectHost: (nodeId: string) => void
  readonly onSwitchHost: () => void
  readonly onOpenConnection: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const current = targets.find((item) => item.nodeId === currentNodeId)
  const currentLabel = current?.name || (currentNodeId ? currentNodeId.slice(0, 12) : t('conn.connected'))
  const connMeta = connectionTone(connState, t)

  return (
    <ActionSurface
      open={open}
      onOpenChange={setOpen}
      align={compact ? 'start' : 'end'}
      side={compact ? 'right' : 'top'}
      className="hb-node-status"
      trigger={
        <v-button className={`hb-btn hb-btn--ghost hb-btn--sm ${compact ? 'hb-rail-btn hb-rail-status-btn' : 'hb-topbar__icon-btn'}`}
          size="sm"
          aria-label={`${t('hub.savedHostsTitle')} · ${currentLabel} · ${connMeta.label}`}
          title={`${t('hub.savedHostsTitle')} · ${currentLabel} · ${connMeta.label}`}
        >
          <StatusIcon tone={connMeta.tone} pulse={connMeta.pulse} title={connMeta.label}>
            <ServerIcon size={compact ? 17 : 15} aria-hidden />
          </StatusIcon>
          {!compact && targets.length >= 2 && <span>{targets.length}</span>}
        </v-button>
      }
    >
      <div className="hb-node-connections">
        <strong>{t('hub.savedHostsTitle')}</strong>
        {targets.map((target) => {
          const isCurrent = target.nodeId === currentNodeId
          const label = target.name || target.nodeId.slice(0, 12)
          return (
            <div key={target.nodeId}>
              <StatusDot tone={isCurrent ? connMeta.tone : 'muted'} pulse={isCurrent && connMeta.pulse} />
              <bdi>{label}</bdi>
              {isCurrent ? (
                <span className="hb-node-grant">{t('hub.currentHostBadge')}</span>
              ) : (
                <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                  size="sm"
                  onClick={() => {
                    setOpen(false)
                    onSelectHost(target.nodeId)
                  }}
                >
                  {t('hub.connectHost')}
                </v-button>
              )}
            </div>
          )
        })}
        <div className="hb-node-connections__actions">
          {targets.length >= 2 && (
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
              size="sm"
              onClick={() => {
                setOpen(false)
                onSwitchHost()
              }}
            >
              {t('hub.switchHost')}
            </v-button>
          )}
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
            size="sm"
            onClick={() => {
              setOpen(false)
              onOpenConnection()
            }}
          >
            {t('prefs.devices')}
          </v-button>
        </div>
      </div>
    </ActionSurface>
  )
}

export function ConnectionTopbarPhoneWidget({
  openSettings
}: {
  readonly openSettings: (location: SettingsLocation) => void
}) {
  const { conn } = useConnectionRuntime()
  if (conn.state !== 'connected') return null
  return <PhonePairingButton onOpen={openSettings} />
}

export function ConnectionTopbarStatusWidget({
  openSettings
}: {
  readonly openSettings: (location: SettingsLocation) => void
}) {
  const { t } = useI18n()
  const { conn, nodes, catalogItems } = useConnectionRuntime()
  const { hubRemote, targets, currentNodeId, selectHost, switchHost } = useSavedHubTargets()
  const isConnected = conn.state === 'connected'
  const connMeta = connectionTone(conn.state, t)
  const openConnection = () => openSettings({ section: 'connection' })

  if (isConnected && !(hubRemote && targets.length >= 2) && nodes?.status?.enabled) {
    return (
      <NodeStatusMenu
        status={nodes.status}
        items={catalogItems}
        connState={conn.state}
        onOpenConnection={openConnection}
      />
    )
  }

  if (isConnected && hubRemote && targets.length >= 2) {
    return (
      <RemoteHubHostMenu
        targets={targets}
        currentNodeId={currentNodeId}
        connState={conn.state}
        onSelectHost={selectHost}
        onSwitchHost={switchHost}
        onOpenConnection={openConnection}
      />
    )
  }

  return (
    <v-button className={`hb-btn hb-btn--${isConnected ? 'ghost' : 'secondary'} hb-btn--sm ${isConnected ? 'hb-topbar__icon-btn' : 'hb-topbar__conn-btn'}`}
      size="sm"
      aria-label={connMeta.label}
      title={connMeta.label}
      onClick={openConnection}
    >
      <StatusIcon tone={connMeta.tone} pulse={connMeta.pulse} title={connMeta.label}>
        <ServerIcon size={15} aria-hidden />
      </StatusIcon>
      <span className={isConnected ? 'hb-topbar__connected' : undefined}>{connMeta.label}</span>
    </v-button>
  )
}

export function ConnectionRailStatusWidget({
  compact,
  connectionKey,
  openSettings
}: {
  readonly compact: boolean
  readonly connectionKey: string
  readonly openSettings: (location: SettingsLocation) => void
}) {
  const t = useT()
  const { conn, nodes, catalogItems } = useConnectionRuntime()
  const { hubRemote, targets, currentNodeId, selectHost, switchHost } = useSavedHubTargets()

  if (!compact || !connectionKey) return null
  const openConnection = () => openSettings({ section: 'connection' })

  if (!(hubRemote && targets.length >= 2) && nodes?.status?.enabled) {
    return (
      <NodeStatusMenu
        status={nodes.status}
        items={catalogItems}
        compact
        onOpenConnection={openConnection}
      />
    )
  }

  if (hubRemote && targets.length >= 2) {
    return (
      <RemoteHubHostMenu
        targets={targets}
        currentNodeId={currentNodeId}
        compact
        onSelectHost={selectHost}
        onSwitchHost={switchHost}
        onOpenConnection={openConnection}
      />
    )
  }

  const status = connectionTone(conn.state, t)
  return <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-rail-btn hb-rail-status-btn" size="sm"
    title={status.label} aria-label={status.label} onClick={openConnection}>
    <StatusIcon tone={status.tone} pulse={status.pulse}>
      <ServerIcon size={17} aria-hidden />
    </StatusIcon>
  </v-button>
}
